// dsh-ebbing-context —— 模型自己把旧对话折成三层摘要的 DSH 插件。
//
// 设计要点（现行规范：docs/SPEC.md §4）：
//   1. 只写宿主本来就认识的会话事件，不实现 ctx.compaction，不做代理，不拦截请求。
//   2. 层级不存盘：任何时刻都能从日志重算（块的身份靠检查点来源标记）。
//   3. 最上层按块收纳；压 L2 得到的是一块新的 L3，落在 L3 区尾部，旧 L3 块原样不动（不拼接）。
//   4. L3 是多块区；l3 键把整个 L3 区压成一块（不接受 to）。

import { DEFAULTS, NAME, validateConfig, migrateConfig } from './lib/config.js'
import { renderMap } from './lib/map.js'
import { estimateTokens } from './lib/tokens.js'
import { issue, forget } from './lib/license.js'
import { openCompaction, readZones, zoneOrderFault, worthCompressing, keepTurnsState, formatThresholdPct, minCompressPctOf } from './lib/blocks.js'
import {
  readSessionEvents,
  readContextWindow,
  readUsedTokens,
  readReservedTokens,
  budgetFromWindow,
  readInputBudget,
  isSubagent,
  promptAudience,
  attachRequestFailures,
  hasTool,
} from './lib/host/index.js'
import { runCompress } from './lib/compress.js'
import { userMessage } from './lib/messages.js'
import { rememberFold, forgetFold, foldCallRecordEx, callNodeOf, FOLD_KIND } from './lib/callfold.js'
import { makeLogger, logStatus } from './lib/log.js'
import { createModeGate, hostMissing, modeReasonText } from './lib/mode.js'
import { createPtcHybrid } from './lib/ptc-hybrid.js'
import { createPresetSync } from './lib/preset-sync.js'
import { createPresetScheduler } from './lib/preset-scheduler.js'
import { lastStateFailure, lastStateFallback, readGrowth, writeGrowth } from './lib/state.js'

// 模块首次 import 时创建；冷启动路径在配置事务外，不能放到 apply() 里（运行期安装/HMR 重载时模块可能在事务内求值，此时写入会 give-up，需重启 DSH；HMR
// 重载时 apply 会在事务内，interval 会继承 HMR 的 AsyncLocalStorage）。
let presetSchedulerLog = () => {}
const presetScheduler = createPresetScheduler({
  log: (event, detail) => presetSchedulerLog(event, detail),
})
// 模块级世代：同一模块实例内重新 apply 时，旧 controller 的退避还原必须失效。
let presetSyncGeneration = 0
const PRESET_SYNC_NS = 'dsh-ebbing-context'
const PRESET_SYNC_LOCK_ABORT = Symbol('ebbing-context: preset sync lock abort')

export const name = NAME
// 宿主会按这份表决定"服务没就绪就不加载插件"。`sessionProjections` 只是性能退路
// （读轮次大纲的投影），缺了还能从会话日志里算，所以不进 inject，改用 ctx.get() 软取——
// 否则一个可选投影出问题就会让整个插件起不来（可选依赖）。
//
// `systemPrompt` 是零痕迹探测的唯一公开投影：缺了就不能判断该会话可不可用，
// 继续注册工具/提示只会 fail-open。把它放进 inject，让宿主在接口不全时直接
// 停在 PENDING，而不是让插件 active 后猜。
export const inject = ['tools', 'sessions', 'tokenMeter', 'agents', 'systemPrompt']

// 配置校验：宿主只在拿到 Config 时才会校验 bundle patch 里的 config。
// 没有它，把 budget 写成字符串之类只会静默走默认值，用户以为设了其实没设。
// schemastery 是宿主自带的依赖；万一某个 profile 里没有，就退化为"不校验"，不让插件因此起不来。
let Config
try {
  const { default: Schema } = await import('@deepseek-ai/schemastery')
  // 宿主只把带 volatile 标记的字段暴露成可编辑表单（dsh-settings 的 volatileForm 递归挑 meta.volatile），
  // 没有 volatile 字段时整个命名空间不会出现，配置页就只会显示“没有可编辑的配置”。
  // 写法与 dsh-better-sidebar 一致：先构造完整 schema，再给叶子逐个加 .volatile()。
  const V = (schema) => schema.volatile()
  Config = Schema.object({
    budget: Schema.object({
      l1: V(Schema.number().min(0).max(1).default(DEFAULTS.budget.l1)),
      l2: V(Schema.number().min(0).max(1).default(DEFAULTS.budget.l2)),
      l3: V(Schema.number().min(0).max(1).default(DEFAULTS.budget.l3)),
    }).default(DEFAULTS.budget),
    segment: Schema.object({
      l1: V(Schema.number().min(64).default(DEFAULTS.segment.l1)),
      l2: V(Schema.number().min(64).default(DEFAULTS.segment.l2)),
      l3: V(Schema.number().min(64).default(DEFAULTS.segment.l3)),
    }).default(DEFAULTS.segment),
    title: Schema.object({
      maxTokens: V(Schema.number().min(4).default(DEFAULTS.title.maxTokens)),
    }).default(DEFAULTS.title),
    minCompressPct: Schema.object({
      l1: V(Schema.number().min(0).max(100).default(DEFAULTS.minCompressPct.l1)),
      l2: V(Schema.number().min(0).max(100).default(DEFAULTS.minCompressPct.l2)),
      l3: V(Schema.number().min(0).max(100).default(DEFAULTS.minCompressPct.l3)),
    }).default(DEFAULTS.minCompressPct),
    // 默认开启：仅当本插件自估总占用达到实际输入上限 100% 时，显式压缩前才剪本次
    // 要压区间里的旧工具结果。旧 pruneFirst:false 仍可用来关闭这条主动剪枝。
    pruneFirst: V(Schema.boolean().default(DEFAULTS.pruneFirst)),
    foldCallRecord: V(Schema.boolean().default(DEFAULTS.foldCallRecord)),
    notice: Schema.object({
      enabled: V(Schema.boolean().default(DEFAULTS.notice.enabled)),
      growthTokens: V(Schema.number().min(0).default(DEFAULTS.notice.growthTokens)),
      // 提醒过一轮、模型选择"这一轮不压"时退回多少增长额度（%）。100 = 全额退回。
      growthResetPct: V(Schema.number().min(0).max(100).default(DEFAULTS.notice.growthResetPct)),
      // 子代理要不要也参与（默认 true）：它们同样会碰到已压缩的表层，没有轮次标记就看不出
      // 「这块盖住了哪几轮」；想安静可以在面板关掉。
      notifySubagents: V(Schema.boolean().default(DEFAULTS.notice.notifySubagents)),
    }).default(DEFAULTS.notice),
    reservedTokens: V(Schema.number().min(0).default(DEFAULTS.reservedTokens)),
    // 少了这一行，宿主解析出的 config 里根本没有这个键：面板与 YAML 改了都不生效，
    // validateConfig 里那条却一直在，于是永远用默认值 2 —— 那种"设了等于没设"比没有控件更坏。
    keepTurns: V(Schema.number().min(1).max(50).default(DEFAULTS.keepTurns)),
    triggerPct: V(Schema.number().min(0.1).max(0.99).default(DEFAULTS.triggerPct)),
    lineRepeatStepPct: V(Schema.number().min(0).max(100).default(DEFAULTS.lineRepeatStepPct)),
    requireSessionQuery: V(Schema.boolean().default(DEFAULTS.requireSessionQuery)),
    presetSync: V(Schema.boolean().default(DEFAULTS.presetSync)),
  })
} catch {
  Config = undefined
}
export { Config }

// 系统提示段：由配置渲染，同一份配置下逐字不变，所以不会破坏前缀缓存。
// 配置改了才变一次——这正是我们要的（提示里的数字必须和设置项一致）。
function minCompressRuleText(config) {
  const layers = ['l1', 'l2', 'l3'].filter((key) => minCompressPctOf(config, key) > 0)
  if (!layers.length) return ''
  const labels = layers
    .map((key) => `${key.toUpperCase()} ${formatThresholdPct(minCompressPctOf(config, key))}%`)
    .join('、')
  return `已启用的最小可压占比（${labels}）：低于门槛的层本步按没有可压块处理；占用达到总长线时门槛临时按 0 生效，回落到线下恢复。原文（l0）不受这个门槛影响。`
}

function ebbingPrompt(config, subagent = false) {
  const pct = Math.round(config.triggerPct * 100)
  const stepPct = typeof config.lineRepeatStepPct === 'number' && Number.isFinite(config.lineRepeatStepPct)
    ? config.lineRepeatStepPct
    : DEFAULTS.lineRepeatStepPct
  const minRule = minCompressRuleText(config)
  // 标题语言只有中文这一种实现：工具参数里给模型的写作要求是写死中文的。
  // 只放"每轮都要用、又没法塞进工具描述"的东西：什么时候该压、块头怎么读、原文去哪取。
  // 填表规矩（四个键各压一层、级联、最后一块不压、to 怎么写、单块上限、被拒了怎么办）
  // 全部只在 compress 的 description 与参数描述里写一份——那里离填表最近，模型调用时必然读到，
  // 系统提示里再抄一遍就是每轮多付一份钱。
  return [
    subagent
      ? `本机装了分层压缩。占用到 ${pct}% 时，插件会在轮内直接提醒你（带当前地图）；其它原因只在每轮开头提醒。提醒是让你先压旧内容，再继续完成父会话交给你的任务：压完必须继续，最后一条给结论；插件不会在轮后另开压缩轮。`
      : `本机装了分层压缩。占用到 ${pct}% 时，插件会在轮内直接提醒你（带当前地图）；最近长了一大截或某层超限时，可能在轮末叫醒你。提醒是让你自己判断要不要压：决定压就真的调用 compress（只回一句"我来压缩"不算），压完按当次提醒和地图的说明继续或收手，不要只交回执。`,
    ...(stepPct > 0 ? [`到线后按固定档位重复提醒：从提醒线起每 ${stepPct} 个百分点一档，占用进入下一档才再提醒；回落到线下后复位。`] : []),
    ...(minRule ? [minRule] : []),
    '两个工具：context_map 看当前分层结构和「可压位置」；compress 把最旧的对话折成更短的摘要（填法、级联与上限都写在它的说明与参数里）。',
    '摘要正文由你写进 summary，插件只搬运、不调模型。',
    '形如〔轮次标记〕的那条消息是插件写的轮次分界线，不是用户说的话：它后面紧跟的内容就是它写的那一轮。压缩时 to 的轮号照〔轮次标记〕认；l1/l2 的 to 是块序号，不是轮号。',
    '历史里那些形如〔L1｜T16–T19｜ev 4121–4390〕标题开头的块是压缩结果（这只是格式示例，真实轮次与事件号以地图和块本身为准；括号里是它所在的层、覆盖的轮次、被压掉的事件号范围），是已经成立的事实：直接在它们上面继续做事，不要复述、不要在回复里提它、不要把里面的事重做一遍。',
    config.requireSessionQuery === false
      ? '压掉的原文不会消失（还在会话日志里）。这台机器若装了会话搜索，按事件号能查回来；没装的话原文只在日志文件里。原文可取回，但这不是把摘要写短的理由：摘要要写到「下一轮不取回原文也能继续做事」的程度；只有真需要细节时才按事件号取回。'
      : '压掉的原文不会消失（还在会话日志里），用 session_event_read 按事件号能读回来；这个工具没装时，compress 与 context_map 会直接停用。原文可取回，但这不是把摘要写短的理由：摘要要写到「下一轮不取回原文也能继续做事」的程度；只有真需要细节时才按事件号取回。',
    '压缩在表层上不可撤销（原文移出上下文）。',
    '不压的代价：写满之后服务端会直接以超出窗口拒掉整轮请求。',
  ].join('')
}
// 提醒的来源标记。用宿主已登记的 `cordis-host-runner`：Client 的 turn-trigger 卡片
// 按 source.kind 选标题与图标（dsh-client-ui-chat 的 chat-client.js 里，这个 kind
// 映射到「插件状态更新」+ plugin 图标）；用自造的 kind 会落回默认的「收到执行请求」，
// 看起来像用户自己发起的请求。
// 它同时是 noteUserSpoke() 的判据：这一轮是用户开口的，还是我们自己把自己叫醒的。
const NOTICE_KIND = 'cordis-host-runner'

// 轮次标记：插件写进会话的"轮与轮之间的分界线"，内容形如「〔轮次标记〕下一轮 T57」。
// 它和提醒一样是我们写的，但语义不同（不是催模型压缩），所以单独一个 kind；
// UI 上仍旧走宿主已登记的 cordis-host-runner 那套渲染，看起来还是"插件状态更新"。
// 为什么不用 assistant/message：它不能带 sourceEventSeqs，连插入都做不到（session-surface.ts:336）。
const MARKER_KIND = 'ebbing-context-marker'
// 到线提醒的旧地图被压缩后用来的“过期校正”：它不催压、不算新提醒，也不是用户开口。
// 单独一个 kind，避免被只数提醒的路径/UI 误认成第二次到线提醒。
const CORRECTION_KIND = 'ebbing-context-notice'
// noteUserSpoke() 用它判断"这一步认领到的消息是不是我们写的"。
// 折叠短注也是一种"我们自己写的 user/message"。不登记它的话，pre-step 会把它当成
// 用户真的开口了（foreign 判定），于是下一轮叫醒规则整段失效。
const OUR_KINDS = new Set([NOTICE_KIND, MARKER_KIND, FOLD_KIND, CORRECTION_KIND])
// 反向白名单（2026-11-21 用户裁定；2026-12-27 回归修复后补 im）：只认这些 kind 是用户真的开口。
// 以前是枚举宿主非用户 kind，漏一个（skill-catalog / subagent-settled / time-context…）
// 就会把宿主注入误当用户插话，叫醒轮被降成 plain、回执反过来说“继续任务”。
// 宿主的注入类型会继续长，枚举补不完；未知 kind 现在一律不算用户。
// 没有 source 的消息仍按用户处理：老宿主/测试桩可能没有 source，不能把真用户漏掉。
// 官方 IM 连接器（experimental/im）把真人输入写成 source.kind='im'（form 可为 relay），
// 是用户真的开口，不是宿主注入，故列入；latest-reminder 等仍不能加入。
const USER_KINDS = new Set(['user', 'user-question-reply', 'schedule', 'im'])
// 0.3.0 chat preset 在含真人消息的步追加的 `latest-reminder` 是 user-role 来源，但不是人的指令；
// 不要把它加进 USER_KINDS，否则叫醒轮会被误降成 plain。真实用户消息仍是 `user`。
// 折叠注/超窗提示/读表失败提示带这行通用哨兵；提醒用下面的 REMINDER_HEADER。
// 轮次标记只按 source.kind（MARKER_KIND）认领，正文不写哨兵。
// kind 是借来的展示身份，正文里的身份标记才是真身份。
// 宿主的 cordis-host-runner 消息不会带这两种标记，所以我们不会把它误认成自己的旧提醒，
// 也不会把它的文字当成"用户开口了"。
const OWN_SENTINEL = '〔Ebbing Context 插件注入〕'
// 提醒首行只写这一行：既自报"自动提醒/插件注入"，也继续充当提醒的身份判据。
// 不再额外压一条独立哨兵——两条「插件注入」并排语义重复，用户 2026-11-21 裁定删掉。
export const REMINDER_HEADER = '〔Ebbing Context 自动提醒 · 插件注入〕'

// 成功回执的每一行：单位按层分（原文区数“条消息”，区块数“个块”）。
// 抽成导出函数是为了能被测试直接钉住——回归修复都指出这几行没人守，
// 改坏了（退回“N 条”双单位）测试照样全绿。
export function describeResults(results) {
  return (Array.isArray(results) ? results : []).map(
    (r) => `${r.key} 成功：${r.title}（${r.key === 'l0' ? r.shadowedCount + ' 条消息' : r.shadowedCount + ' 个块'} -> 省 ${r.savedTokens} token）`,
  )
}

// 成功回执的收手句：轮末叫醒的压缩专用轮到此结束，并且本轮只压一次。
// 2026-11-16 真机里模型把「不要继续压缩」读成「可以继续原来的活」，压完连做 9 个工具调用；
// 2026-11-20 又出现压完一次后刷新地图、把新出现的 L1 块当成第二次机会，所以这里把「只压一次」写死。
// 2026-11-21 真机日志进一步证明：模型看得到 STOP，但会被刷新地图的「可压位置」诱导。
// 因此 root-wake 成功回执改成「首行结束句 + 结果 + 一行占用 + 尾行结束句」，不再给完整地图。
// 到线内联 / 子代理 / plain（用户轮自行压缩）用 RECEIPT_CONTINUE_LINE。
export const RECEIPT_WAKE_TOP_LINE = '本轮压缩已结束，请结束本压缩专用轮；不要再压第二次。'
export const RECEIPT_STOP_LINE = '本轮不要再压第二次；未决的事留到下一轮。'
export const RECEIPT_CONTINUE_LINE = '压缩完成；继续当前任务，最后给结论；本轮不要再压第二次，也不要只交压缩回执。'

// 成功回执的正文行：结果行 → 可选说明（剪短、缺轮）→ 一行占用 → 场景收尾。
// 所有成功回执都不再带完整地图：本轮已经压完，地图里的「可压位置」只会被当成
// 下一次压缩的菜单。完整地图只留给提醒与拒绝回执（选择位置/纠错时真的需要）。
// root-wake 额外用 stopFirst 把结束句放到首行；其它场景只保留 CONTINUE 收尾。
export function receiptLines(results, extras = {}) {
  const lines = []
  if (extras.stopFirst === true) lines.push(RECEIPT_WAKE_TOP_LINE)
  lines.push(...describeResults(results))
  if (extras.prunedChars > 0) {
    lines.push(`顺带把超大的工具结果剪短了 ${extras.prunedChars} 个字符（原文仍在日志里，可查回）。`)
  } else if (extras.pruneUncertain === true) {
    lines.push('剪枝中途失败，可能已有旧工具结果被剪短（原文仍在日志里，可查回）。')
  }
  const swallowed = Array.isArray(extras.swallowed) ? extras.swallowed : []
  if (swallowed.length) {
    lines.push(`这次切点跨过了轮次记录里缺失的 ${swallowed.map((t) => `T${t}`).join('、')}——它们的内容已经一起压进块里，块头标签只写到 to 那一轮。`)
  }
  if (extras.summaryText) lines.push(extras.summaryText)
  // 子代理/到线内联/plain 触发的压缩不是压缩专用轮：压完要继续任务，不能把回执当结论。
  lines.push(extras.continueLine === true ? RECEIPT_CONTINUE_LINE : RECEIPT_STOP_LINE)
  return lines
}

export function apply(ctx, rawConfig = {}) {
  // 老配置项先迁移（forgivePct → growthResetPct、根层的 notifySubagents 挪进 notice）：
  // 宿主保存配置后不会重新 apply，但启动时会，所以这里改一次就够；运行时那层读的也是同一个对象。
  // 迁移可能返回拷贝（宿主若冻结配置对象），后续一律用返回值。
  rawConfig = migrateConfig(rawConfig)
  // 自己先验一遍：不依赖宿主 schema，加载不到 schemastery 也不会静默放过写错的配置。
  // 宿主把带 volatile 标记的字段解析成引用对象（{ get(), [write] }），不是裸值；
  // 直接拿它做 typeof 判断会全部判错（数字/布尔都成了 object），所以先解引用。
  const plainConfig = unwrapVolatile(rawConfig)
  validateConfig(plainConfig)
  // 宿主保存 volatile 字段时只原地更新引用（loader 里 equalExceptVolatile → _commitVolatile），
  // **不会重新 apply**，所以启动时的快照会在改完参数后一直生效。这里改成每次读都解引用。
  const config = makeLiveConfig(rawConfig)
  const log = makeLogger('ebbing-context')
  // 可选预设同步：默认关闭。configEditor 是 profile 层服务，晚到也要能接上；
  // 缺了就不写任何配置，插件其它功能照常工作。
  let presetSync = null
  let presetSyncEditor = null
  let presetSyncUnavailableLogged = false
  let presetSyncActionEpoch = 0
  let presetSyncStopped = false
  let presetSyncMissingTimer = null
  // 关键：edit()/restore() 不能在宿主的配置事务里直接跑。interval 在模块首次
  // import 时创建（启动路径事务外），schedule() 只置 pending；真正写由 interval
  // 回调执行。这里只把 logger 接到本次 apply 的 logger 上。
  presetSchedulerLog = log
  // 停用超过宽限期后再次启用：取消遗留的停表定时器并复用/重开。
  presetScheduler.reopen()
  const presetRetryDelays = [1000, 3000, 10000]
  const PRESET_SYNC_EDITOR_GRACE_MS = 5000
  const presetSyncSettings = () => (typeof ctx.get === 'function' ? ctx.get('settings') : undefined)
  // 只把 describe() 的 revision 当作“可携带的宿主防并发证据”；拿不到就不拿它猜。
  const readPresetSyncRevision = (settings) => {
    if (!settings || typeof settings.describe !== 'function') return undefined
    try {
      const rows = settings.describe()
      if (!Array.isArray(rows)) return undefined
      const row = rows.find((item) => item && (item.ns === PRESET_SYNC_NS || item.id === PRESET_SYNC_NS))
      return row && Number.isFinite(row.revision) ? row.revision : undefined
    } catch {
      return undefined
    }
  }
  const clearPresetSyncMissingTimer = () => {
    if (presetSyncMissingTimer) {
      clearTimeout(presetSyncMissingTimer)
      presetSyncMissingTimer = null
    }
  }
  // 一次动作绑定 controller、宿主服务、代次与创建时的 revision；入队后才发生的新动作
  // 或旧作用域清理都会让旧动作失效，不能再拿实时配置冒充“仍是原操作”。
  const isPresetActionCurrent = (action) => {
    if (!action || presetSyncStopped) return false
    if (action.epoch !== presetSyncActionEpoch) return false
    if (action.generation !== presetSyncGeneration) return false
    if (action.controller) {
      if (action.controller !== presetSync) return false
      return !(typeof action.controller.isCurrent === 'function' && !action.controller.isCurrent())
    }
    return action.unavailable === true && !presetSync
  }
  const isSettingsConflict = (error) => Boolean(error
    && (error.code === 'SETTINGS_CONFLICT' || error.name === 'SettingsConflictError'))
  const writePresetSyncOff = async (action) => {
    if (!isPresetActionCurrent(action)) return { ok: false, stale: true, error: 'presetSync action superseded' }
    if (!config.presetSync) return { ok: false, stale: true, error: 'presetSync already off' }
    const settings = action.settings
    const revision = action.revision
    const ops = [{ op: 'set', path: ['presetSync'], value: false }]
    // 宿主写口支持 expectedRevision 时必须携带动作创建时的 revision。撤销冲突或任何
    // 写口错误都不再降级为无 revision 的 edit；否则旧失败动作会覆盖用户的新意图。
    if (settings && typeof settings.mutate === 'function' && Number.isFinite(revision)) {
      try {
        const result = await settings.mutate(PRESET_SYNC_NS, ops, revision)
        if (result !== false) return { ok: true }
        return { ok: false, error: 'settings.mutate returned false' }
      } catch (error) {
        return {
          ok: false,
          stale: isSettingsConflict(error),
          error: String((error && error.message) || error),
        }
      }
    }
    if (settings && typeof settings.mutate !== 'function'
      && typeof settings.update === 'function' && Number.isFinite(revision)) {
      try {
        const result = await settings.update(PRESET_SYNC_NS, { presetSync: false }, revision)
        if (result !== false) return { ok: true }
        return { ok: false, error: 'settings.update returned false' }
      } catch (error) {
        return {
          ok: false,
          stale: isSettingsConflict(error),
          error: String((error && error.message) || error),
        }
      }
    }
    // 老宿主没有 settings（或没有可用 revision）时，退回 configEditor 改本插件自己的
    // profile 行：只认明确的行 id，而且必须在编辑锁内再次确认动作/所有权/当前值。
    const editor = action.editor || presetSyncEditor
    if (editor && typeof editor.entries === 'function' && typeof editor.edit === 'function') {
      try {
        const entries = editor.entries()
        const own = Array.isArray(entries)
          ? entries.find((entry) => entry && entry.options && entry.options.id === PRESET_SYNC_NS)
          : undefined
        if (own) {
          let wrote = false
          let skipped = false
          await editor.edit(own, (current) => {
            wrote = false
            if (!isPresetActionCurrent(action) || !config.presetSync) {
              skipped = true
              const abort = new Error('presetSync action superseded')
              abort[PRESET_SYNC_LOCK_ABORT] = true
              throw abort
            }
            if (!current || current.presetSync !== true) {
              skipped = true
              const abort = new Error('presetSync already off in locked configuration')
              abort[PRESET_SYNC_LOCK_ABORT] = true
              throw abort
            }
            wrote = true
            return { ...current, presetSync: false }
          })
          if (wrote) return { ok: true }
          if (skipped) return { ok: false, stale: true, error: 'presetSync action superseded' }
        }
      } catch (error) {
        if (error && error[PRESET_SYNC_LOCK_ABORT] === true) {
          return { ok: false, stale: true, error: 'presetSync action superseded' }
        }
        return {
          ok: false,
          stale: isSettingsConflict(error),
          error: String((error && error.message) || error),
        }
      }
    }
    if (settings && (typeof settings.mutate === 'function' || typeof settings.update === 'function')) {
      return { ok: false, error: 'settings revision unavailable' }
    }
    return { ok: false, error: 'no config write port' }
  }
  const abandonPresetSync = async (result, action) => {
    if (!action || !action.enabled) return
    if (!isPresetActionCurrent(action) || !config.presetSync) return
    const reason = result && result.reason
      ? result.reason
      : (result && result.retry ? 'retries-exhausted' : 'unverified')
    log('preset-sync-enable-failed', { reason, attempts: result && result.retry ? 'exhausted' : 1 })
    if (!isPresetActionCurrent(action) || !config.presetSync) return
    const reverted = await writePresetSyncOff(action)
    if (reverted.ok) {
      log('preset-sync-enable-reverted', { reason })
    } else {
      log('preset-sync-enable-revert-failed', {
        reason,
        error: reverted.error,
        ...(reverted.stale ? { stale: true } : {}),
      })
    }
  }
  const runPresetAction = async (attempt = 0, action = null) => {
    if (action && action.epoch === presetSyncActionEpoch && action.controller === presetSync
      && action.controller && typeof action.controller.isCurrent === 'function' && !action.controller.isCurrent()) {
      log('preset-sync-superseded', { phase: 'preset-action' })
      return
    }
    if (!action || !isPresetActionCurrent(action) || !action.controller) return
    const result = action.enabled
      ? await action.controller.sync()
      : await action.controller.restore()
    if (!isPresetActionCurrent(action)) return
    if (result && result.retry) {
      if (attempt >= presetRetryDelays.length) {
        log('preset-sync-give-up', { attempts: attempt + 1 })
        if (action.enabled) await abandonPresetSync(result, action)
        return
      }
      const timer = setTimeout(() => {
        presetScheduler.schedule(() => runPresetAction(attempt + 1, action))
      }, presetRetryDelays[attempt])
      if (timer && typeof timer.unref === 'function') timer.unref()
    } else if (action.enabled && result && result.failed && !result.superseded) {
      await abandonPresetSync(result, action)
    }
  }
  const runUnloadRestore = async (controller, attempt = 0, generation = 0) => {
    // 卸载还原还在退避时插件被重新 apply：旧 controller 的 editor 可能已过期，
    // 不能拿它盖掉新 apply 刚写的镜像。
    if (generation !== presetSyncGeneration) {
      log('preset-sync-restore-superseded', { generation })
      return
    }
    if (typeof controller.isCurrent === 'function' && !controller.isCurrent()) {
      log('preset-sync-restore-superseded', { generation, reason: 'controller-superseded' })
      return
    }
    const result = await controller.restore()
    if (generation !== presetSyncGeneration) {
      log('preset-sync-restore-superseded', { generation })
      return
    }
    if (typeof controller.isCurrent === 'function' && !controller.isCurrent()) {
      log('preset-sync-restore-superseded', { generation, reason: 'controller-superseded' })
      return
    }
    if (result && result.retry) {
      if (attempt >= presetRetryDelays.length) {
        log('preset-sync-give-up', { phase: 'unload-restore', attempts: attempt + 1 })
        return
      }
      const timer = setTimeout(() => {
        presetScheduler.schedule(() => runUnloadRestore(controller, attempt + 1, generation))
      }, presetRetryDelays[attempt])
      if (timer && typeof timer.unref === 'function') timer.unref()
    }
  }
  const requestPresetAction = () => {
    const settings = presetSyncSettings()
    const action = {
      epoch: ++presetSyncActionEpoch,
      controller: presetSync,
      generation: presetSyncGeneration,
      editor: presetSyncEditor,
      settings,
      revision: readPresetSyncRevision(settings),
      enabled: config.presetSync === true,
      unavailable: false,
    }
    clearPresetSyncMissingTimer()
    if (action.controller) {
      presetScheduler.schedule(() => runPresetAction(0, action))
      return
    }
    // 服务不可能被“等待”成成功：给 configEditor 一个晚到宽限期；仍缺席时明确记
    // 不可用，并按失败路径尝试写回（有没有写口另记 reverted / revert-failed）。
    if (action.enabled && typeof setTimeout === 'function') {
      action.unavailable = true
      presetSyncMissingTimer = setTimeout(() => {
        presetSyncMissingTimer = null
        if (!isPresetActionCurrent(action) || presetSync || !config.presetSync) return
        if (!presetSyncUnavailableLogged) {
          presetSyncUnavailableLogged = true
          log('preset-sync-unavailable', { reason: 'configEditor missing' })
        }
        void abandonPresetSync({ reason: 'editor-missing' }, action)
      }, PRESET_SYNC_EDITOR_GRACE_MS)
      if (presetSyncMissingTimer && typeof presetSyncMissingTimer.unref === 'function') presetSyncMissingTimer.unref()
    }
  }
  // close() 只启动宽限期，不立刻清 interval；Cordis 的父子 fiber cleanup 不在
  // 同一个微任务里，子 fiber 的“排队还原”可以晚于这里进来。
  ctx.effect(() => () => presetScheduler.close())
  ctx.effect(() => () => {
    presetSyncStopped = true
    presetSyncActionEpoch += 1
    clearPresetSyncMissingTimer()
  }, 'ebbing-context: preset action stop')
  // 老测试桩/极小装配可能没有 ctx.inject；真实宿主必有。缺了只跳过可选项。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['configEditor'], (scope) => {
      if (!scope.configEditor) {
        if (!presetSyncUnavailableLogged) {
          presetSyncUnavailableLogged = true
          log('preset-sync-unavailable', { reason: 'configEditor missing' })
        }
        return
      }
      const profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
      const controller = createPresetSync({
        editor: scope.configEditor,
        log,
        home: profileContext && typeof profileContext.home === 'string' ? profileContext.home : undefined,
        runtimeVersion: profileContext && typeof profileContext.runtimeVersion === 'string' ? profileContext.runtimeVersion : undefined,
      })
      const generation = ++presetSyncGeneration
      presetSync = controller
      presetSyncEditor = scope.configEditor
      presetSyncUnavailableLogged = false
      scope.effect(() => {
        requestPresetAction()
        return () => {
          if (presetSync === controller) presetSync = null
          if (presetSyncEditor === scope.configEditor) presetSyncEditor = null
          // 停用/卸载时仍要尝试还原；这里只排队，不碰 configEditor 事务，
          // 并复用与同步相同的 1s/3s/10s 退避。
          presetScheduler.schedule(() => runUnloadRestore(controller, 0, generation))
        }
      }, 'ebbing-context: preset sync')
      // configEditor 晚到/测试桩先 apply：效果与启动时一致。
      requestPresetAction()
    })
  }
  // inject 的回调在服务缺失时根本不会执行。先进入同一套动作等待窗口：configEditor
  // 在宽限期内到达会替换本次动作；仍缺席则走上面的 editor-missing 失败路径。
  if (config.presetSync && !presetSync) requestPresetAction()
  // 模型零痕迹闸门：不支持会话的判定、缓存、when/restrict 分支都在 lib/mode.js。
  // 必须在 rebuild() 之前创建，工具注册才能拿到 when；prompt section 也读它。
  // PTC 直接注入需要真实的 compress/context_map 定义，rebuild() 时同步给 root state。
  let toolDefs = []
  const ptcHybrid = createPtcHybrid({ ctx, log, getTools: () => toolDefs })
  const modeGate = createModeGate({ ctx, config, log, ptcHybrid })
  // Host 组合的空转观测：agentLoop/llm 不在 inject 里（否则缺了连诊断命令都
  // 注册不了），但缺了 EC 永远等不到会话。只记一条日志 + /context-status 可见，
  // 不改闸门、不阻断加载。
  const hostGap = hostMissing(ctx)
  if (hostGap.length) log('host-incomplete', { missing: hostGap })
  // 静默夹取也要留痕：keepTurns 被夹过（0 → 1、999 → 50）时记一次日志，
  // 用户改完面板能在日志里看到实际生效的值（维护手册 §配置的承诺）。
  const keepTurnsLogged = { done: false }
  const reminded = new Map() // agentId -> { turn, count }：每轮最多一条，count 用来在第二次起换说法
  // 待发的提醒：命中之后每一步都覆盖一次（最后一步的读数最接近收尾那一刻），
  // 收尾时按「同一个 AbortSignal」把它认回来——turn-stopping 的载荷形状是 { turn, signal }，
  // 不保证带 agent（宿主 0.2.x 会用 agentEvents 融合注入 agent，但那是实现细节、不写进契约），
  // 所以认领只按 signal，不按 agentId。
  const pendingBySignal = new WeakMap() // 本轮信号 -> 待发记录
  const pendingByAgent = new Map() // agentId -> { signal, record }：只为清理异常收场留下的孤儿
  // agentId -> { turn, count }：这一轮报了超限，以及连着第几次。
  // 为什么要计数（设计约束）：宿主自带的压缩默认开着（auto: true），
  // 它会在同一次请求失败上自己救一次并返回 retry。我们要是当场就宣布"没救"、
  // 顺手把自动续作缴械，那句话就是假话——所以第一次只给中性提示，连着第二次才认死。
  // 成功收尾（turn-stopping 会来）就清零，下一次超限重新从"可能能自愈"开始。
  const overflowSaid = new Map()
  const foldQueues = new Map() // agentId -> Map<callId, { lines }>：等下一次 pre-step 收

  // 进程内状态只在会话活着时有意义：会话销毁就清掉，避免这两个表随会话数单调增长。
  // 会话销毁时把许可证也清掉
  ctx.on('agent/disposed', (payload) => {
    const disposedAgent = payload && payload.agent
    const id = disposedAgent ? disposedAgent.id : null
    if (!id) return
    // 同 id 的新完整对象已接管时，旧对象的迟到销毁不得清掉新会话的
    // 按 id 状态（尤其是 PTC 直接注入与 restriction）。
    if (disposedAgent && modeGate.isOtherAgent(disposedAgent)) return
    reminded.delete(id)
    pendingByAgent.delete(id)
    overflowSaid.delete(id)
    foldQueues.delete(id)
    // 按步的用量缓存也清掉：以前只在 compress 出口删自己的键，从不压缩的代理（尤其子代理）
    // 会一直留一条 agentId → 步戳（回归修复）。
    stepStamps.delete(id)
    currentSteps.delete(id)
    modeGate.forget(disposedAgent || id)
    // beginUsageStep 在 session.id 与 agentId 不同时还会记第二个键（readUsage 手上只有 session）：
    // 那个键也要跟着回收，否则每注销一个代理就残留一个短字符串（回归修复）。
    const goneSession = ctx.sessions.get(id)
    if (goneSession && typeof goneSession.id === 'string' && goneSession.id !== id) stepStamps.delete(goneSession.id)
    forget(id)
  })

  // 工具说明里的数字（单块上限、标题上限）和系统提示一样是"写死在注册文本里"的，
  // 而宿主保存 volatile 配置只会原地更新引用、不会重新 apply，所以这里做成可重建：
  // 收到 loader/volatile-update 就撤掉旧的、按新值重注册一遍。
  const rebuilders = []
  const rebuild = () => {
    for (const dispose of rebuilders.splice(0)) { try { dispose() } catch (e) { /* 单个失败不影响其他的重建 */ } }
    modeGate.refreshPrompt()
    const toolOptions = modeGate.toolOptions()
    const mapTool = contextMapTool(ctx, config, reminded, modeGate)
    const compressToolDef = compressTool(ctx, config, log, foldQueues, reminded, modeGate)
    toolDefs = [mapTool, compressToolDef]
    rebuilders.push(ctx.effect(() => ctx.tools.register(mapTool, toolOptions)))
    rebuilders.push(ctx.effect(() => ctx.tools.register(compressToolDef, toolOptions)))
    ptcHybrid.toolsChanged()
    const prompt = ctx.get('systemPrompt')
    if (prompt) rebuilders.push(ctx.effect(() => prompt.section({
      name: 'ebbing-context',
      order: 500,
      text: (context) => modeGate.promptText(context, () => ebbingPrompt(config, promptAudience(ctx, context))),
    })))
    // 幂等：systemPrompt 晚到导致 apply 时 start 退出、之后 rebuild 把它翻成
    // available 时，这里补注册 agent/created 监听；已 start 时不做任何事。
    modeGate.start()
  }
  // 插件卸载/重载时把 alpha.4 的 scoped restriction 一起撤掉；否则 agent 还在，
  // 工具名却被永久 deny，重装后也恢复不了。注册必须在 rebuild 之前：Cordis 反向
  // dispose，这样 stop 最后执行，先撤工具/提示段、再撤 restriction，不会先露工具。
  ctx.effect(() => () => modeGate.stop())
  rebuild()
  // 配置重载（profile 重组、插件开关、HMR）结束后再给 presetSync 一次机会；
  // 目标行晚到超过首轮重试、或上次 give-up 时，不必等下一次手动改配置。
  ctx.on('app-boot/config-reload', () => {
    if (presetSync || config.presetSync) requestPresetAction()
  })
  ctx.on('loader/volatile-update', () => {
    // 宿主这个事件本来就按 fiber 过滤、只送达本插件的监听器（cordis-plugin-loader 的
    // `_commitVolatile` 里 `Context.filter` 只放行 owner.fiber === fiber 才 emit），
    // 所以"别的插件改配置会打断我们"这个前提不成立——无条件重建就是对的（回归修复）。
    // 曾按载荷里的名字/键名过滤，结果把 segment/title/budget 这些真实改动全挡在门外：
    // 注册出去的提示词与工具描述会停在旧数字上，和运行时行为不一致。
    rebuild()
    modeGate.invalidate()
    // presetSync 是活配置：打开后同步、关闭后还原，但写操作必须由
    // presetScheduler 在事务外执行；这里只排队。其它字段变化时动作也是幂等的。
    if (presetSync || config.presetSync) requestPresetAction()
  })

  // /context-status：只读，给人看。插件出问题时先看它，而不是去翻日志文件。
  const commands = ctx.get('commands')
  if (commands && typeof commands.register === 'function') {
    ctx.effect(() =>
      commands.register({
        name: 'context-status',
        description: '看当前上下文的分层占用、块列表与可压位置（只读，不改任何东西；折叠失败或跳过的原因会附在末尾）。',
        handler: (invocation) => {
          const liveHostGap = hostMissing(ctx)
          const hostLine = liveHostGap.length
            ? `Host 组合不完整：缺 ${liveHostGap.join('、')}；插件已加载，但不会有会话可服务。\n\n`
            : ''
          const blocked = modeGate.blocked(invocation.agent)
          if (blocked) {
            const why = blocked === 'session-query-missing'
              ? (missingSessionQuery(ctx, config, invocation.agent, modeGate) || '缺少会话读回工具。')
              : modeReasonText(blocked)
            const sep = why.endsWith('。') ? '' : '。'
            return {
              kind: 'success',
              text: `${hostLine}当前会话不参与 Ebbing Context：${why}${sep}不会写任何压缩记录，也不会提醒；这是设计上的 no-op。`,
            }
          }
          try {
            const mapSession = ctx.sessions.get(invocation.agent.id)
        const mapUsage = mapSession ? readUsage(ctx, mapSession, config) : null
        // 只读命令也可能在叫醒轮里被打：场景必须和提醒/回执同源，否则它会印出
        // 与"压完就结束本轮"矛盾的「继续当前任务」须知（回归修复）。
        const mapCurrent = currentSteps.get(invocation.agent.id)
        const mapScene = sceneOf(ctx, invocation.agent, reminded, mapCurrent ? mapCurrent.turn : null)
        const rendered = renderMap(ctx, invocation.agent, config, mapUsage, isSubagent(ctx, invocation.agent), null, mapScene)
        // 正向信号：用户 2026-11-05 问「怎么知道读表层成功了」。读失败有错误回执，
        // 成功却什么都不说，于是补一行"读到什么"——数字对不上时也能一眼看出。
        const surfaceLine = (() => {
          try {
            const n = mapSession && mapSession.surface && Array.isArray(mapSession.surface.nodes)
              ? mapSession.surface.nodes.length
              : null
            const m = mapSession && typeof mapSession.deriveMessages === 'function'
              ? mapSession.deriveMessages().length
              : null
            if (n === null || m === null) return '表层读取：正常（节点数读不出，但地图已算出来）'
            return `表层读取：正常（${n} 个节点 / ${m} 条消息）`
          } catch (error) {
            return '表层读取：正常（但节点/消息数读不出：' + String((error && error.message) || error) + '）'
          }
        })()
        // 日志写没写出来也必须可见：以前建目录失败会永久关闭，出问题时连痕迹都没有。
        const logLine = (() => {
          try {
            const st = logStatus()
            if (!st.writable) return '运行日志：不可写（建不了目录，也退不到临时目录）'
            return st.origin === 'temp'
              ? `运行日志：${st.path}（DSH_HOME 下建不了，已退到临时目录）`
              : `运行日志：${st.path}`
          } catch (error) {
            return '运行日志：状态读不出（' + String((error && error.message) || error) + '）'
          }
        })()
        const text = hostLine + surfaceLine + '\n' + logLine + '\n\n' + rendered.text
        // 标记被跳过不是故障（§3.4 的两道护栏）：只在人手看的状态里提一句，
        // 免得排查"地图轮号和上下文里的标记对不上"时无从下手。
        const notes = rendered.zones && rendered.zones.markerNotes
        const markerText = notes && notes.length
          ? `\n\n有 ${notes.length} 条〔轮次标记〕与算出来的边界对不上，已跳过（定位仍按事件号，轮号可能偏粗）。`
          : ''
            // 折叠失败原本只写进日志文件：插件"看起来"一切正常，只是调用记录没折掉、白花 token。
            // 这里把它摆到人一眼能看到的地方。
            const queue = foldQueues.get(invocation.agent.id)
            const failure = queue && queue.lastError
            const skip = queue && queue.lastSkip
            const failureText = failure
              ? `\n\n折叠上一次失败（${failure.at}）：${failure.error}\n调用记录原样留着，没有伤到会话；但如果每次都失败，压缩就会多花一份摘要的钱。`
              : ''
            const skipText = skip
              ? `\n\n折叠上一次跳过（${skip.at}）：${skip.error}\n跳过不等于出错：调用记录没动，表层也没改写。`
              : ''
            return { kind: 'success', text: text + markerText + failureText + skipText }
          } catch (error) {
            return { kind: 'error', text: `看不了：${String(error && error.message ? error.message : error)}` }
          }
        },
      }),
    )
  }


  // 到线就提醒：只在**越线那一刻**报一条，掉回线下再重新上越线才会再报（掉线即复位）。
  // 不做任何机械措施——不自动压、不重试、不催 /compact。
  // 顺序要紧：先判定、收尾再投递（见 flushNotice），投递只在 turn-stopping 做。
  ctx.on('agent/pre-step', async (payload, next) => {
    // 不支持会话：模型侧已经看不到工具/提示词，这一步也绝不写任何节点。
    // 冷 cache（热加载/旧 agent）先按“不支持”放过去，异步补探，下一步再按真实结果走。
    const preAgent = payload && payload.agent
    const quiet = preAgent
      ? isSubagent(ctx, preAgent) && !(config.notice && config.notice.notifySubagents)
      : false
    const cold = !!preAgent && !modeGate.works(preAgent)
    if (cold) {
      // 冷 cache（热加载/旧 agent）：本步 tools.resolve/assemble 已经按 when=false
      // 收住工具与提示段，不能拿探测后的事后结论去写本步节点。这里只补探热 cache；
      // 标记/提醒/状态留到下一步（届时 tools 已可见）。
      // 探测只看 scope，不把步 signal 传给 assemble；allow 判定不受某一步取消影响。
      if (modeGate.needsProbe(preAgent)) {
        try { await modeGate.ensure(preAgent) } catch {}
      }
      if (!modeGate.works(preAgent)) return next()
    }
    // 探测 await 期间本轮可能已被取消；不要在已取消的轮里补写标记/提醒。
    if (payload && payload.signal && payload.signal.aborted) return next()
    if (!keepTurnsLogged.done) {
      keepTurnsLogged.done = true
      const rawKeep = rawConfig ? unwrapVolatile(rawConfig).keepTurns : undefined
      if (typeof rawKeep === 'number' && rawKeep !== config.keepTurns) {
        log('config-clamped', { agent: payload && payload.agent && payload.agent.id, from: rawKeep, to: config.keepTurns })
      }
    }

    // 宿主不在 waterfall 外层兜异常：抛出去会被 kick() 的 catch 静默吞掉，整轮不再发请求、
    // 用户也看不到原因（cordis events.ts waterfall 无 try/catch → agent-loop:1010 throwError）。
    // 所以这里自己兜住——任何一步失败只放弃本次动作，绝不阻断这一轮。
    // 轮次大纲损坏属于"插件在这种表上无法安全工作"，不是能降级的小问题：判不准每一轮到哪儿结束，
    // 切下去就可能把进行中的轮当已结束轮压掉。用户要求这种情况直接报成屏幕上的红色错误，
    // 这一轮不发请求（"本对话不可使用"），所以这条故意抛到 try 外面——让宿主的 throwError 走到 UI，
    // 而不是被我们自己吞掉。每一轮都重判：真修好了（日志重新可用）就自己恢复，不用重启。
    // 配置硬错误与大纲损坏一样不许降级：keepTurns < 1 等于允许把进行中的轮压掉。
    // 只在"根 agent"上工作：子代理是我们派出去干活的助手，不是用户在聊的这份对话。
    // 不过 `notice.notifySubagents` 默认 true——子代理也会碰到已压缩的表层，没有轮次标记
    // 就看不出块盖住了哪几轮，所以默认连子代理一起写；只有用户把它关掉时才静默。
    // 子代理判据见 isSubagent()：0.2.2-rc.2 起看持久化会话头，老宿主退回 `agents.roots()`。
    // 只读检查（用户定下的规矩）：日志里停着没闭合的压缩事务时，**这一轮什么节点都不写**。
    // 为什么不等 compress 自己拒：宿主在写 turn/start 之后、我们第一次拿到控制权时，
    // 只要再 append 一个节点（轮次标记、提醒都不行），这条日志就更难修；
    // 而"打开/恢复会话"本身会先补 turn/end，那一步直接把日志写死（重放报 SessionFormatError）。
    // 抛到 try 外面 → 宿主把它当红色错误显示，这一轮不发请求。
    // openCompaction 认的是"end-seed 之前没闭合"的孤儿；被宿主认领过（后面有 end-seed）的返回 null，
    // 那种情况不会误报——见 blocks.js 的注释。
    if (!quiet) {
      const stuckSession = ctx.sessions.get(payload.agent.id)
      const stuck = stuckSession ? openCompaction(stuckSession) : null
      if (stuck) {
        log('pre-step-open-compaction', { seq: stuck.seq, compactionId: stuck.compactionId })
        throw new Error(
          '发现日志里有一个没有结束的压缩事务（compaction/start 缺 compaction/end，' +
            'compactionId=' + (stuck.compactionId || '（没有写 id）') + '，事件号 ' + stuck.seq + '）。' +
            '这一轮不会写任何东西、也不会发请求：再往这条会话里写节点会让它的日志彻底打不开。' +
            '先完全退出 DSH，备份会话日志，再补一条配对的 compaction/end（同一个 compactionId、同一个 turn，带 error）' +
            '或从那条 compaction/start 之后截断；确认能正常加载之后再回来继续对话。' +
            '（界面里还能看到历史消息，是因为宿主在重启前不会重放校验——不要在这条会话里继续发消息。）',
        )
      }
    }
    // 正常情况下每一步只扫一次表层：三个用途共用这一份（判大纲损坏 / 区超限 / 哪几层压得动）。
    // 只有 foldPending 真折掉一对节点后重读一次（下面的 folded 分支）——否则快照还带
    // 已消失的 call/result seq，会把同一 pre-step 新登记的 pending 在收尾误杀。
    // 以前这三处各扫一遍，长会话每轮要做上百万次比较（设计约束）。
    beginUsageStep(payload.agent.id, payload.turn, payload.step, ctx.sessions.get(payload.agent.id))
    currentSteps.set(payload.agent.id, { turn: payload.turn, step: payload.step })
    let stepZones = null
    try {
      const stepSession = ctx.sessions.get(payload.agent.id)
      if (stepSession) stepZones = readZones(ctx, stepSession, payload.agent, log)
    } catch (error) {
      // 读不到表层就退化成"这一步没有区快照"：后面的提醒会少一张地图。
      // 以前这里是一个空 catch，日志里一个字都没有，出了问题查不到（回归修复）。
      if (typeof log === 'function') log('read-zones-failed', { error: errText(error) })
    }
    const broken = quiet ? null : fatalOutline(ctx, payload, stepZones, log)
    if (broken) throw new Error(broken)
    // 冷转热的这一步：只读护栏（孤儿压缩事务/大纲损坏）已经跑过；本步仍不写
    // 标记/提醒/状态，下一步 warm 再走写段。不能把护栏也一起跳过。
    if (cold) return next()
    try {
      // 先收上一次 compress 的调用记录：这一步仍在同一个 turn 内，且在下一次请求之前，
      // 所以那份参数副本不会再被发出去一次。
      // 折叠只是收拾我们自己的回执，不算'打扰'：关掉子代理通知时也要折（回归修复）。
      const folded = foldPending(ctx, config, foldQueues, payload, log)
      if (folded) {
        // 折叠刚把尾部 call+result 换成一个短注节点。stepZones 在折叠前读的那份还包含
        // 两个已消失的 seq；同一 pre-step 若又登记 pending，收尾的过期检查会把它误判成
        // “宿主压缩过”而丢掉提醒。折叠只发生在新压缩成功后的下一步，这里重读一次表层。
        try {
          stepZones = readZones(ctx, ctx.sessions.get(payload.agent.id), payload.agent, log)
        } catch (error) {
          stepZones = null
          if (typeof log === 'function') log('read-zones-after-fold-failed', { error: errText(error) })
        }
      }
      // 这里不碰工具返回。主动剪枝只在显式 compress 且自估占用达到实际输入上限
      // 100% 时触发；宿主的压力剪枝与溢出恢复仍由宿主自行决定。
      // 上一轮以异常/取消收场时 turn-stopping 不会来，那条提醒的信号已经作废。
      // 它记录的是「那一刻」的读数，发出去就是过期信息——直接丢掉，让这一步重新判一次。
      dropStaleNotice(pendingByAgent, payload, log)
      // 先确保状态存在（需要时从盘上回灌）：否则重启后第一次 pre-step 里
      // noteUserSpoke 看不到状态，认领到的提醒就白认了，整轮退化成 plain。
      if (payload.agent && payload.agent.id) ensureState(ctx, reminded, payload.agent.id)
      // 用户真的开口了/提醒被认领了：记录本轮场景并落盘（重启后同轮不退化）。
      // 基线还没定（st.tokens 不是数字）时 persistGrowth 静默跳过，退回既有的“重启后按当前用量起步”降级态。
      if (noteUserSpoke(reminded, payload) && payload.agent && payload.agent.id) {
        persistGrowth(ctx, payload.agent.id, reminded.get(payload.agent.id), log)
      }
      // 轮次标记与提醒无关：它就是"这一轮从哪开始"的路标，模型靠它把「压掉 T1–T15」对上号。
      // 正常情况下上一轮收尾已经写好「下一轮 T{N}」；没写（异常收场、会话开头、老历史）这里补。
      // 必须先于 remindIfNeeded：到线轮内提醒要写在标记之后，否则会被轮次锚点算进
      // 上一轮（它就落在可压区间里，可能被 to=T{N-1} 一起压掉）。
      if (!quiet) ensureTurnMarker(ctx, reminded, payload, log)
      if (!quiet && config.notice.enabled) remindIfNeeded(ctx, config, reminded, pendingBySignal, pendingByAgent, payload, log, stepZones, modeGate)
    } catch (error) {
      // 任何失败都只放弃本次动作，不打断这一轮：插件没有"值得让宿主报红"的错误——
      // 报红发生在用户消息被 claim 之后，等于吞掉用户的话。
      log('pre-step', { agent: payload.agent && payload.agent.id, error: String((error && error.message) || error) })
    }
    return next()
  })

  // 本轮收尾：把这一步之前攒下的提醒发出去。发法有两种（见 deliverNotice）：
  //   · 正常情况下直接 agent.followup() 排进 inbox 的 next-turn —— 宿主在本轮 turn/end 之后
  //     发现 inbox 有货就立刻开新的一轮，于是模型在用户下一条消息之前就被叫醒去压；
  //   · 这一轮本来就是被叫醒的那轮（或者拿不到 agent）就退化成尾部追加，只留记录、不再连环叫醒。
  // serial 事件：宿主用 `dispatch.serial(...)` 派发（dsh-agent-loop 的收尾处），
  // 监听器只收到荷载，**没有 next 参数**。这里若写 `return next()` 就是
  // `TypeError: next is not a function` —— 收尾阶段抛错会让整轮以失败结束
  // （真机反馈：模型已经答完，界面却报 "本轮运行失败 next is not a function"）。
  // 同理要自己兜异常：抛出去会拦掉宿主的收尾流程。
  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      // 不支持会话不写标记、不发提醒、不折叠、不清状态；整个收尾直接跳过。
      const stopAgent = payload && payload.agent
      if (stopAgent && !modeGate.works(stopAgent)) {
        if (modeGate.needsProbe(stopAgent)) {
          try { await modeGate.ensure(stopAgent) } catch {}
        }
        if (!modeGate.works(stopAgent)) return
      }
      if (payload && payload.signal && payload.signal.aborted) return
      // 到线内联提醒可能在本轮某步写下了旧地图，随后宿主溢出压缩把它替换掉了一半内容。
      // 收尾时再检查一次：旧提醒若还在表层，补一句“地图过期”的校正，免得下一轮照旧轮号压。
      // 会话搜索被关时压缩工具本来停用，不补一句让模型去调用 unavailable 工具的校正。
      // 提醒总开关关掉时同样不补（correctStaleLineNotice 里也有同一道守卫）。
      if (!stopAgent || !missingSessionQuery(ctx, config, stopAgent, modeGate)) correctStaleLineNotice(ctx, config, reminded, payload, log)
      if (isSubagent(ctx, payload.agent) && !(config.notice && config.notice.notifySubagents)) {
        // 静默子代理也要清超窗计数：它同样会走请求失败事件记一笔，而收尾被这里早退，
        // 攒两次就变成"连着两轮超窗"、误停它的自动续作（回归修复）。
        if (payload.agent && payload.agent.id) overflowSaid.delete(payload.agent.id)
        if (payload.agent && payload.agent.id) currentSteps.delete(payload.agent.id)
        return
      }
      // 收尾前补一次折叠（设计约束）：压缩恰好是本轮最后一个动作时（被截断、
      // 用户点了停止、没有下一步了），下面写轮次标记会把「调用 + 返回」挤出队尾，
      // 下一轮只能判 not-tail 永久放弃——那份参数副本和整张地图此后每轮都要再发一遍。
      // 这里先折一次：只折队尾那一对（缓存不变式不变），折不成就算了，不重试。
      // 收尾载荷不保证带 agent（宿主 0.2.x 靠 agentEvents 融合才补上），没有就跳过。
      // 单独包一层 catch：折叠失败不能把后面的轮次标记一起拖下水——标记缺了，
      // 下一轮的地图就少一个锚点，比多花几百 token 严重得多。
      if (payload.agent) {
        try {
          foldPending(ctx, config, foldQueues, payload, log)
        } catch (error) {
          log('fold-at-turn-end', { error: String((error && error.message) || error) })
        }
      }
      // 这一轮正常收尾 = 请求成功过：超窗的"连着第几次"清零，下次重新从"可能能自愈"开始。
      if (payload.agent && payload.agent.id) overflowSaid.delete(payload.agent.id)
      flushNotice(ctx, config, reminded, pendingBySignal, pendingByAgent, payload, log)
      // 先发再结算：刚发出去的那条会把 growthPending 记成本轮，这里看到 turn <= pending 就跳过；
      // 真正要结算的是"上一轮发的提醒，这一轮还没压"。
      settleGrowth(ctx, config, reminded, payload, log)
      // 给"下一轮"留路标：这一轮压不压都不影响它，它只是告诉模型下一轮的轮号。
      markNextTurn(ctx, reminded, payload, log)
      // 这一轮已经收尾：清掉"当前步骤"缓存。否则轮与轮之间（以及叫醒轮收尾后）
      // 跑 /context-status 会拿上一轮的 turn + 未清的 autoTurn 误判成叫醒轮（回归修复）。
      if (payload.agent && payload.agent.id) currentSteps.delete(payload.agent.id)
    } catch (error) {
      log('turn-stopping', { error: String((error && error.message) || error) })
    }
  })

  // 真的超了：只报一句，不自动压缩、不重试、不改写历史。
  // 同一轮只报一条：宿主可能在同一轮里重试多次，不去重会把这句话刷屏。
  // 两次判定（设计约束）：宿主的 compaction-basic 默认 auto: true，它会在
  // 同一次失败上做 overflow 恢复并返回 retry。第一次超限就宣布"没救"是假话，
  // 所以第一次只给中性提示（不 disarm）；连着第二次还超，才认死并停掉自动续作。
  //
  // 宿主请求失败事件与载荷解析在 lib/host/request-*.js：
  // 0.4.0-alpha.1+ 的适配器只订阅 `agent/request-finish`，旧宿主适配器只订阅
  // `agent/request-error`，无法判定版本时才由桥接适配器保守地同时接两代。
  // 核心只处理归一化后的超窗事件：不支持会话不写提示、不 disarm goal。
  const handleRequestFailureEvent = async ({ overflow, agent, turn, logEvent, signal }) => {
    const errorAgent = agent
    let active = true
    if (errorAgent && !modeGate.works(errorAgent)) {
      if (modeGate.needsProbe(errorAgent)) {
        try { await modeGate.ensure(errorAgent) } catch {}
      }
      if (!modeGate.works(errorAgent)) active = false
    }
    // 冷 mode 探测是异步的：等它回来时这一轮可能已经被用户取消（或 prompt 已 abort）。
    // 取消后的失败事件不能落一条持久的超窗提示，更不能推进「连续两次」计数/停掉 goal。
    if (signal && signal.aborted) return
    if (!active || !overflow) return
    const id = errorAgent.id
    const prev = overflowSaid.get(id)
    // 同一轮里宿主可能重试多次（每次失败都派一次）：只记一次，
    // 否则一轮五次重试就会被数成"连着两轮"，第一次超窗就缴了自动续作。
    const repeat = Boolean(prev && prev.turn === turn)
    const count = repeat ? prev.count : (prev ? prev.count + 1 : 1)
    overflowSaid.set(id, { turn, count })
    if (!repeat && count === 1) {
      log('overflow-first', { agent: id, turn })
      try {
        appendNotice(ctx, id,
          '〔Ebbing Context 超窗提示 · 插件注入，不是用户说的话〕\n' + OWN_SENTINEL + '\n' +
          '上下文超出窗口，这一轮被服务端拒掉了。宿主自带的压缩如果开着，它可能自己救一次、' +
          '然后这一轮照常继续——如果下一轮恢复正常，请忽略这句话。' +
          '要是连着两轮都被服务端拒掉，我会再报一次，那时才真的压不动。', log)
      } catch (error) {
        log(logEvent, { agent: id, error: String((error && error.message) || error) })
      }
    } else if (!repeat && count === 2) {
      // 连着第二次：这时候才停。超限就停是不让 goal 自动续作一轮一轮地重新撞上去。
      // disarm 只摘掉「自动续作」这层权限，不动 goal 的落盘状态与人可见的 revision，人随时能 resume。
      try {
        const goals = ctx.get('goals')
        if (goals && typeof goals.disarm === 'function') goals.disarm(errorAgent)
      } catch {}
      log('overflow-dead', { agent: id, turn })
      try {
        appendNotice(ctx, id,
          '〔Ebbing Context 超窗提示 · 插件注入，不是用户说的话〕\n' + OWN_SENTINEL + '\n' +
          '连着两轮都超出窗口，停在这里、不会自动重试；自动续作也已经停掉。' +
          '现在每次请求都还会超窗口，compress 要依附在一次成功的请求上才调得动，所以插件此刻压不动。' +
          '建议把 maxTokens 调小，或者换一个窗口更大的模型，然后发一句话继续。' +
          '如果这两条都做不到，要不要用宿主自带的压缩由你决定——它会把分层拍平（表层上只剩它写的那段摘要，我们的块不再出现），' +
          '原文事件仍在会话日志里，装了会话搜索时可以按事件号读回来。', log)
      } catch (error) {
        // 报错本身宁可不报，也不能让这一轮死得无声无息。
        log(logEvent, { agent: id, error: String((error && error.message) || error) })
      }
    }
  }
  attachRequestFailures(ctx, handleRequestFailureEvent, log)
}

function foldQueueFor(queues, agentId) {
  let queue = queues.get(agentId)
  if (!queue) {
    queue = new Map()
    queues.set(agentId, queue)
  }
  return queue
}

// 显式压缩的主动剪枝在 compress 工具调用内按实时自估 100% 门槛处理；
// 这里只保留工具调用记录的折叠队列，不改工具返回。

// 导出仅供测试：这一层是胶水层，纯函数测不到它，而"用了外层作用域的变量却没接收成参数"
// 这类错误只有真跑一次才会暴露（见 ee1fb7e）。plugin/test/prestep.test.mjs 直接调它。
export function foldPending(ctx, config, queues, payload, log) {
  const id = payload.agent.id
  const queue = queues.get(id)
  // 关着的时候不消费队列：留着的待折项过几轮就全是"已经进过请求"的节点，
  // 重开那天再折它们，等于把那段历史的前缀缓存白废一次。所以关着就直接清空。
  if (!config.foldCallRecord) {
    if (queue && queue.size) queue.clear()
    return
  }
  try {
    const session = ctx.sessions.get(id)
    if (!session) return
    if (!queue || queue.size === 0) return
    const r = foldCallRecordEx(session, queue, config, ctx)
    if (r.note) {
      log('fold-call-record', { agent: id })
      // 折叠只替换尾部的「调用 + 返回」两条 raw 节点，三层块的 seq 一个都没动；
      // 许可证指纹也只盯这三层的 seq（见 lib/license.js），所以这里不需要再对齐什么。
      // 曾经在此 { restate(id, session, readZones(...)) }：那会让每步多扫一遍表层，
      // 而按现在的指纹口径它本来就是恒等运算（回归修复）。
      // 成功就抹掉上一次的失败记录：那个错误已经被下一轮覆盖掉了，不该一直挂在状态里。
      queue.lastError = null
      queue.lastSkip = null
      queue.failures = 0
      return true
    }

    // 下面是"折不掉"：这些情形都不会自己好转，也不会靠重试变好。
    // 记一次跳过（不是失败）、把这一条丢掉，原因留给 /context-status，不再每轮白撞。
    if (r.reason === 'empty' || r.reason === 'disabled') return
    if (r.callId) queue.delete(String(r.callId))
    const STRUCTURAL = ['no-entry', 'no-tail-pair', 'parallel-call', 'not-tail', 'node-unknown', 'error-result', 'not-adjacent', 'no-nodes', 'no-messages']
    if (STRUCTURAL.includes(r.reason)) {
      // 尾部那一对已经不是我们的调用时（no-tail-pair 不带 callId），队列里剩下的全是陈旧项。
      // 表层本身不够两条节点（no-nodes / no-messages）同理：这一轮什么都没折的必要，直接清空。
      if (r.reason === 'no-tail-pair' || r.reason === 'no-nodes' || r.reason === 'no-messages') queue.clear()
      queue.failures = 0
      queue.lastSkip = { at: new Date().toISOString(), error: FOLD_REASON_TEXT[r.reason] || r.reason }
      log('fold-call-record-skipped', { agent: id, error: queue.lastSkip.error })
      return
    }
    queue.failures = (queue.failures || 0) + 1
    queue.lastError = { at: new Date().toISOString(), error: FOLD_REASON_TEXT[r.reason] || r.reason }
    log('fold-call-record-failed', { agent: id, error: queue.lastError.error, attempt: queue.failures })
  } catch (error) {
    // 折不了就算了：原样留着调用记录，只是多花那点 token。绝不能因此让这一轮起不来。
    // 但也不能只有日志里知道——/context-status 会把它打出来（见下面 handler）。
    queue.failures = (queue.failures || 0) + 1
    queue.lastError = { at: new Date().toISOString(), error: errText(error) }
    log('fold-call-record-failed', { agent: id, error: errText(error), attempt: queue.failures })
    if (queue.failures >= 2) queue.clear()
  }
}

// 折叠没成的原因翻译成一句能给人看的话（/context-status 直接显示）。
const FOLD_REASON_TEXT = {
  'not-adjacent': '调用与返回之间夹了别的节点',
  'error-result': '这次调用的结果本身是失败的，不折（留着原样，免得短注说"已经成功"）',
  'node-unknown': '定位不到这次调用在表层上的位置（会话里出现了空节点），这一条不再重试',
  'no-entry': '待折队列里没有这一条（多半是同一 callId 又被调了一次），不再重试',
  'no-tail-pair': '尾部那一对已经不是这次调用了（后来又被别的消息顶走），这一条不再重试',
  'parallel-call': '这次调用和别的工具调用挤在同一条消息里，整段替换会连累它们，所以不折（那份摘要参数副本要等下一次压缩把它遮蔽掉）',
  'not-tail': '这一对已经不是表层的最后两个节点了（那次请求早发出去了），再改写只会废掉前缀缓存，所以不折',
  'no-nodes': '表层上还不够两条节点，没什么可折的（等下一轮）',
  'no-messages': '拿不到派生消息，没法确认哪一条是调用（这一轮不折）',
}

// 三种触发条件各自独立，同一条提醒里可以同时给出多条理由：
//   1) 占用达到 triggerPct（每一轮一条）
//   2) 自上次提醒之后又长了 notice.growthTokens（总量还没到线时这条会先叫）
//   3) 某一层区超出设计容量（每层各自只在第一次越线时提醒，回落再涨才会再提醒）
//
// 这一步只做判定、只留一条待发记录，一个节点都不写：投递统一在收尾（flushNotice）。
// 每一步都会重算并覆盖这条记录，所以收尾拿到的是"最后一步看到的那份读数"——
// 既不额外多算一遍，也不会拿开头那一步的旧数字去说话。
// 轮次大纲损坏的判定（设计约束）：只有"日志在手、且与表层自相矛盾"才算损坏。
// 日志里根本没有 turn/start（测试桩、或宿主换了装载方式）时宁可先不动——那是"看不到"，不是"矛盾"。
function fatalOutline(ctx, payload, zones, log) {
  try {
    const id = payload && payload.agent && payload.agent.id
    const session = id ? ctx.sessions.get(id) : null
    if (!session) return null
    const events = readSessionEvents(session)
    if (!Array.isArray(events) || events.length === 0) return null
    const live = zones || readZones(ctx, session, payload && payload.agent)
    if (!live) return null
    // 表层顺序自检（防护性检查）：批次中途失败可能留下层级倒挂的表。
    // 这种表还能对话，但继续压只会把错传下去，所以和"大纲损坏"一样处理：报红、停下。
    const order = zoneOrderFault(live)
    if (order) {
      return (
        `Ebbing Context 已停用这次对话：会话表层的层级顺序坏了（${order}）` +
        '继续压会把错越传越深。这一条消息没有被存进历史（宿主已把它从队列取走），' +
        '修好之前请不要再发；要接着用这份历史，在插件页关掉 Ebbing Context。'
      )
    }
    if (!live.outlineFault) return null
    // 'current' 不再是一种故障（回归修复）：宿主每轮第 1 步都还没把
    // 用户消息写进表层，于是"当前轮 0 节点"在每一轮都成立。把它当损坏 = 每条消息
    // 都被拦下来、而宿主已经把消息从 inbox 取走、不会还回来。这里只处理真损坏。
    if (live.outlineFault !== 'order') return null
    const why = '乱序'
    const detail = live.outlineFaultDetail ? `（${live.outlineFaultDetail}）` : ''
    return (
      `Ebbing Context 已停用这次对话：轮次大纲损坏（${why}）${detail}。` +
      '判不准每一轮到哪儿结束，再压就可能切错轮次边界、把进行中的内容当成已结束的压掉，' +
      '所以插件拒绝在这种表上继续工作。注意：这一条消息没有被存进历史（宿主已把它从队列取走），' +
      '修好之前请不要再发。要接着用这份历史，请在插件页关掉 Ebbing Context；关掉后本对话恢复可用。'
    )
  } catch (error) {
    // 自检本身失败时不能装作"没事"：记一条，至少日志里查得到（回归修复）。
    if (typeof log === 'function') log('fatal-outline-failed', { error: errText(error) })
    return null
  }
}

function remindIfNeeded(ctx, config, state, bySignal, byAgent, payload, log, stepZones, modeGate) {
  const session = ctx.sessions.get(payload.agent.id)
  if (!session) return
  const usage = readUsage(ctx, session, config)
  if (!usage) return

  const id = payload.agent.id
  const subagent = isSubagent(ctx, payload.agent)
  const turn = typeof payload.turn === 'number' ? payload.turn : null
  // 拿不到轮号就别开口：`autoTurn` 的初值也是 null，`null === null` 恒真，
  // 会把"每个会话的第一条提醒"永久吃掉（宿主现在恒给数字，这里只防兜底漏洞）。
  if (turn === null) return
  const st = ensureState(ctx, state, id)
  // 运行时 keepTurns：占用达到总长线（triggerPct）时本步按 0 生效（不写回配置），
  // 占用回到线下自动恢复。判据与地图/compress 同源，见 blocks.js 的 keepTurnsState()。
  const keepNow = keepTurnsState(config, usage)
  const keepTurnsNow = keepNow.value

  // 第一次见到这个会话就把"上一次提醒时的量"定为当前量，否则增长触发永远没有基线、开不了口。
  if (st.tokens === null) {
    st.tokens = usage.used
    persistGrowth(ctx, id, st, log)
  }
  // 到线指示灯要在这里维护，不能放到"被叫醒就早退"之后：叫醒轮本来就该跳过登记，
  // 但它在那一轮里可能把占用压到线下、又被下一条大消息顶回线上——早退时跳过复位，
  // 这次"掉下去又越上来"就永远不报了（回归修复）。
  const aboveLine = keepNow.auto
  if (!aboveLine && (st.lineOn || st.lineRemindedRatio !== null)) {
    st.lineOn = false
    st.lineRemindedRatio = null
    // 灯灭要落盘：否则重启后 hydrate 回 true，下一次越线会被当成"还亮着"，
    // 吞掉一次到线提醒（回归修复）。
    persistGrowth(ctx, id, st, log)
  }
  // 会话搜索没开时 compress 与 context_map 都停用：叫醒只会让模型照地图撞墙（回归修复）。
  // 闸门必须放在上面两行**之后**：整个"停用 → 启用"期间占用掉到线下时，指示灯也得复位，
  // 否则重新启用后再次越线会被当成"还亮着"，那一次到线提醒永久丢掉（回归修复）。
  // 早退时顺手把这一步之前登记的提醒作废：工具都停着，叫醒它只会吃一次拒绝。
  if (missingSessionQuery(ctx, config, payload.agent, modeGate)) {
    if (!st.loggedSearchBlock && typeof log === 'function') {
      st.loggedSearchBlock = true
      log('remind-skip-no-session-search', { agent: id })
    }
    forgetPending(bySignal, byAgent, id, payload.signal)
    return
  }
  // 上一条到线内联地图若被宿主/插件压缩过，先留下校正并复位指示灯：
  // 后面若仍越线，会照本步的新状态再发一张新地图；否则只校正不重复叫醒。
  correctStaleLineNotice(ctx, config, state, payload, log, usage)
  // 到线重复提醒：档位固定锚在总长线，从提醒线起每 step 个百分点一档（默认 5），
  // 进入下一档才再提醒；跨多档只发一条，回落到线下才复位。下一次取当前位置之上的
  // 固定档（例如 75 线、5 步长：79.9% 之下一次是 80%）。
  const lineRepeatStepPct = Number.isFinite(config.lineRepeatStepPct)
    ? config.lineRepeatStepPct
    : DEFAULTS.lineRepeatStepPct
  if (aboveLine && st.lineOn && !Number.isFinite(st.lineRemindedRatio) && Number.isFinite(keepNow.ratio)) {
    // 旧状态或刚启用重复提醒：先按当前比例收养，不额外补一条旧提醒。
    st.lineRemindedRatio = keepNow.ratio
    persistGrowth(ctx, id, st, log)
  }
  // 这一轮本来就是被叫醒的那一轮：不再登记第二条。但到线例外——叫醒轮里跨到线
  // 仍要当步内联提醒（用户 2026-11-14 裁定），所以这个早退移到 onLine 之后。
  const grew = usage.used - st.tokens
  const onLine = aboveLine && !st.lineOn
  let lineRepeat = false
  if (!onLine && aboveLine && st.lineOn && lineRepeatStepPct > 0
    && Number.isFinite(keepNow.ratio) && Number.isFinite(st.lineRemindedRatio)) {
    const bandOf = (ratio) => Math.floor(((ratio - keepNow.line) * 100) / lineRepeatStepPct + 1e-9)
    lineRepeat = bandOf(keepNow.ratio) > bandOf(st.lineRemindedRatio)
  }
  const lineDue = onLine || lineRepeat
  if (!subagent && st.autoTurn === turn && !lineDue) {
    forgetPending(bySignal, byAgent, id, payload.signal)
    return
  }
  // 增长门槛可能是"原额"，也可能是上一次没压成时被砍到的一半（用户要求 第 2 条）。
  const growthQuota = typeof st.growthQuota === 'number' ? st.growthQuota : config.notice.growthTokens
  const onGrowth = growthQuota > 0 && grew >= growthQuota

  // 同一轮里占用明显下降（压缩成功、宿主剪枝、用户撤销）说明表层已经变了：
  // 把区快照作废、重新扫一遍。否则同一个 turn 后面的步还在用压缩前的读数，
  // 收尾就会发出「L1 已超 626/400」而同一张地图显示「313/400、不足 2 块」
  // 这种自相矛盾的提醒（回归修复）。
  if (st.zonesTurn === turn && typeof st.tokens === 'number' && st.tokens > 0) {
    const dropped = st.tokens - usage.used
    if (dropped > Math.max(1, Math.round(st.tokens * 0.05))) {
      st.zonesTurn = null
      // 「压得动」是拿同一份区快照算的：快照作废，这份判断也得跟着重算，
      // 否则会拿压缩前的"l1 还有两块可压"去给压缩后的表发提醒（回归修复）。
      st.compressTurn = null
      st.compressKeep = null
    }
  }
  // 基线比当前用量还高（宿主 /compact、剪枝、窗口变小）：grew 会长期为负，增长触发
  // 要等用量爬回旧基线才可能再响。以当前用量为新基线重新起算（回归修复）。
  // 必须放在"占用明显下降"检测**之后**：那个检测也读 st.tokens，提前改它会让压缩后的
  // 旧区快照不被作废（S2 回归测试抓到的正是这条）。
  if (typeof st.tokens === 'number' && usage.used > 0 && usage.used < st.tokens) {
    // `used > 0` 防的是读数瞬时归零/少计：把基线写成 0，下一步就会凭空报一次增长。
    const from = st.tokens
    st.tokens = usage.used
    // 缩水 = 表层在插件没看见的时候被压过（宿主 /compact、剪枝、窗口变小）。
    // 按 §7.4「任何原因触发的压缩都重置增长状态」的口径，半额门槛也一起清掉；
    // 留着它会让下一次提醒按缩水前的半额早来。
    st.growthQuota = null
    persistGrowth(ctx, id, st, log)
    log('growth-baseline-shrunk', { agent: id, from, to: st.tokens })
  }
  // 区超限要全量扫一遍日志，所以每轮最多扫一次；同一轮后面几步复用这次结果，
  // 既省重复扫描，也免得同一条提醒在几步之间理由来回变。
  if (st.zonesTurn !== turn) {
    st.zonesTurn = turn
    // 区配额与触发线必须用同一个分母（实际输入上限预算），否则两套账。
    st.zonesOver = readZoneOver(session, config, usage.budget, stepZones, log)
    st.ambiguous = stepZones ? stepZones.ambiguous === true : false
  }
  // 「哪一层现在真压得动」只在**可能真开口**时才估（回归修复）：
  // 估 l0 要把整段原文逐个 token 数一遍，而到线、增长、区超限一件都没发生的那一轮，
  // 这份结果算出来只会被丢掉。先看这一轮到底有没有理由发提醒；同一轮只算一次。
  const maybeTell = lineDue || onGrowth ||
    ['l1', 'l2', 'l3'].some((key) => st.zonesOver && st.zonesOver[key])
  const thresholdSig = ['l1', 'l2', 'l3'].map((key) => {
    const value = config.minCompressPct && config.minCompressPct[key]
    return Number.isFinite(value) ? value : ''
  }).join('/')
  const budgetSig = ['l1', 'l2', 'l3'].map((key) => {
    const value = config.budget && config.budget[key]
    return Number.isFinite(value) ? value : ''
  }).join('/')
  const gateSig = `${aboveLine ? 1 : 0}|${thresholdSig}|${budgetSig}|${Number.isFinite(usage.budget) ? usage.budget : ''}`
  if (maybeTell && (st.compressTurn !== turn || st.compressKeep !== keepTurnsNow || st.compressGate !== gateSig)) {
    st.compressTurn = turn
    st.compressKeep = keepTurnsNow
    st.compressGate = gateSig
    // 第一步：把表层读出来。读失败按用户 2026-11-05 的裁定**降级**（不抛红）：抛出发生在
    // 用户消息已经被 claim 之后，持续故障时每一轮都会吞掉一条用户消息。
    let live = stepZones
    if (!live) {
      try {
        live = readZones(ctx, session, payload && payload.agent, log)
      } catch (error) {
        // 用户 2026-11-05 裁定：读不出表层**不再停对话**。旧做法抛红，但这个抛错发生在
        // 用户消息已经被 claim 之后，宿主 turn 的 catch 不入队 —— 持续故障时每一轮都会
        // 吞掉一条用户消息，而回执还让用户"把报错发给我"，一发又吞一条。
        // 现在：记日志、本轮不做任何压缩判断、留一条可见说明；工具调用仍照常报硬错
        // （工具错误是回给模型的，不会丢消息）。
        const detail = String((error && error.message) || error)
        if (typeof log === 'function') log('surface-read-failed', { agent: id, error: detail })
        st.ambiguous = true
        st.compressible = { l0: false, l1: false, l2: false, l3: false }
        st.envBlocked = { l0: false, l1: false, l2: false, l3: false }
        if (!st.readFailedNoticed) {
          st.readFailedNoticed = true
          try {
            appendNotice(ctx, id,
              '〔Ebbing Context 提示 · 插件注入，不是用户说的话〕\n' + OWN_SENTINEL + '\n' +
              '这一轮读不出会话表层（' + detail + '），分层压缩与提醒这次先跳过，对话本身不受影响。' +
              '如果之后每一轮都这样，压缩会一直不可用——把这段原话发出来，我按这条查。', log)
          } catch (noticeError) {
            if (typeof log === 'function') log('surface-read-notice-failed', { agent: id, error: String((noticeError && noticeError.message) || noticeError) })
          }
        }
        live = null
      }
    }
    // 第二步：判据本身。这里是纯计算（worthCompressing / zoneRangeCost / envBlockedOf），
    // 它抛错意味着我们的代码有 bug，不是会话坏了——记日志、本轮不叫醒，绝不因此停掉整段对话
    // （回归修复）。
    if (live) {
      try {
        st.ambiguous = live.ambiguous === true
        const keepTurns = keepTurnsNow
        // 叫醒判据比"结构上可压"更严格：成本估不出来时（拿不到原文正文）就不叫醒，
        // 因为叫醒之后大概率只能换来一次失败（成本口径）。
        const gate = { usage, window: usage.budget }
        st.compressible = {
          l0: worthCompressing(live, 'l0', keepTurns, config, gate),
          l1: worthCompressing(live, 'l1', keepTurns, config, gate),
          l2: worthCompressing(live, 'l2', keepTurns, config, gate),
          l3: worthCompressing(live, 'l3', keepTurns, config, gate),
        }
        // l0 压不动有两种原因：内容（只剩 keepTurns 保住的轮）与环境（轮次大纲损坏、
        // 拿不到轮号、缺轮把上界夹住）。只有"内容原因"才该拖住深层的提醒——环境坏掉时
        // l1/l2 照样能用，拿它把整个金字塔拖黑，等于地图写着"l1/l2 照常"而提醒永远不发（设计约束）。
        // 缺轮也归环境：那是"定不了边界"，不是"没内容可压"。
        st.envBlocked = envBlockedOf(live)
      } catch (error) {
        if (typeof log === 'function') log('worth-compressing-failed', { agent: id, error: String((error && error.message) || error) })
        st.ambiguous = true
        st.compressible = { l0: false, l1: false, l2: false, l3: false }
        st.envBlocked = { l0: false, l1: false, l2: false, l3: false }
      }
    }
  }
  if (st.ambiguous) {
    forgetPending(bySignal, byAgent, id, payload.signal)
    return
  }
  const zoneOver = st.zonesOver || {}
  const compressible = st.compressible || null
  const envBlocked = st.envBlocked || null
  const anyCompressible = compressible ? Object.values(compressible).some(Boolean) : true

  // 到线不再区分“压不压得动”：越线就当步内联提醒（用户 2026-11-14 裁定）。
  // 真压不动时由 compress 自己拒绝；不再有“停止扩大”的紧急提示分支。
  const reasons = []
  if (lineDue) reasons.push('line')
  // 纯增长触发：一个可压的层都没有时闭嘴（用户要求 第 2 条）。
  // 但闭嘴不等于把这次增长丢掉：把门槛砍到原额的一半、基线前移到当前，
  // 再长半个额度就重新判一次（用户要求 第 2 条）。一直砍不下去说明内容还在长，
  // 而每次只多等半个门槛，不会因为"一直压不动"就把这条触发彻底饿死。
  if (onGrowth) {
    if (anyCompressible) {
      // 增长指示灯：到量且真压得动才亮。收尾那一步发不发，就看这一格。
      st.growthLamp = true
    } else {
      // 到量了却一层都压不动：闭嘴，但把门槛降到原额的一半、基线前移到当前，
      // 再长半个额度就重新判一次；还不压得动就再降一次（用户要求：
      // "要是不可压就一直延续下去，跨轮也依旧继续这么下去"）。
      // 半额是固定的 50%，不受 growthResetPct 影响——那条只负责"模型主动不压"。
      st.growthLamp = false
      st.growthQuota = Math.max(1, Math.round(config.notice.growthTokens * 0.5))
      st.tokens = usage.used
      persistGrowth(ctx, id, st, log)
      log('growth-silent', { agent: id, turn, grew })
    }
  }
  if (onGrowth && st.growthLamp) reasons.push('growth')
  // 区超限：要报的那一层，比它浅的层必须全都压得动（用户要求 第 1 条）。
  // 深一层满、浅层没满时照报浅层那条；地图上写着深层不可压，模型不会硬去压它。
  for (const key of ['l1', 'l2', 'l3']) {
    const worthTelling = zoneNoticeAllowed(key, zoneOver, compressible, envBlocked)
    if (worthTelling && !st.zones[key]) reasons.push('zone-' + key)
    // 掉回线下就复位：否则某个区一旦报过一次，这个会话里就再也不报了
    // （只压某一层的工作流里，模型压小后再次越线会彻底静默）。
    else if (!zoneOver[key]) st.zones[key] = false
  }

  // 一条理由都没有：占用已经掉回线下、也没再长。撤掉待发的那条，并把"连续第几次提醒"归零，
  // 否则下一次到线时那句"上次提醒之后占用没有降下来"会是假话（它降过，只是又涨回来了）。
  if (!reasons.length) {
    st.count = 0
    forgetPending(bySignal, byAgent, id, payload.signal)
    return
  }

  const record = {
    agentId: id,
    agent: payload.agent,
    turn,
    reasons,
    grew,
    usage,
    zoneOver,
    lineRepeat,
    lineRemindedRatio: Number.isFinite(keepNow.ratio) ? keepNow.ratio : null,
    count: st.count + 1,
    audience: subagent ? 'subagent' : 'root',
    stepZones,
  }
  // 到线：不管 audience、不管压不压得动，当步轮内直接提醒，不登记 pending。
  if (reasons.includes('line')) {
    if (deliverInlineNotice(ctx, config, state, record, log)) {
      // 内联已经把这一批理由说掉了；同轮早先登记的 growth/zone pending 必须撤掉，
      // 否则末步越线时收尾会拿旧读数再 followup 一条。
      forgetPending(bySignal, byAgent, id, payload.signal)
      log('line-inline', { agent: id, turn, used: usage.used, budget: usage.budget, audience: record.audience })
    } else {
      forgetPending(bySignal, byAgent, id, payload.signal)
    }
    return
  }
  // 子代理的非到线理由只在每轮第 1 步内联；step>1 不投递（到线除外）。
  if (subagent) {
    if (payload.step !== 1 || st.inlineTurn === turn) {
      forgetPending(bySignal, byAgent, id, payload.signal)
      return
    }
    if (deliverInlineNotice(ctx, config, state, record, log)) {
      st.inlineTurn = turn
      log('notice-inline-subagent', { agent: id, turn, reasons })
    } else {
      forgetPending(bySignal, byAgent, id, payload.signal)
    }
    return
  }
  // 根会话的增长/区超限：仍按原设计登记到轮末 followup。
  if (payload.signal) bySignal.set(payload.signal, record)
  byAgent.set(id, { signal: payload.signal, record })
}

// 区超限要不要报：比它浅的层必须全都压得动（用户要求 第 1 条）。
// 道理：压深层要把上面还能压的层同批给出去；浅层压不动时，这条提醒只能换来一次拒绝。
//
// 但"压不动"要分两种（设计约束）：
//   · 内容原因——只剩 keepTurns 保住的轮、或只剩每层最后一块：这是真的没得压，该拦。
//   · 环境原因——轮次大纲损坏、拿不到轮号：l0 判不出可压区间，但 l1/l2 根本不需要轮号，
//     这时还拦就是把地图上"l1/l2 照常能压"变成空话。所以环境原因不算拖累。
// 空层不用单独判断：块只能由下一层压出来，每层最后一块又永不压，
// 所以"上层有块而下层为空"不可能出现，深层的提醒自然也不会响。
const SHALLOWER = { l1: ['l0'], l2: ['l0', 'l1'], l3: ['l0', 'l1', 'l2'] }

// l0 压不动是"环境原因"还是"内容原因"：环境原因不该把深层的提醒一起拖黑（设计约束）。
// 三种环境原因：大纲损坏、拿不到轮号、缺轮把上界夹住（缺轮是"定不了边界"，不是"没内容"）。
export function envBlockedOf(zones) {
  const missing = Array.isArray(zones && zones.turnNotes) && zones.turnNotes.some((n) => n && n.reason === 'missing')
  const broken = !!(zones && zones.outlineFault)
  const noStarts = !!zones && zones.turnStarts === null
  return { l0: broken || noStarts || missing }
}

export function zoneNoticeAllowed(key, zoneOver, compressible, envBlocked) {
  if (!zoneOver || !zoneOver[key]) return false
  // 拿不到哪一层压得动（读表层失败）：不拦，宁可多报一次也别静默。
  if (!compressible) return true
  if (!compressible[key]) return false
  return SHALLOWER[key].every((k) => compressible[k] || (envBlocked && envBlocked[k]))
}

function newState() {
  return {
    turn: null, count: 0, tokens: null, zones: {}, zonesTurn: null, zonesOver: null,
    autoTurn: null, ambiguous: false, compressible: null, envBlocked: null, lineOn: false,
    // 用户在这一轮的某一步插过话：只用于把"执行场景"从叫醒/到线降成 plain，
    // 不能拿它替代 autoTurn——autoTurn 还是"同一轮不再叫醒"的闸门（回归修复）。
    spokeTurn: null,
    // 「哪一层压得动」是按轮缓存的（回归修复）：只有真要发提醒的那一轮才去估 l0 成本。
    compressTurn: null,
    compressKeep: null,
    compressGate: null,
    // 增长这条触发自己的两格状态（用户要求 第 2 条）：
    // growthQuota = 当前门槛（null 表示用配置里的原额；压不动时砍到一半）
    // growthLamp  = 增长指示灯（亮着表示"已经在等模型动手"，收尾那步才发得出去）
    growthQuota: null,
    growthLamp: false,
    // 增长提醒发出去的那一轮：下一轮收尾时如果还没压，就按 growthResetPct 重设门槛。
    growthPending: null,
    // 子代理轮首内联提醒（防同轮重复）/ 到线内联轮（回执分支用）/ 到线豁免（每 turn 一次）。
    inlineTurn: null,
    lineInlineTurn: null,
    // 最近一次到线内联提醒写就前的宿主读数与那个提醒节点的 seq：
    // 后续如果表层被压缩到低于旧读数，用它来补一张“旧地图过期”的校正。
    lineInlineUsed: null,
    lineInlineNodeSeq: null,
    // 上一次到线提醒时的宿主比例（用来判断下一次重复提醒的档位；不读回时按当前比例收养）。
    lineRemindedRatio: null,
    overrideTurn: null,
    // 最后一条〔轮次标记〕指向的轮号：收尾时写 N+1，轮首兜底写 N。
    // 有了它才能判断"这一轮开头到底有没有标记"，以及不重复写。
    markedTurn: null,
  }
}

// 提醒的场景（生成位）：followup 只可能是根会话的轮末叫醒；内联提醒按 audience 与是否到线分。
// 叫醒轮里跨到线补发的那条到线提醒也判成 root-wake——那一轮本身就是压缩专用轮。
// 但用户已经在同一轮里插过话时，这一轮已经被用户接管：内联提醒按 plain 给（压完继续），
// 不能再印「压缩专用轮、压完收手」。
function sceneFor(record, st, inline) {
  const subagent = record.audience === 'subagent'
  const line = record.reasons.includes('line')
  if (subagent) return line ? 'sub-line' : 'sub-start'
  if (!inline) return 'root-wake'
  if (typeof record.turn === 'number' && st.spokeTurn === record.turn) return 'plain'
  return (typeof record.turn === 'number' && st.autoTurn === record.turn) ? 'root-wake' : 'root-line'
}

// 场景判定的纯函数（导出给测试钉住）：叫醒 > 到线 > plain；子代理只分轮首/到线。
// spokeTurn === turn 表示"这一轮里用户插过话"：执行场景一律按 plain（继续任务），
// 但不动 autoTurn，所以同一轮的叫醒闸门仍然有效。
export function sceneOfFlags({ subagent = false, turn = null, autoTurn = null, lineInlineTurn = null, spokeTurn = null } = {}) {
  const hasTurn = typeof turn === 'number'
  if (subagent) return hasTurn && lineInlineTurn === turn ? 'sub-line' : 'sub-start'
  if (hasTurn && spokeTurn === turn) return 'plain'
  if (hasTurn && autoTurn === turn) return 'root-wake'
  if (hasTurn && lineInlineTurn === turn) return 'root-line'
  return 'plain'
}

// 只有轮末叫醒的压缩专用轮才收手；到线/子代理/plain 都要继续任务。
export function sceneContinues(scene) {
  return scene !== 'root-wake'
}

// 压缩执行时的场景（执行位）：叫醒 > 到线 > plain；用户本轮插过话则一律 plain。
// autoTurn 由 noteUserSpoke 在我们的提醒被认领时写入，之后不再被用户消息清掉；
// 用户插话只写 spokeTurn，所以回执会说"继续"，而同一轮的叫醒闸门仍然有效。
function sceneOf(ctx, agent, reminded, turn) {
  const st = ensureState(ctx, reminded, agent.id)
  return sceneOfFlags({
    subagent: isSubagent(ctx, agent),
    turn,
    autoTurn: st.autoTurn,
    lineInlineTurn: st.lineInlineTurn,
    spokeTurn: st.spokeTurn,
  })
}

// ── 增长状态的落盘（重启不清零）────────────────────────────────────────────
// 为什么存这几样：增长线看"基线用量、当前门槛、到线指示灯"；场景还要看本轮
// `autoTurn`（提醒被认领的轮）与 `spokeTurn`（用户插过话的轮），否则叫醒轮中途重启会退化成 plain。
// `growthPending` 仍只在内存：只对收尾结算有意义；三个场景轮号都已随状态文件落盘。
// 键是 session.id：agent.id 在重启后可能变，session.id 稳定，且随会话文件走。
// 两处候选都读不到有效记录时就当"没有存过"——状态丢了只是退回按当前用量起步，绝不能影响主流程。
// 取状态：没有就建。**建的任何一条路都要先把盘上的基线灌回来**——
// 重启后第一次 pre-step 可能因为拿不到用量读数而提前返回，状态会被轮次标记、提醒投递
// 这些旁路建出来；如果它们建出的空状态不 hydrate，下一次 pre-step 看到 st 已存在就跳过
// 回灌，再把基线设成当前用量落盘，盘上的旧基线就被冲掉了（回归修复）。
function ensureState(ctx, state, id) {
  const st = state.get(id)
  if (st) {
    // 状态在、但基线还没定下来：说明它是在"看不到用量"的那一步由旁路建出来的，补回灌。
    if (st.tokens === null) hydrateGrowth(ctx, id, st)
    return st
  }
  const fresh = newState()
  hydrateGrowth(ctx, id, fresh)
  state.set(id, fresh)
  return fresh
}

export function hydrateGrowth(ctx, id, st) {
  try {
    const session = ctx && ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(id) : null
    const sid = session && typeof session.id === 'string' ? session.id : ''
    if (!sid) return false
    const saved = readGrowth(sid)
    if (!saved) return false
    st.tokens = saved.tokens
    st.growthQuota = saved.growthQuota
    st.lineOn = saved.lineOn
    // 场景状态只在内存里还是空的时候回灌：如果本轮已经由 pre-step 认领过提醒，
    // 内存值更新，不能被盘上的旧值盖回去。
    if (st.autoTurn === null && typeof saved.autoTurn === 'number') st.autoTurn = saved.autoTurn
    if (st.spokeTurn === null && typeof saved.spokeTurn === 'number') st.spokeTurn = saved.spokeTurn
    if (st.lineInlineTurn === null && typeof saved.lineInlineTurn === 'number') st.lineInlineTurn = saved.lineInlineTurn
    if (st.lineInlineUsed === null && typeof saved.lineInlineUsed === 'number') st.lineInlineUsed = saved.lineInlineUsed
    if (st.lineInlineNodeSeq === null && typeof saved.lineInlineNodeSeq === 'number') st.lineInlineNodeSeq = saved.lineInlineNodeSeq
    if (st.lineRemindedRatio === null && typeof saved.lineRemindedRatio === 'number') st.lineRemindedRatio = saved.lineRemindedRatio
    return true
  } catch {
    return false
  }
}

export function persistGrowth(ctx, id, st, log) {
  try {
    if (!st || typeof st.tokens !== 'number' || !Number.isFinite(st.tokens)) return false
    const session = ctx && ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(id) : null
    const sid = session && typeof session.id === 'string' ? session.id : ''
    if (!sid) return false
    const ok = writeGrowth(sid, {
      tokens: st.tokens,
      growthQuota: typeof st.growthQuota === 'number' ? st.growthQuota : null,
      lineOn: st.lineOn === true,
      autoTurn: typeof st.autoTurn === 'number' ? st.autoTurn : null,
      spokeTurn: typeof st.spokeTurn === 'number' ? st.spokeTurn : null,
      lineInlineTurn: typeof st.lineInlineTurn === 'number' ? st.lineInlineTurn : null,
      lineInlineUsed: typeof st.lineInlineUsed === 'number' ? st.lineInlineUsed : null,
      lineInlineNodeSeq: typeof st.lineInlineNodeSeq === 'number' ? st.lineInlineNodeSeq : null,
      lineRemindedRatio: typeof st.lineRemindedRatio === 'number' && Number.isFinite(st.lineRemindedRatio) ? st.lineRemindedRatio : null,
    })
    // 落盘失败不能全静默：用户重启后发现"累计又清零了"，日志里至少得能查到原因。
    // 成功但退到了临时目录也要记：主目录里那份是旧的，只记在这里才看得出真实位置。
    // 同一状态连续失败/连续退级只记一次，恢复后清标记——坏盘时不能每步刷一条（回归修复）。
    if (!ok) {
      if (typeof log === 'function' && st.stateLog !== 'fail') {
        st.stateLog = 'fail'
        log('growth-state-write-failed', { agent: id, reason: lastStateFailure() })
      }
    } else if (typeof log === 'function') {
      const fallback = lastStateFallback()
      if (fallback.fellBack) {
        if (st.stateLog !== 'tmp') {
          st.stateLog = 'tmp'
          log('growth-state-written-to-tmp', { agent: id, reason: fallback.reason })
        }
      } else if (st.stateLog) {
        st.stateLog = ''
      }
    }
    return ok
  } catch {
    return false
  }
}

function forgetPending(bySignal, byAgent, id, signal) {
  const record = signal ? bySignal.get(signal) : undefined
  if (record && record.agentId === id) bySignal.delete(signal)
  const entry = byAgent.get(id)
  if (entry && (!signal || entry.signal === signal)) byAgent.delete(id)
}

// 增长提醒发出去之后，模型还有一整轮时间决定压不压。到那轮收尾时仍然没压，
// 就按 notice.growthResetPct 重设下一个门槛（设计约束）：
//   · 基线前移到当前用量（已经长出来的那截算"给过了"）；
//   · 门槛 = 原额 × N%（默认 40%：原额 65000 的话，再长 26000 才重新触发）。
// 不做这一步的话，基线停在提醒那一刻，模型只要一直不压，增长这条每轮都成立，
// 变成"每轮叫醒一次"的连环烧钱。
function settleGrowth(ctx, config, state, payload, log) {
  const id = payload.agent && payload.agent.id
  if (!id) return
  const st = state.get(id)
  if (!st || st.growthPending === null) return
  // 提醒还挂在 inbox 的 next-turn 里没人认领（用户恰在收尾时插话、或上一轮异常收场）：
  // 这一轮不是"给它的一轮"，先别结算——否则门槛重设、基线前移，等于白送一次叫醒，
  // 而那句提醒真正被读到时要再等一轮才有效（设计约束）。
  // 拿不到 agent（无 id）时上面直接 return：这一轮不结算，下一轮 turn 超过 growthPending
  // 时会补结算，不会永久卡住（压缩成功路径也会清）。
  if (payload.agent && pendingNoticeOf(payload.agent)) return
  const turn = typeof payload.turn === 'number' ? payload.turn : null
  // 还在被叫醒的那一轮里：给它这一步的时间，收尾时才结算。
  if (turn === null || turn <= st.growthPending) return
  const session = ctx.sessions.get(id)
  const usage = session ? readUsage(ctx, session, config) : null
  const raw = config.notice && config.notice.growthResetPct
  const pct = typeof raw === 'number' && Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 40
  if (usage) st.tokens = usage.used
  st.growthPending = null
  st.growthLamp = false
  // 100% 等于原额，直接回到 null（用配置原额，配置改了也跟着变）。
  st.growthQuota = pct >= 100 ? null : Math.max(1, Math.round(config.notice.growthTokens * (pct / 100)))
  persistGrowth(ctx, id, st, log)
  log('growth-reset', { agent: id, turn, pct, quota: st.growthQuota })
}

// ── 轮次标记 ──────────────────────────────────────────────────────────────
// 目的只有一个：让模型在写 `to` 的时候能把"轮号"和"表层里那一段内容"对上号。
// 没有标记时，模型只从地图看到「原文区最老的是 T16」，但表层里那段内容没有任何
// T 号，它只能猜；一猜错就是压掉了还在用的轮次。
//
// 写法与位置：
//   · 轮末（turn-stopping）写「〔轮次标记〕下一轮 T57」——这句话后面紧跟的就是 T57 的内容。
//   · 轮首（step 1）只在"这一轮还没有标记"时兜底补「〔轮次标记〕本轮 T57（这一轮的内容就在这条标记之后）」。
//     注意 pre-step 是在宿主把用户消息写进表层**之前**跑的，所以这条标记天然落在本轮第一条
//     用户消息之上——文案必须按这个事实写（回归修复）。
//   · 它是普通 user/message 节点，随所在轮次一起被压进块里——所以交界处那条信息不能靠它，
//     由压缩产物自己在块尾声明（见 lib/compress.js 的 l0 尾行）。
//   · 去重不能只看内存里的 markedTurn：会话重载后状态是新的，而上一轮收尾写的那条
//     「下一轮 T57」还在表层上。两者都看，重载后就不会再补一条重复的（回归修复）。
function lastMarkerTurn(ctx, agentId) {
  try {
    const session = ctx.sessions.get(agentId)
    const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null
    const log = readSessionEvents(session)
    if (!nodes || !nodes.length || !Array.isArray(log)) return null
    if (typeof session.deriveEventMessage !== 'function') return null
    const from = Math.max(0, nodes.length - 40)
    for (let i = nodes.length - 1; i >= from; i -= 1) {
      const event = log[nodes[i]]
      if (!event) continue
      let msg = null
      try {
        msg = session.deriveEventMessage(event)
      } catch {
        msg = null
      }
      if (!msg || msg.role !== 'user') continue
      if (!msg.source || msg.source.kind !== MARKER_KIND) continue
      const text = (msg.content || [])
        .map((part) => (part && part.type === 'text' ? part.text : ''))
        .join(' ')
      const m = /T(\d+)/.exec(text)
      return m ? Number(m[1]) : null
    }
    return null
  } catch {
    return null
  }
}

function markNextTurn(ctx, state, payload, log) {
  const id = payload.agent && payload.agent.id
  const turn = typeof payload.turn === 'number' ? payload.turn : null
  if (!id || turn === null) return
  const st = ensureState(ctx, state, id)
  if (st.markedTurn === turn + 1) return
  if (lastMarkerTurn(ctx, id) === turn + 1) {
    st.markedTurn = turn + 1
    return
  }
  const ok = appendOwn(ctx, id, `〔轮次标记〕下一轮 T${turn + 1}`, MARKER_KIND, log)
  if (!ok) return
  st.markedTurn = turn + 1
  log('turn-marker', { agent: id, turn: turn + 1, where: 'turn-end' })
}

function ensureTurnMarker(ctx, state, payload, log) {
  if (payload.step !== 1) return
  const id = payload.agent && payload.agent.id
  const turn = typeof payload.turn === 'number' ? payload.turn : null
  if (!id || turn === null) return
  const st = ensureState(ctx, state, id)
  if (st.markedTurn === turn) return
  if (lastMarkerTurn(ctx, id) === turn) {
    st.markedTurn = turn
    return
  }
  const ok = appendOwn(ctx, id, `〔轮次标记〕本轮 T${turn}（这一轮的内容就在这条标记之后）`, MARKER_KIND, log)
  if (!ok) return
  st.markedTurn = turn
  log('turn-marker', { agent: id, turn, where: 'step-1' })
}

// turn-stopping 没来（这一轮以异常/取消收场）：那条记录的信号已经作废，
// 再发出去就是拿"那一刻"的旧读数说话。直接丢，让下一步重新判一次。
function dropStaleNotice(byAgent, payload, log) {
  const id = payload.agent && payload.agent.id
  if (!id) return
  const entry = byAgent.get(id)
  if (!entry) return
  if (entry.signal && payload.signal && entry.signal === payload.signal) return
  byAgent.delete(id)
  log('notice-dropped', { agent: id, reason: 'turn-stopping-missing' })
}

// 取消息正文：只关心 text 部件，别的（图片、工具块）对身份判断没意义。
function messageTextOf(message) {
  try {
    const parts = message && message.content
    if (typeof parts === 'string') return parts
    if (!Array.isArray(parts)) return ''
    return parts
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('')
  } catch {
    return ''
  }
}

// 是我们写的提醒吗？kind 只说明"这类消息"，首行身份标记才说明"这一条是我们写的"。
// 提醒用带"自动提醒"的 REMINDER_HEADER；折叠注/超窗提示用通用哨兵；轮次标记只按 source.kind。
// 宿主自己的 cordis-host-runner 消息不带这两种标记，所以不会被我们当成旧提醒覆盖掉。
function isOwnNotice(message) {
  if (!message || !message.source || !OUR_KINDS.has(message.source.kind)) return false
  if (message.source.kind === MARKER_KIND) return true
  const text = messageTextOf(message)
  return text.includes(OWN_SENTINEL) || text.includes(REMINDER_HEADER)
}

// 认领到的消息里只要有一条不是我们发的，就说明用户（或别的流程）开口了。
// 以前这里直接清 autoTurn，想表达"刚叫醒过一轮的闸解开了"；但 autoTurn 同时是
// 「同一轮不再叫醒」的闸门（remindIfNeeded 的早退、deliverNotice 的只叫醒一轮），
// 清掉它会让用户插话后同一轮再冒出第二条增长提醒、轮末再叫醒一次（回归修复）。
// 现在只记 spokeTurn：场景判定（sceneOf/sceneFor）把它当 plain，闸门不动。
function noteUserSpoke(state, payload) {
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) return false
  const id = payload.agent && payload.agent.id
  if (!id) return false
  const st = state.get(id)
  if (!st) return false
  const turn = typeof payload.turn === 'number' ? payload.turn : null
  let changed = false
  // 我们自己投递的那条提醒被认领了：这一轮就是"被叫醒的那一轮"。
  // 用哨兵认领而不是靠 turn+1 算术：提醒可能排在用户消息后面（用户要求 的 Q2），
  // 算术会指错轮，哨兵不会。
  const woke = payload.messages.some((m) => isOwnNotice(m) && m.source.kind === NOTICE_KIND)
  if (woke && turn !== null && st.autoTurn !== turn) {
    st.autoTurn = turn
    changed = true
  }
  // 只有'kind 不是我们这类'的消息才算用户开口（回归修复）：宿主自己的 cordis-host-runner
  // 通知与我们同 kind 但不带身份标记，那种既不算我们、也不算用户说话，闸门不能因此解开。
  // 任意步都要看：宿主每个 step 都 claim 一次 next-step，用户可以在叫醒轮中途插话。
  // 但普通用户轮第 1 步认领到的就是用户自己的提问，不是"插话"：只有这一轮本来就是
  // 叫醒轮（autoTurn === turn）时才记 spokeTurn，否则到线轮的地图会被误降成 plain（回归修复）。
  const wakeTurn = turn !== null && st.autoTurn === turn
  const foreign = payload.messages.some((m) => {
    if (!m) return false
    // 没有 source 的老消息按用户处理；有 source 的只认 USER_KINDS。
    // 插件自己的提醒/标记/折叠注不在这三种里，因此不会被误认。
    if (!m.source) return true
    return USER_KINDS.has(m.source.kind)
  })
  if (wakeTurn && foreign && st.spokeTurn !== turn) {
    st.spokeTurn = turn
    changed = true
  }
  return changed
}

// 到线内联提醒里的地图在写下后发生了变化（宿主溢出压缩/模型压缩都会替换表层）：
// 若那张旧提醒还在表层，就追加一条短校正并复位到线灯，让它不再拿旧地图叫醒；旧提醒节点
// 自己已被压走就不必多写一条。只读当前表层，不影响本轮正常收尾。
function correctStaleLineNotice(ctx, config, state, payload, log, usageNow = null) {
  try {
    if (!(config && config.notice && config.notice.enabled)) return false
    const id = payload && payload.agent && payload.agent.id
    if (!id) return false
    const st = state.get(id)
    if (!st || typeof st.lineInlineUsed !== 'number') return false
    const session = ctx.sessions.get(id)
    if (!session) return false
    const nodes = session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null
    if (typeof st.lineInlineNodeSeq === 'number' && Array.isArray(nodes) && !nodes.includes(st.lineInlineNodeSeq)) {
      st.lineInlineUsed = null
      st.lineInlineNodeSeq = null
      persistGrowth(ctx, id, st, log)
      log('line-notice-stale-gone', { agent: id })
      return false
    }
    const usage = usageNow || readUsage(ctx, session, config)
    if (!usage || typeof usage.used !== 'number') return false
    if (usage.used >= st.lineInlineUsed - Math.max(1, Math.round(st.lineInlineUsed * 0.05))) return false
    const from = st.lineInlineUsed
    const text =
      '〔Ebbing Context 提醒校正 · 插件注入，不是用户说的话〕\n' + OWN_SENTINEL + '\n' +
      '之前的到线提醒（包括更早的重复提醒）里的占用和地图对应的是压缩前的旧表层，已经过期：宿主或插件刚刚替换过其中内容。' +
      '那张旧地图里的轮号、块序号和“可写位置”都不要再用；需要压时先重新调用 context_map 看当前地图，再按新地图填表。'
    if (!appendOwn(ctx, id, text, CORRECTION_KIND, log)) return false
    st.lineInlineUsed = null
    st.lineInlineNodeSeq = null
    st.lineRemindedRatio = null
    st.lineOn = false
    persistGrowth(ctx, id, st, log)
    log('line-notice-stale-corrected', { agent: id, from, to: usage.used })
    return true
  } catch (error) {
    if (typeof log === 'function') log('line-notice-stale-check-failed', { error: errText(error) })
    return false
  }
}

// 本轮收尾：按信号把这一步之前攒下的那条记录认回来，发出去。
function flushNotice(ctx, config, state, bySignal, byAgent, payload, log) {
  const signal = payload && payload.signal
  const record = signal ? bySignal.get(signal) : undefined
  if (!record) return
  bySignal.delete(signal)
  byAgent.delete(record.agentId)
  // 从登记到收尾之间宿主可能做了溢出压缩，或模型自己成功压过：旧快照的区/占用已经作废。
  // 只要原表层节点有缺失，或新读数比登记时低，这条 pending 就不能再拿旧地图去叫醒。
  const freshSession = ctx.sessions.get(record.agentId)
  const freshUsage = freshSession ? readUsage(ctx, freshSession, config) : null
  let stale = false
  if (freshUsage && record.usage && typeof record.usage.used === 'number') {
    const previous = record.usage.used
    if (freshUsage.used < previous - Math.max(1, Math.round(previous * 0.05))) stale = true
  }
  const beforeNodes = record.stepZones && Array.isArray(record.stepZones.nodes) ? record.stepZones.nodes : null
  const liveNodes = freshSession && freshSession.surface && Array.isArray(freshSession.surface.nodes) ? freshSession.surface.nodes : null
  if (!stale && beforeNodes && beforeNodes.length && liveNodes) {
    const liveSet = new Set(liveNodes)
    if (beforeNodes.some((seq) => !liveSet.has(seq))) stale = true
  }
  if (stale) {
    log('notice-dropped', { agent: record.agentId, reason: 'stale-snapshot' })
    return
  }
  deliverNotice(ctx, config, state, record, log)
}

// inbox 里还挂着的那条我们的提醒（next-turn 车道）。宿主每轮只认领一条 next-turn
// （`dsh-agent-loop/index.js:103` 的 `claim` 里是 `mutate("next-turn", 0, 1, …)`），
// 所以同时挂两条会多耗一轮；投递前先看有没有旧的，就地替换。
function pendingNoticeOf(agent) {
  try {
    const list = agent && agent.inbox && agent.inbox.nextTurn
    if (!Array.isArray(list)) return null
    for (const message of list) {
      if (isOwnNotice(message)) return message
    }
  } catch {}
  return null
}

function commitNotice(ctx, st, record, turn, log, inline) {
  st.turn = turn
  st.count = record.count
  st.tokens = record.usage.used
  for (const key of ['l1', 'l2', 'l3']) {
    if (record.reasons.includes('zone-' + key)) st.zones[key] = true
  }
  if (record.reasons.includes('line')) {
    st.lineOn = true
    if (typeof record.lineRemindedRatio === 'number' && Number.isFinite(record.lineRemindedRatio)) {
      st.lineRemindedRatio = record.lineRemindedRatio
    }
    if (inline) {
      st.lineInlineTurn = turn
      st.lineInlineUsed = record.usage && typeof record.usage.used === 'number' ? record.usage.used : null
      st.lineInlineNodeSeq = typeof record.inlineNoticeSeq === 'number' ? record.inlineNoticeSeq : null
    }
  }
  if (record.reasons.includes('growth')) {
    // 内联提醒在本轮收尾就该结算（模型只有本轮剩余时间）；轮后 followup 仍等下一轮。
    st.growthPending = inline ? (typeof turn === 'number' ? turn - 1 : turn) : turn
  }
  persistGrowth(ctx, record.agentId, st, log)
}

// 轮内直接 append（不走 inbox、不 followup）。空表层时 appendOwn 会拒绝，返回 false。
function deliverInlineNotice(ctx, config, state, record, log) {
  const st = ensureState(ctx, state, record.agentId)
  // 场景在投递位定：到线提醒可能是叫醒轮里补发的那条（st.autoTurn 已指向本轮）。
  record.scene = sceneFor(record, st, true)
  const text = noticeText(ctx, config, record, record.count, log)
  if (!appendOwn(ctx, record.agentId, text, NOTICE_KIND, log)) return false
  try {
    const session = ctx.sessions.get(record.agentId)
    const nodes = session && session.surface && session.surface.nodes
    if (Array.isArray(nodes) && nodes.length) record.inlineNoticeSeq = nodes[nodes.length - 1]
  } catch {}
  commitNotice(ctx, st, record, record.turn, log, true)
  return true
}

function deliverNotice(ctx, config, state, record, log) {
  const id = record.agentId
  const session = ctx.sessions.get(id)
  if (!session) return
  const st = ensureState(ctx, state, id)

  const turn = typeof record.turn === 'number' ? record.turn : st.turn
  const agent = record.agent
  // followup 可用才按"压缩专用轮"渲染；拿不到 followup 就只能尾部追加，
  // 那条追加会落在上一轮尾部、并不存在一个"这一轮"，所以按 plain 渲染（压完继续），
  // 不再写「压缩专用轮 / 压完就结束本轮」——否则提醒与回执互相打架。
  const canWake = !!(agent && typeof agent.followup === 'function')
  record.scene = canWake ? sceneFor(record, st, false) : 'plain'
  let text = noticeText(ctx, config, record, record.count, log)
  let message = userMessage({ content: [{ type: 'text', text }], source: { kind: NOTICE_KIND } })

  // 记账放在"真的发出去"之后：先记账会让"投递失败"也算发过，
  // 于是这一轮白算、下一轮 `st.turn !== turn` 又登记又失败，每轮静默重试，
  // 区越线标志还会被白白置位（正是下面注释里说要避免的那种假话）。
  const commit = () => commitNotice(ctx, st, record, turn, log, false)

  // 叫醒模型立刻压（设计约束）：followup 只是把消息排进 inbox 的 next-turn，
  // 宿主在本轮 turn/end 之后看到 inbox 有货就开新的一轮 —— 于是模型被叫醒后先压缩、
  // 用户的下一句话排在它后面，不用干等用户开口。
  // 只叫醒一轮：`autoTurn` 只在提醒被**真正认领**时（noteUserSpoke）写；投递时不再预测下一轮。
  // 预测会在取消/清空/排队时留下 stale 轮号，把普通用户轮误判成叫醒轮。
  let wakeFailed = false
  if (agent && typeof agent.followup === 'function' && st.autoTurn !== turn) {
    // 上一条提醒还躺在 inbox 的 next-turn 里没人认领（例如上一轮以异常收场）：
    // 直接再塞一条会排成两行，而宿主每轮只认领**一条** next-turn，于是要多花一轮才轮到后面那条。
    // 这里就地替换：内容换成这次的新读数，队列里始终只有一条我们的提醒。
    const pending = pendingNoticeOf(agent)
    if (pending) {
      try {
        if (typeof agent.inbox?.replace === 'function' && agent.inbox.replace(pending.id, message)) {
          commit()
          log('notice-replaced-pending', { agent: id })
          return
        }
      } catch (error) {
        log('notice-replace-failed', { agent: id, error: String((error && error.message) || error) })
      }
    }
    try {
      agent.followup(message)
      commit()
      return
    } catch (error) {
      wakeFailed = true
      log('notice-wake-failed', { agent: id, error: String((error && error.message) || error) })
    }
  }
  try {
    // followup 不可用/失败时的退化路径：直接追加到表层。同样不许在空表层上写（见 appendOwn）。
    // 追加不是新开一轮，不能按"压缩专用轮"渲染；这里重算成 plain，让提醒与回执都说"继续"。
    // 仅限真正没法叫醒（没有 followup / followup 抛错）；"本轮已是叫醒轮"的闸门分支
    // 仍然按 wake 渲染，保持与 STOP 回执一致（该分支当前不可达，见 SPEC §7.6）。
    if (!canWake || wakeFailed) {
      record.scene = 'plain'
      text = noticeText(ctx, config, record, record.count, log)
      message = userMessage({ content: [{ type: 'text', text }], source: { kind: NOTICE_KIND } })
    }
    if (surfaceIsEmpty(session, log)) {
      log('append-skip-empty-surface', { agent: id, kind: NOTICE_KIND })
      return
    }
    session.append('user/message', message, { surfaceOp: 'append' })
    commit()
  } catch (error) {
    log('notice-append-failed', { agent: id, error: String((error && error.message) || error) })
  }
}

// 到线不再有“压不动紧急提示”分支：越线就发同一条内联提醒，真压不动由 compress 拒绝。

function noticeText(ctx, config, record, count, log) {
  const usage = record.usage
  const zoneOver = record.zoneOver || {}
  const reasons = record.reasons
  const grew = record.grew
  const pct = Math.round(usage.ratio * 1000) / 10
  const line = Math.round(config.triggerPct * 100)
  const subagent = record.audience === 'subagent'
  const lineNotice = reasons.includes('line')
  // 场景在投递位已经算好（deliverNotice / deliverInlineNotice 写进 record.scene）：
  // root-wake = 轮末叫醒的压缩专用轮（含叫醒轮里跨到线补发的那条到线提醒）。
  // 旧调用没带 scene 时按原因兜底：根会话的非到线提醒只可能是轮末叫醒。
  const scene = record.scene || (subagent ? (lineNotice ? 'sub-line' : 'sub-start') : (lineNotice ? 'root-line' : 'root-wake'))
  const wake = scene === 'root-wake'
  const parts = []
  if (lineNotice) {
    if (record.lineRepeat === true) {
      const stepPct = Number.isFinite(config.lineRepeatStepPct) ? config.lineRepeatStepPct : DEFAULTS.lineRepeatStepPct
      parts.push(`上下文已用 ${pct}%，已越过 ${line}% 的提醒线。到线后按固定档位重复提醒：从提醒线起每 ${stepPct} 个百分点一档，占用进入下一档才再提醒；回落到线下后复位。现在可以压，位置在下面这张地图里。`)
    } else {
      parts.push(`上下文已用 ${pct}%，到了 ${line}% 的提醒线。现在可以压，位置在下面这张地图里。`)
    }
    if (wake) {
      // 叫醒轮里跨线：这一轮仍是压缩专用轮，不能出现"继续当前任务/不要结束本轮"。
      // wake 恒非子代理（sceneFor 对子代理只给 sub-line/sub-start），这里不再加子代理句。
    } else {
      parts.push('压完继续当前任务，最后给结论；不要只交压缩回执，也不要因为这次提醒结束本轮。')
      if (subagent) {
        parts.push('父会话只收你收尾时的最终输出。')
      }
      parts.push('本轮不要再压第二次。')
    }
  }
  if (reasons.includes('growth')) {
    parts.push(`距上次提醒又长了约 ${fmt(grew)} token（现在 ${pct}%）。`)
    parts.push(wake
      ? '这次是「又长了」触发的提醒：这一轮是压缩专用轮，压完就结束本轮，不要继续原来的活。'
      : '这次是「又长了」触发的提醒，不是催你：要压的那几轮如果还没做完、或者内容比较重要，就直接说这一轮不压，按原计划继续。')
  }
  if (count >= 2 && record.lineRepeat !== true && (reasons.includes('line') || reasons.includes('growth'))) {
    parts.push('距上次提醒又过了一段：如果占用没降，说明上次压得不够；如果降过又涨回来，是新增内容太快。')
  }
  // 区超限只说"哪区、多少"，不再逐区重复级联规矩：级联只在 compress 的描述里写一份，
  // 提醒里重复一遍等于每轮多付 60 token，而模型就是照着那份描述填表的。
  let anyZone = false
  for (const key of ['l1', 'l2', 'l3']) {
    if (!reasons.includes('zone-' + key)) continue
    anyZone = true
    const z = zoneOver[key]
    parts.push(`${key.toUpperCase()} 区已超设计容量（${fmt(z.used)}/${fmt(z.limit)} token）。`)
  }
  if (anyZone) parts.push('要压超限的那一层，就连比它浅、还能压的层一起给；L1/L2 不足 2 块时压不动，只能靠更浅的层往上顶。')

  // 位置随提醒一起给：省掉模型单独调一次 context_map 的往返。
  // 这里给**完整地图**（块表 + 须知 + 占用），不给紧凑版：
  // 提醒是模型唯一"必须立刻做决定"的入口，而做决定要看块标题与块大小
  // （并哪几块、压完会不会更大）；只给 to 的数字等于让它闭着眼睛合并。
  // 代价是每轮约 450–690 token（永久留在历史里），这是设计上认过的账。
  let mapText = ''
  try {
    mapText = renderMap(ctx, record.agent, config, usage, subagent, record.stepZones, scene).text
    if (mapText) {
      mapText = '\n\n' + mapText
      issueFor(ctx, record.agent, log, record.stepZones)
    }
  } catch (error) {
    mapText = ''
    // 这是全库唯一一个原本不记日志的 catch（回归修复）：读不到地图时提醒照发，
    // 正文里却还写着"照下面给的位置"——必须留下痕迹，才好排查。
    if (typeof log === 'function') log('notice-map-failed', { error: errText(error) })
  }

  // 收尾段按场景只给一套，避免"压完继续"与"压完收手"同时出现（2026-11-16 真机事故的根因）。
  const ending = wake
    ? '压不压由你判断：要压掉的那几轮里如果有还没做完的事（目标还没收尾、todo 没打完、还在验证、等用户拍板），' +
      '或者内容接下来明显还要用到，就留着别动——这一轮允许什么都不压。' +
      '决定要压时：照下面给的位置，一次调用把要压的层一起给全（深浅同批，区间自己权衡；级联与填表顺序见 compress 的说明）。' +
      '没有可压位置就直接告诉用户这一版压完了，并说明宿主自带压缩会把分层拍平、要不要用由用户决定。' +
      '请在一次压缩中完成，不要分多次压缩。不压也回一句为什么（例如"还没做完，先留着"），不要沉默，也不要假称压过了。' +
      // 用户可能在叫醒轮进行中插话（宿主把插话排到下一步认领）。提醒已经进了上下文、
      // 无法撤回，所以这里预先给出优先级：用户新消息 > 收手。压缩照常，回执会按 plain 继续。
      '如果这一轮用户又发来新消息，以用户的新消息为准，先办用户的事。' +
      '插件写的折叠注、轮次标记不算用户新消息，不要按"用户插话"处理。' +
      '压完就结束本轮，只回一两句：压了哪几层、省下多少、现在占用多少；不要复述摘要，也不要重新讲一遍做过的事。'
    : lineNotice
      ? '压不压由你判断：要压掉的那几轮里如果有还没做完的事（目标还没收尾、todo 没打完、还在验证、等用户拍板），' +
        '或者内容接下来明显还要用到，就留着别动。' +
        '决定要压时：照下面给的位置，一次调用把要压的层一起给全（深浅同批，区间自己权衡；级联与填表顺序见 compress 的说明）。' +
        '压完继续当前任务，最后给结论；不要只交回执，也不要重新讲一遍做过的事。' +
        '请在一次压缩中完成，不要分多次压缩。'
      : subagent
        ? '压不压由你判断：要压掉的那几轮里如果有还没做完的事，或者内容接下来还要用，就留着别动。' +
          '决定要压时照下面给的位置一次压完，' +
          '压完继续完成任务，最后一条给结论，不要只交压缩回执。'
        : '压不压由你判断：要压掉的那几轮里如果有还没做完的事（目标还没收尾、todo 没打完、还在验证、等用户拍板），' +
          '或者内容接下来明显还要用到，就留着别动——这一轮允许什么都不压，按原计划继续干活即可。' +
          '决定要压时：照下面给的位置，一次调用把要压的层一起给全（深浅同批，区间自己权衡；级联与填表顺序见 compress 的说明）。' +
          '没有可压位置就直接告诉用户这一版压完了，并说明宿主自带压缩会把分层拍平、要不要用由用户决定。' +
          '请在一次压缩中完成，不要分多次压缩。不压也回一句为什么（例如"还没做完，先留着"），不要沉默，也不要假称压过了。' +
          '压完只回一两句：压了哪几层、省下多少、现在占用多少；不要复述摘要，也不要重新讲一遍做过的事。'

  return (
    // 首行必须自报家门：宿主把它作为一条 user/message 交给模型，模型默认会当成"用户说的"。
    // 「自动提醒 · 插件注入」已经说清是谁发的；不再额外写"不是用户说的话"（语义重复）。
    // 这一行同时是提醒的身份判据（isOwnNotice），不再另起一行哨兵。
    REMINDER_HEADER + '\n' +
    // 压缩专用轮标记：模型一眼就能分清"这一轮压完要收手"还是"压完继续干活"。
    (wake ? '〔这一轮是压缩专用轮：压完就结束本轮〕\n' : '') +
    parts.join('') +
    ending +
    mapText
  )
}


function fmt(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

// 尾部追加一条提示，不碰前缀。失败静默：提示发不出去不该影响这一轮。
function appendNotice(ctx, agentId, text, log) {
  appendOwn(ctx, agentId, text, NOTICE_KIND, log)
}

// 插件自己往会话里写一条文本节点（提醒 / 轮次标记）。
// 只能用 user/message：assistant/message 不能带 sourceEventSeqs（插不进去），
// system/message 会覆盖 historySystem，developer/message 收尾 flush 会抛 unsupported。
function surfaceIsEmpty(session, log) {
  try {
    const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null
    return !!nodes && nodes.length === 0
  } catch (error) {
    // 读不出表层时保守地当"非空"（不跳过写入），但要留痕：否则坏表层下每步都白写一遍。
    if (typeof log === 'function') log('surface-empty-check-failed', { error: errText(error) })
    return false
  }
}

function appendOwn(ctx, agentId, text, kind, log) {
  const session = ctx.sessions.get(agentId)
  if (!session) return false
  // 空表层时一个节点都别写（0.1.15 真机事故）。宿主的日志重放校验要求表层第一个
  // 节点必须是 system/message 才能建立受保护的头：
  // `ref/pkg-0.2.2-alpha.2/dsh-session-format-v3-to-v4-0.2.2-alpha.2/lib/index.js:599`
  // 「system/message requires a protected first surface head」。首轮 `pre-step` 跑在
  // 宿主写系统头之前（`dsh-agent-loop` 先 assemble、再 append `system/message`），
  // 此时写标记就会抢在头前面——当时跑得好好的，关闭重开后整份日志被判 corrupt，
  // 会话永远打不开。宁可这一轮没有标记，也不能让日志变成不可读的。
  if (surfaceIsEmpty(session, log)) {
    if (typeof log === 'function') log('append-skip-empty-surface', { agent: agentId, kind })
    return false
  }
  try {
    const message = userMessage({ content: [{ type: 'text', text }], source: { kind } })
    session.append('user/message', message, { surfaceOp: 'append' })
    return true
  } catch (error) {
    // 写节点失败不致命（这一轮少了标记/提醒），但必须留痕：否则事后查“为什么没有轮次标记”
    // 会完全找不到线索。
    if (typeof log === 'function') log('append-own-failed', { agent: agentId, kind, error: String((error && error.message) || error) })
    return false
  }
}

function contextMapTool(ctx, config, reminded, modeGate) {
  return {
    name: 'context_map',
    description:
      '查看当前上下文的分层结构：每一层占了多少、每个压缩块盖了哪几轮和它的标题、以及现在能压到哪里。' +
      '看当前的分层结构、每层占用、以及「可压位置」。提醒和 compress 的拒绝回执会附一张刷新的地图；' +
      '所有 compress 成功回执只带逐层结果与一行占用，不附地图；只有回执里的场景句说本轮结束时才收手，否则继续当前任务。' +
      '所以只有在你手上还没有地图、或者怀疑地图过期时才需要单独调这个工具；' +
      'compress 里的位置写法只能从地图里抄（序号 1 = 该区最老的块，轮号是 T 开头的那个）。',
    parameters: { type: 'object', properties: {} },
    output: textOutput(),
    execute: async (_args, exec) => {
      const agent = requireAgent(ctx, exec)
      const denied = modeGate.blocked(agent)
      if (denied) {
        if (denied === 'session-query-missing') {
          throw new Error(missingSessionQuery(ctx, config, agent, modeGate) || '当前会话缺少会话读回工具，Ebbing Context 不参与。')
        }
        throw new Error(`Ebbing Context 在当前会话不参与（${modeReasonText(denied)}）。`)
      }
      const blocked = missingSessionQuery(ctx, config, agent, modeGate)
      if (blocked) return { text: blocked }
      try {
      // 先画地图、画成功了才发证：渲染抛错时不能让模型以为"已经看过地图"，
      // 否则它会凭记忆给序号，而许可证照样放行——这道保护就废了。
      const session = ctx.sessions.get(agent.id)
      // context_map 也是"模型马上要填 to"的入口：场景必须和提醒/回执同源，
      // 否则同一个会话在叫醒轮里手动看地图会看到"压完继续"的旧须知。
      const current = currentSteps.get(agent.id)
      const scene = sceneOf(ctx, agent, reminded, current ? current.turn : null)
      const rendered = renderMap(ctx, agent, config, session ? readUsage(ctx, session, config) : null, isSubagent(ctx, agent), null, scene)
      if (session) issue(agent.id, session, rendered.zones)
      return { text: rendered.text }
    } catch (error) {
      return { text: '列地图时出错了：' + errText(error) }
    }
    },
  }
}

function compressTool(ctx, config, log, foldQueues, reminded, modeGate) {
  const titleLimit = (config.title && config.title.maxTokens) || 50
  const seg = config.segment || {}
  const thresholdRule = minCompressRuleText(config)
  return {
    name: 'compress',
    description:
      '把旧对话折成更短的摘要。参数形状：{"l0":{"to":"T…","title":"…","summary":"…"}}——to 写在层对象里，最外层不放任何东西；多层一次给就把这些层并排放在最外层：{"l3":{…},"l1":{…},"l0":{…}}，每个对象里是 to（l3 除外）、title、summary 三个字段，to 在对象里面。示例里的 … 和 T… 都是占位符，不要照抄。' +
      '摘要正文由你写在 summary 里。四个键各压一层、产物进上一层：' +
      'l0 的产物是 L1 块，l1 的产物是 L2 块，l2 的产物是 L3 块（落在 L3 区尾部，旧 L3 块原样不动），l3 把整个 L3 区压成一块（唯一不写 to 的键）。' +
      '压缩是自下往上长的：哪一层还是空的，就不能压它上面那一层。' +
      `压哪个键，就必须同批把比它浅、且还能压的层一起压掉，只动深层会整批被拒（L1/L2 不足 2 块、只剩被保护的最后几轮${thresholdRule ? '、或本层低于最小可压占比' : ''}时不用给）。` +
      thresholdRule +
      '每一层的 to 只写一个锚点：写最小的号 = 只压最老的一段；写最大的号 = 一次把可压段整段压掉（可压段只是"已结束、不在保护范围"，不代表里面的事都已经闭环），通常不是默认选择——要压就压可预见未来不再需要的部分，压到第一个未来还需要的轮次之前就停。' +
      '别压还没做完的轮次：那一轮里的事还在进行（目标还没收尾、todo 没打完、还在验证、等你拍板）就先留着——压掉之后你只剩自己写的那段摘要。' +
      '填表按时间线顺序，最老的一层先写：l3 → l2 → l1 → l0。l0 的 to 写 T 号，l1/l2 写序号，l3 不写 to。' +
      '一次调用可以给多个键，一起给只断一次前缀缓存，所以攒够了一次压。' +
      '调用时要单独发：同一条消息里只发 compress，不要跟别的工具并行发（后台任务继续跑不算并行）。' +
      `正文单块上限按产物层算（token，不是字数）：压 l0 得到的 L1 块 ${seg.l1}、压 l1 得到的 L2 块 ${seg.l2}、压 l2/l3 得到的 L3 块 ${seg.l3}。` +
      '压完必须比被压掉的内容小；不达标不写入分层摘要，并会告诉你两侧的实际值。若本次自估占用达到实际输入上限 100%（判定取执行 compress 时的实时自估，含本次调用参数，可能高于刚才的地图读数；等号触发），会在预演前剪短本次要压区间里的旧工具结果，并在回执说明剪了多少。' +
      '被拒绝不等于坏了：照返回值改一处再试，或改压别的层。宿主自带的 /compact 会把分层拍平（表层只剩它写的摘要，我们的块不再出现）；原文事件仍在会话日志里，装了会话搜索可按事件号读回来。它不保留分层，不要用它代替 compress。',
    parameters: {
      type: 'object',
      properties: {
        l3: blockSpec('把整个 L3 区压成一块（不写 to）', false, titleLimit, true),
        l2: blockSpec('压 L2 区最老的一块或几块，到 to 指定的那块为止', true, titleLimit, false,
          '写并到第几个块：1 = 该区最老的块，最多到「块数 − 1」。从地图「可压位置」里抄一个序号，不能写成区间。'),
        l1: blockSpec('压 L1 区最老的一块或几块，到 to 指定的那块为止', true, titleLimit, false,
          '写并到第几个块：1 = 该区最老的块，最多到「块数 − 1」。从地图「可压位置」里抄一个序号，不能写成区间。'),
        l0: blockSpec('压原文区最旧的一段', true, titleLimit, false,
          '写到哪一轮为止：从地图「可压位置」里抄一个 T 号（只抄一个，不能写成区间；压到那轮结束，不会切到轮中）；只能写已经结束、且不在 keepTurns 里的轮。'),
      },
    },
    output: textOutput(),
    execute: async (args, exec) => {
      // 模式拒绝必须在外层 try 之外：否则会被下面的 catch 转成“压缩时出错了”的
      // 成功结果文本；PTC 端只对 isError throw，程序就 catch 不到。
      const agent = requireAgent(ctx, exec)
      const denied = modeGate.blocked(agent)
      if (denied) {
        if (denied === 'session-query-missing') {
          throw new Error(missingSessionQuery(ctx, config, agent, modeGate) || '当前会话缺少会话读回工具，Ebbing Context 不参与。')
        }
        throw new Error(`Ebbing Context 在当前会话不参与（${modeReasonText(denied)}）。`)
      }
      const blocked = missingSessionQuery(ctx, config, agent, modeGate)
      if (blocked) return { text: blocked }
      // 其余异常仍包在 try 里：压缩内部抛错要转成中文原因，不甩 JS 堆栈。
      let sessionAtCall = null
      try {
        const current = currentSteps.get(agent.id)
        const subagent = isSubagent(ctx, agent)
        const noticeOn = !!(config.notice && config.notice.enabled) && !(subagent && config.notice && config.notice.notifySubagents === false)
        // 记下"这次调用在表层上是哪个节点"：此刻宿主的 tool/result 还没追加，
        // 所以调用消息就是最后一个节点。压完之后表层会被我们的产物改掉，
        // 那时再取就取不到了；折叠只能靠这个节点号精确落位。
        // 这一步马上要写表层：先把'这一步内'的用量缓存作废，回执地图必须显示压缩之后的新数（回归修复）。
        // 表格按代理分槽，只清自己那格；别的代理的步戳不受影响。
        stepStamps.delete(agent.id)
        sessionAtCall = ctx.sessions.get(agent.id)
        const callSeq = sessionAtCall ? callNodeOf(sessionAtCall, exec.callId) : null
        // 运行时 keepTurns 必须与地图/pre-step 同源：占用达到总长线（triggerPct）时，
        // 这一批 compress 的区间校验也按 0 算；不写回配置，下一轮自动恢复。
        const usageAtCall = sessionAtCall ? readUsage(ctx, sessionAtCall, config) : null
        const windowAtCall = usageAtCall && Number.isFinite(usageAtCall.budget)
          ? usageAtCall.budget
          : (sessionAtCall ? readInputBudget(ctx, sessionAtCall, config) : null)
        const gateAtCall = { usage: usageAtCall, window: windowAtCall }
        const knownTurn = current && typeof current.turn === 'number'
        const knownStep = current && typeof current.step === 'number'
        if (subagent && noticeOn && (!knownTurn || !knownStep)) {
          log('compress-subagent-step-unknown', { agent: agent.id, turn: current ? current.turn : null, step: current ? current.step : null })
        }
        // 子代理只在轮首压缩；到线允许一次豁免。notice 关着/quiet 子代理放行。
        if (subagent && noticeOn && knownTurn && knownStep && current.step > 1) {
          if (!usageAtCall) {
            log('compress-subagent-usage-unknown', { agent: agent.id, turn: current.turn, step: current.step })
          } else if (keepTurnsState(config, usageAtCall).auto) {
            const gst = ensureState(ctx, reminded, agent.id)
            if (gst.overrideTurn !== current.turn) {
              gst.overrideTurn = current.turn
              log('compress-subagent-line-override', { agent: agent.id, turn: current.turn, step: current.step })
            } else {
              return {
                text: '子代理每轮只允许一次到线豁免；这一轮已经用过豁免。请先完成任务并在最后给出结论。',
              }
            }
          } else {
            return {
              text: '子代理只允许在每轮第 1 步（轮首）压缩；这一轮已经进入执行阶段，请先完成任务并在最后给出结论。' +
                '若已经无法继续，立刻收尾把结论返回父会话。',
            }
          }
        }
        const keepNow = keepTurnsState(config, usageAtCall).value
        const runConfig = keepNow === config.keepTurns ? config : { ...config, keepTurns: keepNow }
        // 同一个 callId 可能跨助手消息复用：先作废旧的待折项，
        // 免得这一次失败时，上一轮成功留下的记录把它折成「已经成功」。
        forgetFold(foldQueueFor(foldQueues, agent.id), exec.callId)
        let result
        try {
          result = await runCompress(ctx, agent, args || {}, runConfig, log, gateAtCall)
        } catch (error) {
          // 兜底：任何没被预料到的异常都要变成一句中文原因，别把 JS 堆栈甩给模型
          result = { ok: false, reason: '压缩时出错了：' + errText(error) }
        }
      // 回执与回执里的地图用同一个场景（执行位）：叫醒轮里连拒绝回执也不能出现"继续"的旧须知。
      const scene = sceneOf(ctx, agent, reminded, current ? current.turn : null)
      if (!result.ok) {
        log('compress-rejected', { reason: result.reason, applied: result.applied === true, keys: Object.keys(args || {}) })
        // 回执说"失败"但块其实已经落地（end 补不上那一路）：基线要照常重设，
        // 否则增长触发会把这一批当成"没发生"，下一轮立刻又报增长。
        if (result.applied === true) resetGrowthBaseline(ctx, agent, config, reminded, log)
        // 多键批里可能"前面的层已经写进去、后面的失败了"：把落盘的层说清楚，
        // 否则模型会整批重发，把已写的层再压一遍。fail() 给的是 partial，不是 results。
        const landed = Array.isArray(result.partial) && result.partial.length
          ? `（已经写进去的：${result.partial.map((r) => r.key).join('、')}；后面的没写）`
          : ''
        // 拒绝回执 = 错误 + 完整地图。设计稿 §11（"提醒里直接带地图"）与 §2.7 的
        // "地图必调"是同一件事的两面：模型要改对参数，必须先看到**块标题、每层压力、
        // 可压区间**这三样——只给一行 to 的数字，它不知道错在哪、为什么错，只能再撞一次。
        // 代价（450–690 token/次）是设计上认过的账，不许拿"省 token"当理由改成紧凑版。
        const mapText = fullMap(ctx, agent, config, log, scene)
        if (mapText) issueFor(ctx, agent, log)
        return {
          text: `没能压缩：${result.reason}${landed}` +
            (mapText ? '\n\n' + mapText : '\n\n（地图刷新失败：先调 context_map，再按它给的可压位置重试）'),
        }
      }
      log('compress-ok', {
        keys: result.results.map((r) => r.key),
        prunedChars: result.prunedChars,
        pruneUncertain: result.pruneUncertain === true,
      })
      // 登记待折叠：真正的替换发生在下一次 pre-step（那时工具返回才存在）。
      // 所有成功回执都只给一行占用，不再给完整地图/可压位置——
      // 2026-11-21 真机日志证明，那份刷新地图会被模型当成"还能再压"的菜单，
      // 即使写着"不要再压第二次"也照样连压；root-line/plain/子代理同理。
      const wake = scene === 'root-wake'
      const summaryText = compactMap(ctx, agent, config, log, scene)
      const lines = receiptLines(result.results, {
        prunedChars: result.prunedChars,
        pruneUncertain: result.pruneUncertain === true,
        // 切点跨过了缺轮：说明一句，免得块头标签（只写到 to）看起来像漏压了内容。
        swallowed: result.results.flatMap((r) => (Array.isArray(r.swallowed) ? r.swallowed : [])),
        summaryText,
        // root-wake 首行先说结束；其它场景是结果 → 一行占用 → 继续。
        stopFirst: wake,
        // 只有轮末叫醒的压缩专用轮用"到此结束"；到线/子代理/plain（用户轮自行压缩）都要继续任务。
        continueLine: sceneContinues(scene),
      })
      // 压缩把用量压下去了，但提醒的"上次量"基线还停在压缩前：不重设的话 grew 会长期为负，
      // 增长触发（notice.growthTokens）要等用量爬回压缩前的高度才可能再响——等于报废。
      resetGrowthBaseline(ctx, agent, config, reminded, log)
      // 开关关着就不登记：登记了也没人消费，等到重开那天全是「已经进过请求」的节点。
      // leadFirst 把 root-wake 的首行结束句放到折叠注标题后、'你刚刚做过…'之前。
      if (config.foldCallRecord !== false) {
        rememberFold(foldQueueFor(foldQueues, agent.id), exec.callId, lines.slice(), callSeq, wake)
      }
      return { text: lines.join('\n') }
      } catch (error) {
        log('compress-execute', { error: errText(error) })
        return { text: '压缩时出错了：' + errText(error) }
      }
    },
  }
}

// 压缩成功之后把"上一次提醒时的量"重设成现在的量。
// 不重设的话：基线停在压缩前的高位，压缩后 grew 长期为负，增长触发那个条件
// 要等用量一路爬回压缩前的高度才可能再响——等于把三个触发条件里的一个废掉。
// 导出是为了让测试直接钉住"先复位指示灯、再落盘"的顺序（回归修复）。
export function resetGrowthBaseline(ctx, agent, config, state, log) {
  try {
    const st = state.get(agent.id)
    if (!st) return
    const session = ctx.sessions.get(agent.id)
    if (!session) return
    const usage = readUsage(ctx, session, config)
    if (usage && typeof usage.used === 'number') st.tokens = usage.used
    // 任何原因触发的压缩都算"已经处理过增长"（用户要求 第 4 条）：
    // 额度回到原额、指示灯熄灭、待结算清空。留着旧的半额门槛会让下一次提醒来得莫名其妙。
    st.growthQuota = null
    st.growthLamp = false
    st.growthPending = null
    // 区超限快照也是"压缩前的读数"：同一轮后面的 pre-step 还照它说话，就会发出
    // 「L1 已超 626/400」而同一张地图显示「313/400、不足 2 块」的自相矛盾提醒
    // （回归修复）。压缩改变了表层，下一 step 必须重扫。
    st.zonesTurn = null
    st.zonesOver = null
    st.compressible = null
    st.envBlocked = null
    // 同一轮里压缩成功（降幅 <5% 时 zonesTurn 不会作废）后，"哪层压得动"的判定也已经过期；
    // 不清掉会让余下步骤继续用压缩前的乐观/悲观结果，区超限/增长判据因此漏报。
    st.compressTurn = null
    st.compressKeep = null
    st.compressGate = null
    // 占用掉下来了：到线指示灯要按压缩后的实际比例复位，否则"掉下去又越上来"不再报。
    // 与地图/pre-step 用同一个 keepTurnsState().auto，避免第三套“到线”表达式在退化读数下分叉。
    if (usage) {
      const atLine = keepTurnsState(config, usage).auto
      st.lineOn = atLine
      if (!atLine) st.lineRemindedRatio = null
    }
    // 落盘必须放在指示灯复位**之后**：以前先落盘再复位，盘上留的是压缩前的 lineOn，
    // 重启后会吞掉一次到线提醒（回归修复）。
    persistGrowth(ctx, agent.id, st, log)
  } catch {}
}

// 把这一轮的地图许可证续上：位置是刚刚现算的，照它压不会错。
// 为什么续：地图只在取到时有效，而"压完一层还想再压一层"是最常见的动作；
// 不续的话第二次压必被假报"地图过期"，白烧一个来回。
function issueFor(ctx, agent, log, zones = null) {
  try {
    const session = ctx.sessions.get(agent.id)
    if (session) issue(agent.id, session, zones || readZones(ctx, session, agent, log))
  } catch (error) {
    // 发不出证不致命（下一次 context_map 还能再发），但必须留痕：否则用户只会看到
    // 下一次 compress 报「还没看过地图」，方向完全指错。
    if (typeof log === 'function') log('license-issue-failed', { error: errText(error) })
  }
}

// 完整地图（块表 + 每层压力 + 可压区间 + 须知）。提醒、拒绝回执、成功回执三处共用同一份。
// 设计稿 §11「提醒里直接带地图」与 §2.7「地图必调」是同一件事的两面：模型的 `to`
// 只能从一张现算的地图里抄，而这三种时刻恰好都是"它马上要填表"的时刻。
function fullMap(ctx, agent, config, log, scene = null) {
  try {
    const session = ctx.sessions.get(agent.id)
    const usage = session ? readUsage(ctx, session, config) : null
    return renderMap(ctx, agent, config, usage, isSubagent(ctx, agent), null, scene).text || ''
  } catch (error) {
    // 回执里少一张地图，模型就只能凭记忆压——这种退化必须能在日志里看见。
    if (typeof log === 'function') log('full-map-failed', { error: errText(error) })
    return ''
  }
}

// 所有成功回执都只给一行占用概况：本轮已经压完，不需要再把「可压位置」递给模型。
// 只复用地图的总量行，不生成块表/可压区间/须知；失败时退化成空串，回执仍能收手。
function compactMap(ctx, agent, config, log, scene = null) {
  try {
    const session = ctx.sessions.get(agent.id)
    const usage = session ? readUsage(ctx, session, config) : null
    return renderMap(ctx, agent, config, usage, isSubagent(ctx, agent), null, scene, true).text || ''
  } catch (error) {
    if (typeof log === 'function') log('compact-map-failed', { error: errText(error) })
    return ''
  }
}

// 统一 DSL：object 根不带 additionalProperties；顶层可以不写 required。
// 注意：**嵌套对象里的必填只能写成标准 JSON Schema 的 required 数组**，
// 不能写成逐属性 `required: true`——宿主只把「顶层」逐属性布尔折成数组，
// 嵌套层原样透传给 provider，OpenAI 兼容线看到 `required: true` 会整轮失败：
// `Invalid schema for function 'compress': true is not of type "array"`。
// 写法规范只在 l3 上写全（它排第一，模型从左往右生成时先读到），其余三个键给一行摘要，
// 否则同一段说明会随四个键各存一份，每轮请求白付四倍。
function blockSpec(desc, needTo, titleLimit, rich, toText) {
  const titleFull =
    `一块的标题：一个短名词短语，说清这块在讲什么事，同层之间要能互相区分（地图上只显示它）。上限 ${titleLimit} token。`
  const summaryFull =
    '这块的摘要正文。按这四行写，顺序不变，缺的行留空，不要另加小标题——' +
    '用户意图：<用户要你做什么、为什么，连同他明确给的约束、纠正与拍板（含理由），用他的话写>；' +
    '模型实际执行：<你真正做了哪些动作、产出了什么、做了哪些决定；没做成的、失败过的尝试也要写：试过什么、为什么不行>；' +
    '运行结论：<第一句写这段为用户要的事落下的结果：做成了什么、没做成什么；再写这段得出的重要结论、确认的事实、讨论后定下的方案与依据、被否决的方案和原因；到这段结束时这件事走到哪、还悬着什么、下一步是什么；产出是文件、报告、图片这类附件时，把路径、地址或其它能照它找回来的标识写全>；' +
    '数据：<压完之后还要继续用的具体数值、名称、标识符、路径与命令；不要抄 token、密钥、私有 URL、内网地址>。' +
    '每行都以这次压掉的这段里已经发生的事为准：压缩时才看到的现状不属于旧块的结论；如果它还要用，应由尚未结束或还没被压掉的内容承载，不要塞进旧块。' +
    '第几轮推进、格式整理、过程序号这类流水记进“模型实际执行”或“数据”，运行结论只放这段落下的结果；但一个判断是谁给的、一件事归谁负责，凡影响后面采信或分工的，本身就是结论或意图。' +
    '原文很少或信息确实不足时可以短，但不要为了省 token 删决策依据。四行是结构，不是长度上限。' +
    '判断标准：删掉一条后下一轮会做出不同决定或跑不同命令，就必须留；不会改变决定的过程流水可以删。删的是重复叙述和过程流水，不是证据；每个决定留下理由，每个失败留原因，每个产出留路径/命令，每个还要用的数字留原值。' +
    '压的是已有摘要块时：先把每个块的四行读完再并写，决策理由、失败原因、产出位置和还要用的数字都带进新摘要，不能只并标题；更早摘要里的内容，只有在那个块这次不会被一起压掉时才能省。' +
    '不能只写“已完成/已通过”：来龙去脉要看得出为什么做、关键转折、否决过什么、最后依据什么定下来。' +
    '不要写“如上所述”这类跨块引用，下次压缩后它会失效。' +
    '只记事实和状态，不要写成一段对话：没真发出去的回复不要写成已发送，也不要列“已回答”这类清单。'
  // 属性顺序：to 放第一位。模型是按 schema 顺序生成参数的，to 放最后时它写完长摘要就收尾、
  // 把 to 掉了（真机 7 次漏写 / 17 次写到顶层）；放到第一位等于让它先写地址再写正文。
  const properties = {}
  if (needTo) {
    properties.to = { type: 'string', description: toText }
  }
  properties.title = { type: 'string', description: rich ? titleFull : `同 l3 的 title：一个短名词短语，上限 ${titleLimit} token。` }
  properties.summary = { type: 'string', description: rich ? summaryFull : '同 l3 的 summary 规则：四行——用户意图 / 模型实际执行（含失败的尝试和原因）/ 运行结论（结果、重要结论与定案依据；附件写全路径或地址）/ 数据；删过程流水但保留决策依据、失败原因与关键数据。' }
  // 嵌套层的必填用数组（见上方注释）：否则 provider 会看到 `required: true`。
  return { type: 'object', properties, required: Object.keys(properties), description: desc }
}

function textOutput() {
  return {
    schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  }
}

// 没有「按事件号读回」就不让压：否则压掉的原文永久取不回，而模型不知道自己已经瞎了。
// 只要求 session_event_read；session_event_search 是全文检索加分项，宿主搜索插件
// 的 openAt:never 下 read 仍可用，不能把“没开全文索引”当成“读不回原文”。
// 必须用 agent scoped 视图：全局 read 在、但本 agent 被 restrict 时，不能靠全局
// 视图误报可用（与 mode.js 的 assembly 判据同源）。
export function missingSessionQuery(ctx, config, agent, modeGate) {
  if (!config.requireSessionQuery) return null
  const readable = modeGate && typeof modeGate.sessionReadable === 'function'
    ? modeGate.sessionReadable(agent)
    : hasTool(ctx, 'session_event_read', agent)
  if (readable) return null
  return (
    '「会话读回」不可用（会话搜索插件未启用或工具注册表异常）：请在 DSH 里启用实验性插件「会话搜索」（session search）后重启会话。' +
    '没有 session_event_read，压缩掉的原文取不回来，所以本会话不参与 Ebbing Context。'
  )
}
function errText(error) {
  return (error && error.message) ? String(error.message) : String(error)
}
function requireAgent(ctx, exec) {
  if (exec && exec.agent) return exec.agent
  const agent = ctx.agents && ctx.agents.requireInitiator ? ctx.agents.requireInitiator() : null
  if (!agent) throw new Error('拿不到当前会话所属的 agent')
  return agent
}

// 上下文占用：所有数字都直接问宿主的 tokenMeter，不自己拼投影字段。
// 用 measure().totalTokens 当"已用"，它 = 上一次 provider 上报的 prompt 用量
// 加上表层相对那次的增量，正是"下一次请求的 prompt 成本"。
// 注意 contextPressure 投影在两版宿主里都只有 pressureTokens / projectedTokens /
// contextWindow 三个字段（.strict()），没有 surfaceTokens / sampledSurfaceTokens，
// 早期按那两个字段算出来的读数恒为 null，提醒与区指示灯在真机上永远不亮。
// 这里做一个按会话 + 日志序号的小缓存：同一轮里提醒、地图、状态命令共用一次测量，
// measure() 自己会克隆整份表层（O(表层节点数)），不缓存的话每轮要算好几遍。
const usageCache = new WeakMap()
// 每一步的读数缓存：按会话存，带上"这是哪一步"的戳（缓存粒度）。
// 以前是一个模块级单槽，两个会话（尤其子代理）交替跑 pre-step 时会互相清掉对方的缓存：
// 不会算错，但会把很贵的 tokenMeter 反复调用——用户看到的就是"用量数字在跳"。
const stepMemo = new WeakMap() // session -> { stamp, seq, value }
// 步戳按代理分开存（不是模块级单槽）：父代理在 await 期间让出微任务时，
// 子代理的 pre-step 会把单槽覆盖掉，父代理随后每次读用量都要重算整份表层。
const stepStamps = new Map() // agentId -> `${turn}:${step}`
// 当前步的 {turn, step}：工具执行时拿不到 turn/step（宿主 ToolExecutionInput 不带），
// 只能由 pre-step 记。和 stepStamps 用途不同，不能合并：stepStamps 是“这一步的用量缓存”，
// 压缩出口会删它来作废读数；这个表是闸门的轮次依据。
const currentSteps = new Map() // agentId -> { turn, step }

// 供测试使用（真机由 pre-step / 地图 / 状态命令调用）。
// 缓存分两层（回归修复）：
//   · stepMemo —— 每个 pre-step 开头换一份新的，只在这一步内复用。
//     同一轮同一步里三次读用量（判提醒、判区超限、渲染地图）本来就该是同一个数，
//     以前按 session.seq 缓存，任何一次 append 都会让它失效，等于每步真测三次。
//   · usageCache —— 跨步按 seq 兜一层，seq 变了就重算。
export function readUsage(ctx, session, config) {
  try {
    const cacheable = session !== null && typeof session === 'object'
    const seq = cacheable && typeof session.seq === 'number' ? session.seq : -1
    // 步内缓存必须连表层版本一起比：同一步里宿主会 append 助手消息、再逐条落工具结果，
    // 之后模型调 context_map、人或 /context-status、收尾的 settleGrowth 读的都是"新的表层"。
    // 只比步戳会让它们拿到这一步请求之前的旧读数（增长基线偏低、下一轮增长虚高）。
    const agentId = cacheable && typeof session.id === 'string' ? session.id : null
    const stamp = agentId ? stepStamps.get(agentId) : null
    if (cacheable && stamp) {
      const memo = stepMemo.get(session)
      if (memo && memo.stamp === stamp && memo.seq === seq) return memo.value
    }
    if (cacheable) {
      const hit = usageCache.get(session)
      if (hit && hit.seq === seq && hit.config === config) {
        if (stamp) stepMemo.set(session, { stamp, seq, value: hit.value })
        return hit.value
      }
    }
    const value = computeUsage(ctx, session, config)
    if (cacheable) usageCache.set(session, { seq, config, value })
    if (cacheable && stamp) stepMemo.set(session, { stamp, seq, value })
    return value
  } catch {
    return null
  }
}

// 每次 pre-step 开头调用：换一个"步戳"。同一步内的重复读命中缓存，跨步、跨代理各自独立。
function beginUsageStep(agentId, turn, step, session) {
  const stamp = `${turn}:${step}`
  stepStamps.set(agentId, stamp)
  // readUsage 手上只有 session，没有 agentId：两个键都记一份，否则它永远查不到步戳、
  // 每步都退化成"没缓存"（不是错，只是白扫一遍表层，长会话里很贵）。
  if (session && typeof session.id === 'string' && session.id !== agentId) stepStamps.set(session.id, stamp)
}

function computeUsage(ctx, session, config) {
  try {
    const window = readContextWindow(ctx, session)
    if (window === null) return null
    const used = readUsedTokens(ctx, session)
    if (used === null) return null
    // 宿主的 contextWindow 是"输入 + 输出"的总窗口，而请求里还要给输出预留 maxTokens。
    // 不扣掉这块预留，75% 这条线会正好压在真实上限上（例如 1M 窗口里预留 256K，真实输入上限只有 ~792K，
    // 而 75% × 1M = 786K 已经贴着墙了）。所以分母用"实际输入上限预算"。
    const reserve = readReservedTokens(session, config)
    const budget = budgetFromWindow(window, session, config)
    return { ratio: used / budget, used, window, budget, reserve }
  } catch {
    return null
  }
}

// 各区实际占用：用插件自己的估算器（跟地图里显示的一致）。
// 不用宿主的计价：它按 4 字 1 token，中文被低估约 4 倍，区超限提醒在中文会话里几乎不会触发。
function readZoneOver(session, config, window, zones, log) {
  const over = {}
  try {
    const live = zones || readZones(null, session)
    for (const key of ['l1', 'l2', 'l3']) {
      const list = (live.zones && live.zones[key]) || []
      const used = list.reduce((t, n) => t + estimateTokens(n.text || ''), 0)
      const limit = Math.round((config.budget[key] || 0) * window)
      if (limit > 0 && used > limit) over[key] = { used, limit }
    }
  } catch (error) {
    // 区超限提醒会整体消失（返回空表），必须留痕，否则"这轮怎么没提醒"查不出来。
    if (typeof log === 'function') log('zone-over-failed', { error: errText(error) })
  }
  return over
}

function unwrapVolatile(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get === 'function' && Object.isFrozen(value)) return value.get()
  if (Array.isArray(value)) return value.map(unwrapVolatile)
  const out = {}
  for (const [k, v] of Object.entries(value)) out[k] = unwrapVolatile(v)
  return out
}

function makeLiveConfig(raw) {
  const read = () => mergeConfig(unwrapVolatile(raw))
  const live = {}
  for (const key of Object.keys(read())) {
    Object.defineProperty(live, key, { enumerable: true, get: () => read()[key] })
  }
  return live
}

// 导出给测试：keepTurns 的取整必须落在运行时出口，这一层只有真读一次才看得见。
export function mergeConfig(raw) {
  const copy = raw && typeof raw === "object" ? { ...raw } : {}
  if (copy.notice && typeof copy.notice === "object" && !Array.isArray(copy.notice)) copy.notice = { ...copy.notice }
  const source = migrateConfig(copy)
  // 迁移必须发生在**运行时这条路**上（回归修复）：validateConfig 拿到的是一份解引用副本，
  // 在副本上删旧键、填新键不会回流到宿主那份 raw；真正生效的是 mergeConfig 每次现读的这份。
  const merged = {
    ...DEFAULTS,
    ...source,
    budget: { ...DEFAULTS.budget, ...(source.budget || {}) },
    segment: { ...DEFAULTS.segment, ...(source.segment || {}) },
    notice: { ...DEFAULTS.notice, ...(source.notice || {}) },
    title: { ...DEFAULTS.title, ...(source.title || {}) },
    minCompressPct: { ...DEFAULTS.minCompressPct, ...(source.minCompressPct || {}) },
  }
  // keepTurns 的取整与兜底必须落在**运行时出口**（回归修复）：`validateConfig` 收到的是
  // `unwrapVolatile` 造出来的副本，改那个副本不会回流到 raw；而地图与判轮读的是这里。
  // 用户 2026-11-05 定：面板 min=1 拦正常输入，插件侧兜底夹到 1..50——不再每轮抛红停用。
  // 类型错（字符串/布尔/对象）在 validateConfig 已经报错；这里只对数字做夹取，
  // 非数字退回默认值——两条路径给同一个答案，免得 validate 说 1、运行时说 2。
  if (merged.keepTurns !== undefined) {
    const keep = merged.keepTurns
    merged.keepTurns = typeof keep === 'number' && Number.isFinite(keep)
      ? Math.min(50, Math.max(1, Math.trunc(keep)))
      : DEFAULTS.keepTurns
  }
  return merged
}
