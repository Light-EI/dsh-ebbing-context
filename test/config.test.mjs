// 配置校验的断言测试（不是冒烟：失败会以非零退出码结束）。
// 跑法：node plugin/test/config.test.mjs
import { readFileSync } from 'node:fs'
import { validateConfig, DEFAULTS } from '../lib/config.js'
import { mergeConfig } from '../index.js'

const KNOWN_TOP = ['budget', 'segment', 'title', 'notice', 'minCompressPct', 'pruneFirst', 'foldCallRecord', 'requireSessionQuery', 'presetSync', 'reservedTokens', 'triggerPct', 'lineRepeatStepPct', 'keepTurns']

let failed = 0
let total = 0
const check = (name, ok, detail = '') => {
  total++
  if (!ok) {
    console.error(`FAIL ${name}${detail ? `：${detail}` : ''}`)
    failed++
  }
}
const reject = (name, cfg, mustInclude) => {
  total++
  try {
    validateConfig(cfg)
    console.error(`FAIL 应拒绝但通过了: ${name}`)
    failed++
  } catch (error) {
    if (mustInclude && !String(error.message).includes(mustInclude)) {
      console.error(`FAIL 拒绝消息里没有「${mustInclude}」: ${name}`)
      failed++
    }
  }
}

// patch 模板本身就是一份真配置：缩进错一层会让插件"启动即拒绝"（0.1.11 就是这样翻车的）。
// 测试只验内存对象是抓不到这个的，所以直接解析模板、按缩进还原层级再验一遍。
{
  const yml = readFileSync(new URL('../dsh.bundle.patch.yml', import.meta.url), 'utf8').split(/\r?\n/)
  const top = new Set()
  const sub = new Map()
  let cur = null
  for (const line of yml) {
    if (/^\s*#/.test(line) || !line.trim()) continue
    const m = /^( *)([A-Za-z][\w]*):\s*(.*)$/.exec(line)
    if (!m) continue
    const depth = m[1].length
    if (depth === 8) { top.add(m[2]); cur = m[2] }
    else if (depth === 10 && cur) {
      if (!sub.has(cur)) sub.set(cur, [])
      sub.get(cur).push(m[2])
    }
  }
  const bad = [...top].filter((k) => !KNOWN_TOP.includes(k))
  check('patch 模板顶层键都在已登记列表', bad.length === 0, '未知：' + bad.join(','))
  const noticeSubs = sub.get('notice') || []
  const badNoticeSubs = noticeSubs.filter((k) => !['enabled', 'growthTokens', 'growthResetPct', 'notifySubagents'].includes(k))
  check('patch 模板 notice 子键都合法', badNoticeSubs.length === 0, '未知：' + badNoticeSubs.join(','))
  check('patch 模板含 notice 组', top.has('notice'))
  check('patch 模板含 minCompressPct 和 lineRepeatStepPct', top.has('minCompressPct') && top.has('lineRepeatStepPct'))
}

const accept = (name, cfg) => {
  total++
  try {
    validateConfig(cfg)
  } catch (error) {
    console.error(`FAIL 应放行但拒绝了: ${name} :: ${error.message}`)
    failed++
  }
}

// 分组必须是对象：写成数字 / 数组 / false 都不能静默回退到默认值
reject('budget 传数字', { budget: 42 }, 'budget 应该是对象')
reject('segment 传数组', { segment: [] }, 'segment 应该是对象')
reject('notice 传 false', { notice: false }, 'notice 应该是对象')
reject('title 传字符串', { title: 'zh' }, 'title 应该是对象')

// 未知键（拼错）必须拒绝，否则用户以为设上了、实际用的是默认值
reject('顶层拼错', { bagdet: {} }, '不认识的配置项')
reject('budget 子键拼错', { budget: { l4: 0.1 } }, 'budget.l4 不认识')
// triggerPct 在根上，不在 notice 里：写进 notice 必须拒绝（曾漏过一个）
reject('notice.triggerPct', { notice: { triggerPct: 0.5 } }, 'notice.triggerPct 不认识')

// 数值域
reject('triggerPct 超出范围', { triggerPct: 1.5 }, 'triggerPct 不能大于')

// 正常配置必须放行（含只写一半的分组，靠深合并补默认值）
accept('空配置', {})
accept('只写 budget.l1', { budget: { l1: 0.1 } })
accept('只写 title.maxTokens', { title: { maxTokens: 60 } })
// 2026-12-29：三层最小可压占比（默认 45，0 关闭）与到线重复提醒步长（默认 5，0 关闭重复）。
check('DEFAULTS.minCompressPct 三层默认 45',
  DEFAULTS.minCompressPct.l1 === 45 && DEFAULTS.minCompressPct.l2 === 45 && DEFAULTS.minCompressPct.l3 === 45)
check('DEFAULTS.lineRepeatStepPct 默认 5', DEFAULTS.lineRepeatStepPct === 5)
accept('minCompressPct 只写 l1、0 关闭该层', { minCompressPct: { l1: 0 } })
accept('minCompressPct 三层关闭', { minCompressPct: { l1: 0, l2: 0, l3: 0 } })
accept('lineRepeatStepPct = 0（关闭重复到线提醒）', { lineRepeatStepPct: 0 })
accept('lineRepeatStepPct = 10', { lineRepeatStepPct: 10 })
reject('minCompressPct 传数字', { minCompressPct: 42 }, 'minCompressPct 应该是对象')
reject('minCompressPct 子键拼错', { minCompressPct: { l4: 45 } }, 'minCompressPct.l4 不认识')
reject('minCompressPct 超出 100', { minCompressPct: { l1: 101 } }, 'minCompressPct.l1 不能大于')
reject('minCompressPct 负数', { minCompressPct: { l2: -1 } }, 'minCompressPct.l2 不能小于')
reject('lineRepeatStepPct 负数', { lineRepeatStepPct: -1 }, 'lineRepeatStepPct 不能小于')
reject('lineRepeatStepPct 超出 100', { lineRepeatStepPct: 101 }, 'lineRepeatStepPct 不能大于')
reject('lineRepeatStepPct 写成字符串', { lineRepeatStepPct: '5' }, 'lineRepeatStepPct 应该是数字')
{
  const merged = mergeConfig({ minCompressPct: { l1: 20 } })
  check('minCompressPct 深合并保留其他层默认值',
    merged.minCompressPct.l1 === 20 && merged.minCompressPct.l2 === 45 && merged.minCompressPct.l3 === 45,
    JSON.stringify(merged.minCompressPct))
}
// 不压之后门槛重设到原额的百分之多少（设计约束）：0~100 的百分数，默认 40
accept('notice.growthResetPct = 0（下一轮立刻再触发）', { notice: { growthResetPct: 0 } })
accept('notice.growthResetPct = 50（原额的一半）', { notice: { growthResetPct: 50 } })
reject('notice.growthResetPct 超值', { notice: { growthResetPct: 120 } }, 'notice.growthResetPct 不能大于')
check('DEFAULTS.notice.growthResetPct 为 40（默认按原额四成重设）', DEFAULTS.notice.growthResetPct === 40)
// 子代理默认参与（设计约束）：它们也会看到已压缩的表层，没有轮次标记就会误读块覆盖了哪几轮。
check('DEFAULTS.notice.notifySubagents 默认为 true', DEFAULTS.notice.notifySubagents === true)
accept('notice.notifySubagents = false（想安静时关掉）', { notice: { notifySubagents: false } })
reject('notice.notifySubagents 写成字符串', { notice: { notifySubagents: 'yes' } }, '应该是 true 或 false')
// presetSync 默认关闭（安装插件本身不改宿主 preset）；打开/关闭都必须是布尔。
check('DEFAULTS.presetSync 默认为 false（不改宿主 preset）', DEFAULTS.presetSync === false)
accept('presetSync = false（默认）', { presetSync: false })
accept('presetSync = true（用户手动开启）', { presetSync: true })
reject('presetSync 写成字符串', { presetSync: 'yes' }, '应该是 true 或 false')
// pruneFirst 默认开启：仅当本插件自估总占用达到实际输入上限 100% 时，显式压缩前
// 才剪本次要压区间里的旧工具结果。false 可关闭；旧 profile 的两种值都必须能解析。
check('DEFAULTS.pruneFirst 默认为 true（仅自估 100% 时触发）', DEFAULTS.pruneFirst === true)
accept('pruneFirst = true（默认）', { pruneFirst: true })
accept('pruneFirst = false（关闭主动剪枝）', { pruneFirst: false })
reject('pruneFirst 仍须是布尔', { pruneFirst: 'yes' }, '应该是 true 或 false')
// 0.1.11 的模板把 notifySubagents 写到了根上：装过那版的人不能因此启动即失败
{
  const migrated = { notifySubagents: true }
  validateConfig(migrated)
  check('根级 notifySubagents 迁到 notice.notifySubagents',
    !!migrated.notice && migrated.notice.notifySubagents === true && !("notifySubagents" in migrated))
}
// 语言项已整体删除：再写 lang 必须被当成未知子键拒绝
reject('title.lang 已删除', { title: { lang: 'en' } }, 'title.lang 不认识')
// 深合并的前提：默认值本身是完整的（缺了它，只写 lang 会把 maxTokens 一起吃掉）
check('DEFAULTS.title 完整且不含 lang（深合并不会丢键）',
  DEFAULTS.title.maxTokens === 50 && !('lang' in DEFAULTS.title))



// 回归修复：迁移必须在运行时出口生效。
// 宿主把 volatile 叶子按默认值预置好（新键永远有值），所以判据只能是“旧键在不在”；
// 而且 validateConfig 改的是解引用副本，真正生效的是 mergeConfig 每次现读的那份。
const runtimeMigrated = mergeConfig({ notice: { forgivePct: 70, growthResetPct: DEFAULTS.notice.growthResetPct } })
check('运行时把 forgivePct 迁成 growthResetPct',
  runtimeMigrated.notice.growthResetPct === 70 && !("forgivePct" in runtimeMigrated.notice),
  JSON.stringify(runtimeMigrated.notice))
const runtimeRoot = mergeConfig({ notifySubagents: false, notice: {} })
check('运行时的根级 notifySubagents 迁进 notice',
  runtimeRoot.notice.notifySubagents === false && !("notifySubagents" in runtimeRoot),
  JSON.stringify(runtimeRoot))
// 老配置项迁移（回归修复）：forgivePct 改名 growthResetPct 之后不许让老 profile 起不来。
{
  let ok = false
  let detail = ''
  try {
    const migrated = { notice: { forgivePct: 70 } }
    validateConfig(migrated)
    ok = migrated.notice.growthResetPct === 70 && !("forgivePct" in migrated.notice)
    if (!ok) detail = JSON.stringify(migrated)
  } catch (error) {
    detail = '拒绝启动：' + error.message
  }
  check('老配置 forgivePct 仍能启动并迁成 growthResetPct', ok, detail)
}
// keepTurns 取整必须发生在运行时出口（回归修复）：`validateConfig` 改的是解引用后的副本，
// 插件真正读的是 `mergeConfig(raw)` 的结果——那里不取整，地图就会写出 `to=T3.5` 这种解析不了的号。
{
  const merged = mergeConfig({ keepTurns: 1.5 })
  check('mergeConfig 把 keepTurns 取整', merged.keepTurns === 1, '实际 ' + String(merged.keepTurns))
}
// 每个自检都走 check()，最终打印数字按实际计数，不写死也不额外加常数。
// keepTurns：面板 min=1 拦正常输入，插件侧兜底取 1（用户 2026-11-05 定）。
// 以前放 0 进来靠 pre-step 的 fatalConfig 每轮抛红，会把整段对话打死。
pass0: {
  const zero = mergeConfig({ keepTurns: 0 })
  check('keepTurns 0 兜底取 1', zero.keepTurns === 1, '实际 ' + JSON.stringify(zero.keepTurns))
  const half = mergeConfig({ keepTurns: 0.5 })
  check('keepTurns 0.5 截断后取 1', half.keepTurns === 1, '实际 ' + JSON.stringify(half.keepTurns))
  const negative = mergeConfig({ keepTurns: -3 })
  check('keepTurns 负数兜底取 1', negative.keepTurns === 1, '实际 ' + JSON.stringify(negative.keepTurns))
  const huge = mergeConfig({ keepTurns: 999 })
  check('keepTurns 上限夹到 50', huge.keepTurns === 50, '实际 ' + JSON.stringify(huge.keepTurns))
  const normal = mergeConfig({ keepTurns: 3 })
  check('正常 keepTurns 值保持 3', normal.keepTurns === 3, '实际 ' + JSON.stringify(normal.keepTurns))
}

// 类型不对是"配置有错"，必须拒绝启动——不能悄悄花成默认值（设计意图回归修复：
// 曾经用 Number() 强转，"abc" 会静默变成默认的 2，而 validateConfig 一条错都不报）。
reject('keepTurns 写成字符串', { keepTurns: 'abc' }, 'keepTurns')
reject('keepTurns 写成布尔', { keepTurns: true }, 'keepTurns')

// 兼容上限纪律（2026-11-11 用户裁定）：peer 范围的上限必须是"实际核对过的宿主版本"，
// 不许写开放式 `<0.3`。宿主出新版时先重新核对、把上限改到新版，再发插件。
// 这条钉的是发布纪律：换成别的等价写法也会红（故意的），不是 semver 等价校验。
{
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const range = String(pkg.peerDependencies && pkg.peerDependencies['@deepseek-ai/dsh-llm'])
  check('peer 兼容上限必须是已核对的 0.4.1-alpha.2（不许 <0.4）',
    range.endsWith('<=0.4.1-alpha.2') && !/<0\.4(?![.\d])/.test(range), range)
}

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}

console.log(`config 断言测试全部通过（${total} 项）`)
