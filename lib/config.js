// 配置：长度一律按 token，只有标题按字符。可被 profile 的 bundle patch 行 config 覆盖。
// 纪律：配置项名字只在这里定义一次，别处一律引用，不许硬编码数字。

export const DEFAULTS = {
  // 各区总长上限（占实际输入上限预算的比例：窗口减输出预留，且不低于窗口的 10%）。
  // 超了只在提醒里报数字，不做任何机械处置。
  budget: { l1: 0.10, l2: 0.06, l3: 0.03 },

  // 每层最小可压占比（该层自估已用 ÷ 该层预算上限的百分比）。0 = 该层关闭门槛。
  // 到总长线时运行时按 0 生效，回落到线下恢复。
  minCompressPct: { l1: 45, l2: 45, l3: 45 },

  // 单块正文上限，单位是 token（不是字数）。用插件自带估算器算（中文 1 字≈0.6 token、
  // 英文 1 字≈0.3 token，按真实用量校准过），不用宿主那套 4 字 1 token 的口径，
  // 否则中英文会被同一个数字卡出两种结果。超了直接拒绝写入，把实测值与上限回给模型。
  segment: { l1: 5000, l2: 2000, l3: 5000 },

  // 压缩比不设门槛、也不在提示里提。原来那套"至少 25 倍/8 倍"等于在鼓励模型
  // 往死里压；而压缩比只有下限没有上限，真压成一句话它也照样通过。
  // 现在只保留一条硬约束：压完必须比原来小（那是宿主的硬要求，不达标整批不落盘）。

  // 标题上限：用"等效 token"算（中文 1 字 = 0.6，英文 1 字 = 0.3）。
  // 不用宿主的估算器——它按 CHARS_PER_TOKEN=4 直接除 text.length，
  // 中文会被低估约 4 倍（4 个汉字才算 1 token），拿来当长度尺子会松得离谱。
  title: { maxTokens: 50 },

  // 剪掉超大的工具返回（原位改写，原文仍在日志，可逆性比我们好）。
  // 宿主的 toolResultPruner 是全局服务：任何工具返回超过 thresholdChars（默认 8192 字符）
  // 就把中间挖掉、留 head 4096 + tail 1024；它只碰 tool/result，碰不到 assistant/message
  // 与 user/message——所以压缩块和摘要剪不掉。
  // 宿主只在它自己的自动压缩两条路上调它（compaction-basic 的 context-overflow / pressure）——
  // 宿主把它当"压缩的前置步骤"。我们与它同构：只在 compress 里叫一次（见 compress.js），
  // 不压缩就不动表层。开关关掉就完全不剪（宿主的 auto 关着时也就没人剪了）。
  pruneFirst: true,

  // 压缩成功后，把「这次 compress 调用 + 它的返回」从表层折成一句短注。
  // 摘要里那份参数副本在被折成块之后就是纯重复：原文已经是顶部的块，它却还整份发一遍。
  // 必须在工具返回后的下一次 pre-step 做——那一刻工具结果才存在；只删调用会留下孤儿返回。
  // 代价：模型看不到自己那次调用的完整返回，只剩一句"成功了、压了什么"；摘要正文仍在块里。
  foldCallRecord: true,

  // 到线提醒：占用越过 triggerPct 的那一步轮内直接提醒一次；掉到线下才复位、下次越线再报。
  // 不再分“压得动/压不动”，也不在轮末叫醒。
  notice: {
    enabled: true,
      // 另一个独立触发条件：自上次提醒后上下文又长了多少 token，就再提醒一次
    // （总量还没到线、但一直在稳步变长时，这条会先叫）。
    // 长到这个数却一层都压不动时，额度自动砍到它的一半、基线前移，再长半个额度才重新判
    // （用户要求 第 2 条：不是静默丢一次，而是把门槛降下来继续等）。
    growthTokens: 65000,
    // 增长提醒发出、模型这一轮选择不压之后，门槛按原额的百分之多少重设。
    // 40 = 原额 65000 的话，下一轮再长 26000 就重新触发（设计约束）。
    // 100 = 全额重攒；0 = 下一轮立刻再触发。只影响增长这条触发。
    growthResetPct: 40,
    // 子代理（宿主用 `agents.enter(agent, owner)` 建出来的非根 agent）要不要也参与：
    // 默认 true（用户要求 定）——子代理也会碰到已压缩的表层，没有轮次标记它就看不出
    // 「这一块盖住了哪几轮」，等于压过的信息在它眼里丢了。
    // 它只在每轮开头收到内联提醒（到线时当步提醒），不会被另开一轮叫醒。
    // 想安静时可以在面板关掉：关掉后子代理不提醒、不写标记、不报红字。
    notifySubagents: true,
  },
  reservedTokens: 0,            // 输出预留读不到时的兜底值（0 = 不扣）
  triggerPct: 0.75,
  // 到线后从提醒线起每多少个百分点一档重复提醒；0 = 关闭重复（只保留首次越线提醒）。
  lineRepeatStepPct: 5,

  // 可选：把「标准 / 创造」两个官方预设镜像成官方最新配置 + compaction-basic.auto=false。
  // 默认关闭——安装插件本身不改宿主配置；用户要在设置页手动开启。
  // 开启后是整份 preset 覆盖（会覆盖用户对这两个预设的手改），停用/卸载时还原修改前的配置。
  presetSync: false,

  // 原文区（l0）必须留住的最后 N 轮：`to` 最多只写到 currentTurn − 1 − keepTurns。
  // 当前轮天然压不了；这条给"最近几轮还在用、压了就要立刻取回原文"留缓冲。
  keepTurns: 2,

  // 取回：依赖宿主「会话搜索」实验性插件。缺失时每次调用这两个工具都直接报错，
  // 不静默降级——否则压缩不可逆，而模型不知道自己已经取不回原文了。
  requireSessionQuery: true,
}

export const NAME = 'dsh-ebbing-context'
export const LOG_FILE = 'ebbing-context.log'
export const STATUS_COMMAND = 'context-status'

// 块正文第一行的标题行格式：〔L1｜T16–T19｜ev 4121–4390〕标题
export const TITLE_OPEN = '〔'
export const TITLE_CLOSE = '〕'

// 与原生成检查点逐字节对齐的前导（宿主未导出该常量，只能自建）
export const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. ' +
  'Treat the captured context as established background and build on it without restating it. ' +
  'Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

export const SUMMARY_OPEN_TAG = '<compacted-summary>'
export const SUMMARY_CLOSE_TAG = '</compacted-summary>'

// 配置自检：不依赖宿主的 schema 机制，自己也能把写错的配置挡下来。
// 原来只靠 schemastery，加载不到就静默跳过校验——用户以为设上了，其实走的是默认值。
// 老配置项的迁移：`notice.forgivePct`（旧语义「不压时退回多少额度」，默认 100）
// 在 0.1.9 之后改名成 `notice.growthResetPct`（新语义「门槛重设到原额的百分之多少」，默认 40）。
// 不做迁移的话，老 profile 里那一行要么被宿主 schema 丢掉、静默按 40 跑（语义反了），
// 要么留在对象里被下面的 knownSub 判成"不认识的配置项"，直接拒绝启动（回归修复）。
// 这里就地改名，并保留"用户原来写的那个数"，不替他猜语义。
export function migrateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  // 默认就地改（宿主保存配置时只看这个对象，改就地最不容易漏）。
  // 万一宿主将来把配置对象深冻结，就地写会抛 TypeError、整插件加载失败：
  // 那时退回"浅拷贝再改"，返回拷贝给调用方即可。
  try {
    return migrateInPlace(raw)
  } catch {
    const copy = { ...raw }
    const notice = copy.notice
    if (notice && typeof notice === 'object' && !Array.isArray(notice)) copy.notice = { ...notice }
    return migrateInPlace(copy)
  }
}

function migrateInPlace(raw) {
  // 0.1.11 的 patch 模板把 notifySubagents 写错了一层（落到了根上），装过那版的人
  // 配置里就有个根级键；这里把它挪进 notice，别让它变成"启动即拒绝"。
  // 判据只看「旧键在不在」，**不要**看新键是不是 undefined：宿主解析 schema 时会把
  // volatile 叶子按默认值预置好（schemastery 先处理 volatile、再填 default），
  // 于是新键永远有值，`=== undefined` 恒假 —— 那正是"旧值被静默丢弃"的坑（回归修复）。
  if (raw.notifySubagents !== undefined) {
    if (!raw.notice || typeof raw.notice !== 'object' || Array.isArray(raw.notice)) raw.notice = {}
    // 根级键是 0.1.11 模板写错层的产物，只有它还等于旧默认值时才认为"用户没在新位置设过"。
    const current = raw.notice.notifySubagents
    const sameAsDefault = current === DEFAULTS.notice.notifySubagents
    if (current === undefined || sameAsDefault) raw.notice.notifySubagents = raw.notifySubagents
    delete raw.notifySubagents
  }
  const notice = raw.notice
  if (notice && typeof notice === 'object' && !Array.isArray(notice)) {
    if (notice.forgivePct !== undefined) {
      notice.growthResetPct = notice.forgivePct
      delete notice.forgivePct
    }
  }
  return raw
}

export function validateConfig(input) {
  // 迁移可能返回拷贝（配置被冻结时），校验必须看同一份。
  const raw = migrateConfig(input)
  const bad = []
  const num = (value, path, min, max) => {
    if (value === undefined) return
    if (typeof value !== 'number' || !Number.isFinite(value)) return bad.push(`${path} 应该是数字，现在是 ${JSON.stringify(value)}`)
    if (min !== undefined && value < min) bad.push(`${path} 不能小于 ${min}，现在是 ${value}`)
    if (max !== undefined && value > max) bad.push(`${path} 不能大于 ${max}，现在是 ${value}`)
  }
  const bool = (value, path) => {
    if (value === undefined) return
    if (typeof value !== 'boolean') bad.push(`${path} 应该是 true 或 false，现在是 ${JSON.stringify(value)}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${NAME}: 配置必须是一个对象，现在是 ${JSON.stringify(raw)}`)
  }
  for (const group of ['budget', 'segment', 'title', 'notice', 'minCompressPct']) {
    const value = raw[group]
    if (value === undefined) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      bad.push(`${group} 应该是对象（形如 ${group}: { ... }），现在是 ${JSON.stringify(value)}`)
    }
  }
  const budget = raw.budget || {}
  for (const k of ['l1', 'l2', 'l3']) num(budget[k], `budget.${k}`, 0, 1)
  const segment = raw.segment || {}
  for (const k of ['l1', 'l2', 'l3']) num(segment[k], `segment.${k}`, 64)
  const title = raw.title || {}
  num(title.maxTokens, 'title.maxTokens', 4)
  const minCompressPct = raw.minCompressPct || {}
  for (const k of ['l1', 'l2', 'l3']) num(minCompressPct[k], `minCompressPct.${k}`, 0, 100)
  const notice = raw.notice || {}
  bool(notice.enabled, 'notice.enabled')
  num(notice.growthTokens, 'notice.growthTokens', 0)
  num(notice.growthResetPct, 'notice.growthResetPct', 0, 100)
  bool(notice.notifySubagents, 'notice.notifySubagents')
  bool(raw.pruneFirst, 'pruneFirst')
  bool(raw.foldCallRecord, 'foldCallRecord')
  bool(raw.requireSessionQuery, 'requireSessionQuery')
  bool(raw.presetSync, 'presetSync')
  num(raw.reservedTokens, 'reservedTokens', 0)
  num(raw.triggerPct, 'triggerPct', 0.1, 0.99)
  num(raw.lineRepeatStepPct, 'lineRepeatStepPct', 0, 100)
  // keepTurns：面板 min=1 拦正常输入；校验副本上也兜底夹到 1..50（SPEC §4.2：必须是 ≥1 的整数）。
  // 不再报红、不再停轮——以前放 0 进来靠 pre-step 每轮抛错，会把整段对话打死（用户 2026-11-05）。
  if (raw.keepTurns !== undefined) {
    if (typeof raw.keepTurns !== 'number' || !Number.isFinite(raw.keepTurns)) {
      bad.push(`keepTurns 应该是数字，现在是 ${JSON.stringify(raw.keepTurns)}`)
    } else {
      raw.keepTurns = Math.min(50, Math.max(1, Math.trunc(raw.keepTurns)))
    }
  }
  const known = ['budget','segment','title','notice','minCompressPct','pruneFirst','foldCallRecord','requireSessionQuery','presetSync','reservedTokens','triggerPct','lineRepeatStepPct','keepTurns']
  for (const key of Object.keys(raw)) {
    if (!known.includes(key)) bad.push(`不认识的配置项 ${key}（拼错了？可用的是 ${known.join(' / ')}）`)
  }
  const knownSub = { budget: ['l1','l2','l3'], segment: ['l1','l2','l3'], title: ['maxTokens'], notice: ['enabled','growthTokens','growthResetPct','notifySubagents'], minCompressPct: ['l1','l2','l3'] }
  for (const [group, keys] of Object.entries(knownSub)) {
    const value = raw[group]
    if (value === undefined || value === null || typeof value !== 'object') continue
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) bad.push(`${group}.${key} 不认识（可用的是 ${keys.join(' / ')}）`)
    }
  }
  if (bad.length) {
    throw new Error(`${NAME}: 配置有 ${bad.length} 处不对，插件拒绝启动（以免你以为设上了、实际用的是默认值）：\n  - ${bad.join('\n  - ')}`)
  }
}
