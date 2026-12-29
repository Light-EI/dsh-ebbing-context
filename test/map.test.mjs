// 地图内容契约的断言测试（失败以非零退出码结束）。
//
// 为什么单独钉这一份：地图是设计稿里的核心手段——「提醒里直接带地图」「地图给的是索引与
// 压力，不是内容替代品」「地图必调」。它一旦被"省 token"改瘦，压缩成功率会直接掉，
// 而且这种退化在单测里看不出来（compress 仍然能跑，只是模型越来越猜）。
// 所以这里把设计稿要求的三样写死成断言：
//   ① 每层压力（已用 / 区上限 / 单块上限）
//   ② 每段的标题（块表：序号 + 区 + 覆盖轮次 + 每块 token + 标题）
//   ③ 可压区间（to 能抄什么），以及压缩须知
import { renderMap } from '../lib/map.js'
import { messageTokens } from '../lib/tokens.js'

let failed = 0
let total = 0
const check = (name, cond, detail) => {
  total++
  if (cond) return
  console.error(`FAIL ${name}${detail ? ' :: ' + detail : ''}`)
  failed++
}

const nodes = [5, 9000, 50, 60]
const messages = [
  { role: 'system', content: [{ type: 'text', text: 'sys' }] },
  {
    role: 'user',
    content: [{ type: 'text', text: '〔L1｜T1–T2｜ev 10–40〕git 基线与环境事实' }],
    source: { kind: 'compact-checkpoint', compactionId: 'c1' },
  },
  { role: 'user', content: [{ type: 'text', text: 'T2 的问题' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'T2 的回答' }] },
]
const session = {
  surface: { nodes },
  deriveMessages: () => messages,
  requestContext: () => ({ contextWindow: 200000 }),
  requestHeader: () => ({ config: { maxTokens: 8000 } }),
}
const ctx = {
  sessions: { get: () => session },
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) }
    : null),
}
// 多数旧用例是小夹具，专门隔离地图行文、地板与范围；它们用门槛 0 的基线，
// 避免被真实默认 45% 拦住而测不到原本的行文。真实默认 45 的覆盖见文末
// “最小可压占比”专门用例（含省略 minCompressPct 时的默认回落）。
const config = {
  keepTurns: 0,
  triggerPct: 0.75,
  minCompressPct: { l1: 0, l2: 0, l3: 0 },
  budget: { l1: 0.1, l2: 0.06, l3: 0.03 },
  segment: { l1: 5000, l2: 2000, l3: 5000 },
  reservedTokens: 8000,
}
const agent = { id: 'a1' }
const usage = { used: 90000, ratio: 90000 / 192000, budget: 192000 }
const text = renderMap(ctx, agent, config, usage).text

check('地图带每层压力表头（含每区占比）', /区域\s+已用（占本区上限）\s+区上限/.test(text) && /（\d+\.\d%）/.test(text), text.slice(0, 300))
// 总量必须并排两个数：宿主口径 + 插件自估（2026-11-07 用户要求）。压缩成功回执那一刻宿主的数
// 还带过渡估算，只报一个数会让人以为真实占用高出一大截；并排显示才能互相核对。
// 断言连数值一起钉：fixture 的 ratio = used/budget，宿主数、自估数、百分比、窗口四段都得在，
// 只钉格式的话把宿主/自估对调、或把 ratio 换成别的数都照样绿（实测）。
check('总量并排两个数（宿主口径 + 自估，数值与占比一致）',
  /^上下文 90,000 token（宿主口径）\/ 自估 [\d,]+（[\d.]+%） \/ 实际输入上限 192,000（当前占 46.9%）$/.test(text.split('\n')[0]),
  text.split('\n')[0])
// 2026-11-12：分母改名「实际输入上限」，并在地图里写出「窗口 − 输出预留」的算式；
// 只显示派生值会被误当成窗口本身。
const formulaText = renderMap(ctx, agent, config, { used: 90000, ratio: 90000 / 192000, budget: 192000, window: 200000, reserve: 8000 }).text
check('实际输入上限带「窗口 − 输出预留」算式',
  /实际输入上限 192,000（= 窗口 200,000 − 输出预留 8,000；当前占 46.9%）$/.test(formulaText.split('\n')[0]) &&
    !/可用输入/.test(formulaText.split('\n')[0]),
  formulaText.split('\n')[0])
// 10% 地板生效时，budget ≠ 窗口 − 预留：不许摆一个算不平的等式。
const floorText = renderMap(ctx, agent, config, { used: 90, ratio: 0.9, budget: 100, window: 1000, reserve: 950 }).text
check('10% 地板时写明「已按窗口 W 的 10% 取地板」而不是假等式',
  /实际输入上限 100（已按窗口 1,000 的 10% 取地板；当前占 90%）$/.test(floorText.split('\n')[0]) && !/窗口 1,000 −/.test(floorText.split('\n')[0]),
  floorText.split('\n')[0])
// ratio 缺失但两分量齐全：算式必须还在括号里，不能裸贴出悬挂的「；」。
const noRatioFormula = renderMap(ctx, agent, config, { used: 90000, budget: 192000, ratio: NaN, window: 200000, reserve: 8000 }).text
check('ratio 缺失时算式仍在括号内、不出现悬挂分号',
  /实际输入上限 192,000（= 窗口 200,000 − 输出预留 8,000）$/.test(noRatioFormula.split('\n')[0]) && !/[（；]；|[；][）]/.test(noRatioFormula.split('\n')[0]),
  noRatioFormula.split('\n')[0])
// 三支边缘：无宿主账单、ratio 缺失、取不到窗口。
const noUsageText = renderMap(ctx, agent, config, null).text
check('取不到宿主账单时总量退回自估口径', /插件自估口径/.test(noUsageText.split('\n')[0]), noUsageText.split('\n')[0])
const noRatioText = renderMap(ctx, agent, config, { used: 90000, budget: 192000, ratio: NaN }).text
check('宿主 ratio 缺失/NaN 时不渲染百分比段', /\/ 实际输入上限 192,000$/.test(noRatioText.split('\n')[0]) && !/NaN%|undefined%/.test(noRatioText), noRatioText.split('\n')[0])
const bare = { surface: { nodes }, deriveMessages: () => messages }
const noWindowText = renderMap({ ...ctx, sessions: { get: () => bare } }, agent, config, { used: 50000 }).text
check('取不到窗口时只报两个总量、不渲染实际输入上限', /^上下文 50,000 token（宿主口径）\/ 自估 [\d,]+$/.test(noWindowText.split('\n')[0]), noWindowText.split('\n')[0])
check('地图带区上限数值（L1/L2/L3 三行都在）', /L3/.test(text) && /L2/.test(text) && /L1/.test(text))
check('地图带块表（序号/区/覆盖轮次/token/标题）', /序号?按区各自从 1 起/.test(text) && /覆盖轮次/.test(text), text.slice(0, 400))
check('地图里能看见块的标题', /git 基线与环境事实/.test(text))
// 区上限那一列必须真在，而且超线时要标 ⚠（回归修复：原来只验 /L1|L2|L3/ 字样出现过，
// 把实现改成"上限恒打 —""永不标超限"都照样全绿；而地图是模型决定压不压的唯一依据）。
const pressureRow = (zone) => new RegExp(`${zone}\\s+[\\d,]+（[\\d.]+%）\\s+[\\d,]+\\s+\\d+ token`).test(text)
check('L3/L2/L1 三行都把"已用（占比）区上限 单块上限"四个数写全',
  pressureRow('L3') && pressureRow('L2') && pressureRow('L1'),
  text.split('\n').filter((l) => /^L[123]\s/.test(l)).join(' ⏎ '))
// 2026-11-22 用户指出：L 层百分比必须按各自区上限，不能拿实际输入上限当分母。
// fixture：L1 14 / 区上限 19,200 = 0.1%；旧算法是 14 / 192,000 = 0.0%。
check('L 层百分比按本区上限，不拿实际输入上限当分母',
  /^L1\s+14（0\.1%）\s+19,200\s+5000 token/m.test(text), text.split('\n').filter((l) => /^L1\s/.test(l)).join(' ⏎ '))
const overText = renderMap({ ...ctx, sessions: { get: () => session } }, agent,
  { ...config, budget: { l1: 0.00001, l2: 0.00001, l3: 0.00001 } }, usage).text
check('超线时那一行标「⚠已超设计容量」，没超的默认地图一条都不该有', /^L1\s.*⚠已超设计容量/m.test(overText) && !/⚠已超设计容量/.test(text),
  overText.split('\n').filter((l) => /^L[123]\s/.test(l)).join(' ⏎ '))
check('超限行的百分比同样按本区上限（14 / 2 = 700.0%）',
  /^L1\s+14（700\.0%）\s+2\s+5000 token/m.test(overText), overText.split('\n').filter((l) => /^L1\s/.test(l)).join(' ⏎ '))
check('原文没有区上限，表下说明它按实际输入上限算百分比', /原文没有区上限/.test(text))
check('地图带可压位置段', /可压位置/.test(text))
check('地图带压缩须知段', /压缩须知/.test(text))
const compact = renderMap(ctx, agent, config, usage, false, null, 'root-wake', true).text
check('紧凑地图只给一行占用，不带可压位置/块表（所有成功回执用）',
  /^上下文 /.test(compact) && !compact.includes('\n') && !/可压位置|区域|压缩须知/.test(compact), compact)
const subText = renderMap(ctx, agent, config, usage, true).text
check('子代理地图：须知只印子代理那条（压完继续任务、给结论），不说压缩专用轮',
  !/压缩专用轮/.test(subText) && /子代理的压缩只为腾地方/.test(subText) && /压完继续完成任务，最后一条给结论/.test(subText), subText.split('\n').filter((l) => /压缩须知|子代理/.test(l)).join(' ⏎ '))
// 须知段的三条硬话（2026-11-14 改）：别压没收尾的、75% 到线轮内提醒、增长/区超限轮后收手、级联同批。
check('压缩须知：当前轮与进行中步骤绝对不可压，且不许一压到底',
  /当前轮和还需要的轮绝对不可压/.test(text) && /不要一压到底/.test(text) && /拿不准是否收尾就按没收尾处理/.test(text),
  text.split('\n').filter((l) => /压缩须知|绝对不可压/.test(l)).join(' ⏎ '))
// 2026-11-16：场景相关的须知只印一条（两条并立是"压完继续干活"事故的根因）。
// 默认（scene 缺失）按 plain 给中性的继续句，不再并列互斥分支。
check('压缩须知：默认（无场景）只印继续那条，不并列互斥分支',
  /压完继续当前任务，不要结束本轮/.test(text) && !/轮末叫醒的压缩专用轮/.test(text) && !/75% 到线是轮内提醒/.test(text),
  text.split('\n').filter((l) => /压缩须知|压完/.test(l)).join(' ⏎ '))
const sceneText = (scene, sub = false) => renderMap(ctx, agent, config, usage, sub, null, scene).text
check('root-wake 须知：只印叫醒那条（只压一次、收手），不出现“继续当前任务”',
  /轮末叫醒的压缩专用轮/.test(sceneText('root-wake')) && /本轮只压一次/.test(sceneText('root-wake')) && !/压完继续当前任务/.test(sceneText('root-wake')) && !/75% 到线是轮内提醒/.test(sceneText('root-wake')))
check('root-line 须知：只印到线那条（继续任务）',
  /轮内到线提醒：压完继续当前任务/.test(sceneText('root-line')) && !/轮末叫醒的压缩专用轮/.test(sceneText('root-line')))
check('子代理两种场景的须知同一条（轮首/到线行为一致）',
  sceneText('sub-start') === sceneText('sub-line') && /子代理的压缩只为腾地方/.test(sceneText('sub-start')))
// 用户要求（2026-11-09）：地图不能再给「可写 to=T124–T130」这种可照抄形态——模型会把它整个抄进 to。
// 改成逐项列真能写的轮号，并明确「写哪个号就压到哪个号」。空轮/缺轮不能算进去。
// 用户定稿：压不压看“可预见未来是否还需要”，旧块自身已闭环不等于当前任务不再需要。
check('压缩须知：最大号只是上界，要压就压在可预见未来不再需要的部分',
  /地图列出的最大号只是上界/.test(text) && /要压就压在可预见未来不再需要的部分/.test(text)
    && /自身已经闭环、但正在推进的任务还要用到的，也留着/.test(text)
    && !/要压就压已经完成的部分/.test(text)
    && !/没有理由就写最老的号/.test(text) && !/没有把握就取小的/.test(text) && !/先压一小段/.test(text))
check('地图的 to 写法不再给出可照抄的区间（l0 逐项列轮号，l1/l2 用「可写 to 的序号：1…N」）',
  !/可写 to=T\d+–T\d+/.test(text) && !/可写 to=1–\d+/.test(text))
check('地图给出 l0 的轮号写法', /可写 to 的轮号：T\d+(?:、T\d+)*（|暂不可用/.test(text))
check('地图给出 l1/l2 的块序号写法', /可写 to 的序号：\d+…\d+|可写 to 的序号：\d+（|暂不可用/.test(text))
// 外来块（没有块头）的出身：查不到压缩事务时必须在地图上说明，否则模型只看到"什么都压不动"。
const ckSession = {
  surface: { nodes: [5, 9000] },
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: '宿主压缩留下的摘要' }], source: { kind: 'compact-checkpoint', compactionId: 'c9' } },
  ],
}
const ckText = renderMap({ sessions: { get: () => ckSession }, get: (n) => (n === 'sessionProjections' ? { stateOf: () => ({ turns: [] }) } : null) }, agent, config, usage).text
check('来历不明的检查点已按原文处理：地图说明它不是块、会跟着原文一起被压走', /来历不明的压缩摘要/.test(ckText), ckText.slice(0, 700))
// 压不动时不能再出现「前 N 块」这种半截话：N 该由插件算好，不该让模型猜。
// 不可压时 l1/l2 只写暂不可用；「从…层最老块起压到 to 对应的块」只在可压分支出现。
check('可压位置里不出现「前 N 块」这种没算好的占位说法', !/前 N 块/.test(text), text.slice(0, 600))
check('l1/l2/l3 不可压时只写暂不可用，不叠前缀/冒号',
  /^l1  暂不可用：L1 区不足 2 块/m.test(text) && /^l2  暂不可用：L2 区不足 2 块/m.test(text)
    && /^l3  暂不可用：L3 区为空/m.test(text)
    && !/^l[12]  从 L[12] 层最老块起/m.test(text) && !/^l3  整区（不写 to）：暂不可用/m.test(text), text.slice(0, 700))

// 缺轮必须在地图上说出来：否则模型只看到「最多压到 T1」却不知道为什么，
// 会以为插件坏了（设计约束：准确保上限，但要让模型知道原因）。
const gapCtx = {
  sessions: { get: () => session },
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }, { turn: 4, seq: 60 }] }) }
    : null),
}
const gapText = renderMap(gapCtx, agent, config, usage).text
check('缺轮时地图说明原因（不再只说可写 to=T1）', /缺了/.test(gapText) && /没有自己的边界/.test(gapText), gapText.slice(0, 400))
// 回归修复：缺的轮号要单独列出来并说明写不得，不能让模型照抄主句的区间。
// 这里要让它真的走到"可写 to=T2–T3"那一支，所以原文写长一点（不足 300 token 会走"太小"分支）。
const longNodes = [5, 9000, 50, 60]
const longMessages = [
  { role: 'system', content: [{ type: 'text', text: 'sys' }] },
  { role: 'user', content: [{ type: 'text', text: '〔L1｜T1–T1｜ev 10–10〕早先的摘要' }], source: { kind: 'compact-checkpoint', compactionId: 'c9' } },
  { role: 'user', content: [{ type: 'text', text: '原'.repeat(400) }] },
  { role: 'assistant', content: [{ type: 'text', text: '答'.repeat(400) }] },
]
const longSession = {
  surface: { nodes: longNodes },
  deriveMessages: () => longMessages,
  requestContext: () => ({ contextWindow: 200000 }),
  requestHeader: () => ({ config: { maxTokens: 8000 } }),
}
const longGapCtx = {
  sessions: { get: () => longSession },
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }, { turn: 4, seq: 60 }] }) }
    : null),
}
const longGapText = renderMap(longGapCtx, agent, config, usage).text
check('缺轮时单独列出「写不得」的轮号', /缺的轮号 T3/.test(longGapText) && /写不得/.test(longGapText), longGapText.slice(0, 600))
// 回归修复：可写的 to 不能把缺轮号包进去（之前同一行里既写 T2–T3、又说 T3 写不得）。
// 断言三件事：有可写清单、清单里没有缺轮号、不出现 T2–T2 这种同值区间（回归修复）。
check('可写轮号不含缺轮号（T3 缺 → 上界退到 T2）',
  /可写 to 的轮号：T\d+(?:、T\d+)*（/.test(longGapText) && !/可写 to 的轮号：[^（]*T3/.test(longGapText)
    && !/可写 to 的轮号：T(\d+)…T\1/.test(longGapText),
  longGapText.slice(0, 600))
// 设计约束 裁定：l0 行的括号里要带上取舍口径，别让"可写"看起来像"该压"。
// 断言必须按行钉：光钉短语在整张图里出现过，把它挪到"压缩须知"下面测试照样绿（回归修复）。
{
  const l0Line = longGapText.split('\n').find((l) => l.startsWith('l0')) || ''
  check('l0 行的括号里说明"只压已经收尾的、还在推进的留着"',
    /可写 to 的轮号：T\d+(?:、T\d+)*（[^）]*只压已经收尾、结果已落地的内容；但正在推进任务需要的重要内容，即便自身已经闭环，也需要留下[^）]*）/.test(l0Line),
    l0Line.slice(0, 700))
}

// 空轮（有 turn/start、表层上没有原文）不能出现在“可写 to 的轮号”里。
// 旧写法给一个连续范围 T1…T5，里面夹着空的 T2，模型照抄必被 resolveTurnAnchor 拒。
{
  const shape = [{ turn: 1, n: 2 }, { turn: 2, n: 0 }, { turn: 3, n: 2 }, { turn: 4, n: 2 }, { turn: 5, n: 2 }, { turn: 6, n: 0 }, { turn: 7, n: 2 }]
  const log = []
  const nodes = []
  const msgs = []
  let seq = 1
  for (const { turn, n } of shape) {
    log[seq++] = { type: 'turn/start', data: { turn }, seq: seq - 1 }
    for (let i = 0; i < n; i += 1) {
      const msg = { role: 'user', content: [{ type: 'text', text: '字'.repeat(200) }] }
      log[seq] = { type: 'user/message', data: msg, seq }
      nodes.push(seq)
      msgs.push(msg)
      seq += 1
    }
  }
  const emptyTurnSession = {
    surface: { nodes },
    log,
    deriveMessages: () => msgs.slice(),
    deriveEventMessage: (ev) => (ev && ev.type === 'user/message' ? ev.data : null),
  }
  const emptyTurnCtx = { get: () => null, sessions: { get: () => emptyTurnSession } }
  const emptyTurnText = renderMap(emptyTurnCtx, agent, { ...config, keepTurns: 0 }, usage).text
  const l0Line = emptyTurnText.split('\n').find((l) => l.startsWith('l0 ')) || ''
  check('B4：空轮不出现可写轮号清单里（只列 T1、T3、T4、T5）',
    /可写 to 的轮号：T1、T3、T4、T5（/.test(l0Line) && !/可写 to 的轮号：[^（]*T2/.test(l0Line)
      && !/可写 to 的轮号：[^（]*T6/.test(l0Line), l0Line)
}

// 只有一个可写轮时写单值 `可写 to=T1（`，不能写成 `T1–T1`（回归修复）。
{
  // turn/start 必须自己也占一个表层节点，readZones 才能把它映射成边界（否则整段都是"无主原文"）。
  const oneSession = {
    surface: { nodes: [5, 9, 9000, 60, 100] },
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: '〔轮次标记〕本轮 T1' }] },
      { role: 'user', content: [{ type: 'text', text: '原'.repeat(400) }] },
      { role: 'assistant', content: [{ type: 'text', text: '答'.repeat(400) }] },
      { role: 'user', content: [{ type: 'text', text: '〔轮次标记〕本轮 T2' }] },
    ],
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const oneCtx = {
    sessions: { get: () => oneSession },
    get: (name) => (name === 'sessionProjections'
      // 第 2 轮有 turn/start（所以第 1 轮算已结束），但表层上没有它的原文：
      // 可写范围只剩 T1 一轮，正好走 B6 的「单值」分支。
      ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 100 }] }) }
      : null),
  }
  const oneText = renderMap(oneCtx, agent, config, usage).text
  check('地图正文不许出现工具名（折叠短注会把它带进对话，SPEC L485）', !/compress|context_map/.test(oneText), (oneText.match(/compress|context_map/) || [])[0] || '')
  const keepText = renderMap(oneCtx, agent, { ...config, keepTurns: 2 }, { ...usage, used: 1000, ratio: 1000 / 192000 }).text
  check('F4：keepTurns 把轮次全保住时，原文区仍非空——标记说明行不能跟着消失',
    /暂不可用：keepTurns=2/.test(keepText) && /原文区里每条〔轮次标记〕/.test(keepText), keepText.slice(0, 500))
  check('F4b：不可压时不再建议"把 keepTurns 调小/等轮次多了"（当前轮永远不可压）',
    /当前轮本身永远不可压/.test(keepText) && !/把 keepTurns 调小/.test(keepText) && !/等轮次多了再压/.test(keepText),
    keepText.slice(0, 500))
  check('只有一个可写轮：写单值 `可写 to 的轮号：T1（`，不写 T1–T1',
    /可写 to 的轮号：T1（/.test(oneText) && !/可写 to 的轮号：T1…T1/.test(oneText), oneText.slice(0, 400))
}


// 无主原文：地图必须点出来（回归修复）——首界标之前的消息没有轮号，不说出来模型会以为它不存在。
{
  const um = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
  const orphanSession = {
    surface: { nodes: [1, 3] },
    log: [
      undefined,
      { type: 'user/message', data: um('T1 之前的问题（轮次记录丢了）') },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: um('T2 的问题') },
    ],
    deriveMessages: () => [um('T1 之前的问题（轮次记录丢了）'), um('T2 的问题')],
    deriveEventMessage: (e) => (e && e.data) || null,
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const orphanCtx = { sessions: { get: () => orphanSession }, get: () => null }
  const orphanText = renderMap(orphanCtx, agent, config, usage).text
check('有首界标之前的无主原文时，地图要说出来', /没有轮号的消息/.test(orphanText), orphanText.split('\n').filter((l) => /可写 to|没有轮号/.test(l)).join(' / '))
check('措辞：这句要说「这些内容会被一起压进第一块」（回归修复）', /这些内容会被一起压进第一块/.test(orphanText), orphanText)
check('单条无主原文写成「事件号 1」，不写成 1–1', /事件号 1）/.test(orphanText) && !/事件号 1–1/.test(orphanText), orphanText.split('\n').find((l) => /没有轮号/.test(l)) || '')
check('这句提示只许出现一次（曾因两处拼接写成两遍）', (orphanText.match(/没有轮号的消息/g) || []).length === 1, String((orphanText.match(/没有轮号的消息/g) || []).length))
}


// D1：`turnStarts === null`（投影没挂、日志也没有 turn/start）时，全部原文都没有轮号，
// 那不是"无主原文"，地图不许说"最早的轮次记录丢了"（回归修复）。
{
  const noTurnSession = {
    surface: { nodes: [5, 9000, 60] },
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: '原'.repeat(400) }] },
      { role: 'assistant', content: [{ type: 'text', text: '答'.repeat(400) }] },
    ],
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const noTurnCtx = { sessions: { get: () => noTurnSession }, get: () => null }
  const noTurnText = renderMap(noTurnCtx, agent, config, usage).text
  check('拿不到轮号时不说"最早的轮次记录丢了"', !/没有轮号的消息/.test(noTurnText), noTurnText.slice(0, 400))
  check('拿不到轮号时仍要说明判不了轮', /拿不到轮号/.test(noTurnText), noTurnText.slice(0, 400))
}

// 成本闸门（用户 2026-11-05 第 2 条）：两层都是小块的 L1 只有"第一块能压"，
// 而第一块 116 token 盖不住改写开销——地图必须写清原因，不能再给一个照做必被拒的 to。
{
  const nodes = [1, 2, 3]
  const mkBlock = (i) => ({
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [{ type: 'text', text: `〔L1｜T${i * 2 + 1}–T${i * 2 + 2}｜ev ${10 + i}–${20 + i}〕块${i + 1}\n` + '摘'.repeat(110) }],
  })
  const msgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, mkBlock(0), mkBlock(1)]
  const tinySession = {
    surface: { nodes },
    deriveMessages: () => msgs,
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const tinyCtx = {
    sessions: { get: () => tinySession },
    get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) } : null),
  }
  const tinyText = renderMap(tinyCtx, agent, config, usage).text
  const l1Line = (tinyText.split('\n').find((line) => line.startsWith('l1 ')) || '')
  check('L1 只有小块时地图写清"盖不住改写开销"', /盖不住一块的最小产物成本/.test(l1Line), l1Line)
  check('L1 只有小块时不再给出可写 to', !/可写 to 的序号/.test(l1Line), l1Line)
  // B3：拼装地板 139 并不是“真能写”的下限——非空的 title/summary 至少再占 2 token，
  // 且收益校验要求压后严格小于被压段。地图不能在 139/140 时把 to=1 写成可写。
  {
    const W = (n, ch = '原') => ch.repeat(n)
    const build = (n) => {
      const log = []
      const ns = []
      const ms = []
      let s = 1
      log[s++] = { type: 'turn/start', data: { turn: 1 }, seq: 1 }
      let m = { role: 'user', content: [{ type: 'text', text: W(60) }] }
      log[s] = { type: 'user/message', data: m, seq: s++ }; ns.push(s - 1); ms.push(m)
      log[s++] = { type: 'turn/start', data: { turn: 2 }, seq: s - 1 }
      m = { role: 'user', content: [{ type: 'text', text: W(410) }] }
      log[s] = { type: 'user/message', data: m, seq: s++ }; ns.push(s - 1); ms.push(m)
      m = { role: 'user', content: [{ type: 'text', text: W(410) }] }
      log[s] = { type: 'user/message', data: m, seq: s++ }; ns.push(s - 1); ms.push(m)
      const text1 = `〔L1｜T1｜ev 2–2〕甲\nhead\n\n<compacted-summary>${W(n)}</compacted-summary>`
      m = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'x1' }, content: [{ type: 'text', text: text1 }] }
      log[s] = { type: 'user/message', data: m, seq: s++ }; ns.push(s - 1); ms.push(m)
      m = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'x2' }, content: [{ type: 'text', text: '〔L1｜T1｜ev 2–2〕乙\nhead\n\n<compacted-summary>' + '长'.repeat(100) + '</compacted-summary>' }] }
      log[s] = { type: 'user/message', data: m, seq: s++ }; ns.push(s - 1); ms.push(m)
      const ss = {
        surface: { nodes: ns },
        log,
        deriveMessages: () => ms.slice(),
        deriveEventMessage: (ev) => (ev && ev.type === 'user/message' ? ev.data : null),
      }
      return { ss, cost: messageTokens({ content: [{ type: 'text', text: text1 }] }) }
    }
    let atFloor = null
    let writable = null
    for (let n = 100; n < 400 && (!atFloor || !writable); n += 1) {
      const built = build(n)
      if (built.cost === 139 && !atFloor) atFloor = built
      if (built.cost === 141 && !writable) writable = built
    }
    const lineOf = (built) => {
      const c = { sessions: { get: () => built.ss }, get: () => null }
      return (renderMap(c, agent, { ...config, keepTurns: 0 }, usage).text.split('\n').find((l) => l.startsWith('l1 ')) || '')
    }
    check('B3：首块正好 139（拼装地板）时地图不把 to=1 写成可写',
      !!atFloor && /^l1\s+暂不可用/.test(lineOf(atFloor)) && !/可写 to/.test(lineOf(atFloor)), atFloor ? lineOf(atFloor) : 'no 139 fixture')
    check('B3：首块 141（带非空标题/摘要真能压）时才列 to=1',
      !!writable && /可写 to 的序号：1/.test(lineOf(writable)), writable ? lineOf(writable) : 'no 141 fixture')
  }
  // 可压时必须把摘要正文上限、摘要+标题预算和差额公式写出来（设计意图回归修复 的预算口径）。
  {
    const bigNodes = [1, 2, 3]
    const bigBlock = (i) => ({
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: `〔L1｜T${i * 2 + 1}–T${i * 2 + 2}｜ev ${10 + i}–${20 + i}〕块${i + 1}\n` + '摘'.repeat(300) }],
    })
    const bigMsgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, bigBlock(0), bigBlock(1)]
    const bigSession = { surface: { nodes: bigNodes }, deriveMessages: () => bigMsgs, requestContext: () => ({ contextWindow: 200000 }), requestHeader: () => ({ config: { maxTokens: 8000 } }) }
    const bigCtx = { sessions: { get: () => bigSession }, get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) } : null) }
    const bigLine = (renderMap(bigCtx, agent, config, usage).text.split('\n').find((line) => line.startsWith('l1 ')) || '')
    check('L1 可压时同时写出正文上限与"摘要+标题合计不超过 N token"',
      /可压段合计 \d+ token，摘要正文不超过 2000（L2 单块上限），摘要\+标题合计不超过 \d+ token 才过收益校验（= 实际压到的块合计 − 139）/.test(bigLine), bigLine)
  }
  // 收益预算超过产物层单块上限时，必须把上限也写出来：压 l1 的产物是 L2 块、上限 2000，
  // 只写"≤ 5406"会给出一个模型根本写不出来的数（2026-11-09 用户问"会不会诱导一压到底"时核出）。
  {
    const hugeBlock = (i) => ({
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: `〔L1｜T${i * 2 + 1}–T${i * 2 + 2}｜ev ${10 + i}–${20 + i}〕块${i + 1}\n` + '摘'.repeat(2000) }],
    })
    const hugeMsgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, hugeBlock(0), hugeBlock(1), hugeBlock(2)]
    const hugeSession = { surface: { nodes: [1, 2, 3, 4] }, deriveMessages: () => hugeMsgs, requestContext: () => ({ contextWindow: 200000 }), requestHeader: () => ({ config: { maxTokens: 8000 } }) }
    const hugeCtx = { sessions: { get: () => hugeSession }, get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) } : null) }
    const hugeLine = (renderMap(hugeCtx, agent, config, usage).text.split('\n').find((line) => line.startsWith('l1 ')) || '')
    check('收益预算超过产物层上限时，地图仍把单块上限与差额公式写出来',
      /摘要正文不超过 2000（L2 单块上限）/.test(hugeLine) && /摘要\+标题合计不超过 \d+ token 才过收益校验（= 实际压到的块合计 − 139）/.test(hugeLine)
        && /选更短的 to 时按此式重算/.test(hugeLine), hugeLine)
  }
  // 首块很大时仍统一给出产物层上限与差额公式（不再单独列 to=1 的预算）。
  {
    const bigFirst = (i, n) => ({
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: `〔L1｜T${i * 2 + 1}–T${i * 2 + 2}｜ev ${10 + i}–${20 + i}〕块${i + 1}\n` + '摘'.repeat(n) }],
    })
    const msgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, bigFirst(0, 4200), bigFirst(1, 200), bigFirst(2, 100)]
    const session = { surface: { nodes: [1, 2, 3, 4] }, deriveMessages: () => msgs, requestContext: () => ({ contextWindow: 200000 }), requestHeader: () => ({ config: { maxTokens: 8000 } }) }
    const ctx = { sessions: { get: () => session }, get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) } : null) }
    const line = (renderMap(ctx, agent, config, usage).text.split('\n').find((l) => l.startsWith('l1 ')) || '')
    check('首块很大时仍统一写产物层上限与差额公式，不再单列 to=1 的成本句',
      /可写 to 的序号：1…2/.test(line) && /摘要正文不超过 2000（L2 单块上限）/.test(line)
        && /摘要\+标题合计不超过 \d+ token 才过收益校验（= 实际压到的块合计 − 139）/.test(line)
        && !/to=1 只并最老的一块/.test(line), line)
  }
}

// 只有 2 块、首块够改写开销：可写序号只有一个（1），不能渲染成「1…1」（回归修复）。
{
  const msgs = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔L1｜T1–T2｜ev 3–4〕块1\n' + '摘'.repeat(400) }] },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔L1｜T3–T4｜ev 5–6〕块2\n' + '摘'.repeat(400) }] },
  ]
  const sess = { surface: { nodes: [1, 2, 3] }, deriveMessages: () => msgs, requestContext: () => ({ contextWindow: 200000 }), requestHeader: () => ({ config: { maxTokens: 8000 } }) }
  const c = { sessions: { get: () => sess }, get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) } : null) }
  const line = (renderMap(c, agent, config, usage).text.split('\n').find((l) => l.startsWith('l1 ')) || '')
  check('只有 2 块时可写序号写单值 1，不写 1…1，也不重复 to=1 或 1–1 块',
    /可写 to 的序号：1（该区共 2 块/.test(line) && !/1…1/.test(line) && !/to=1/.test(line)
      && !/1–1 块/.test(line) && !/选更短的 to/.test(line), line)
}

// 只有 2 块且首块不够地板时：必须走"暂不可用"，绝不能拼出 `to=2–1`（回归修复）。
{
  const nodes = [1, 2]
  const msgs = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔L1｜T1–T1｜ev 3–3〕小块\n' + '摘'.repeat(90) }] },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔L1｜T2–T2｜ev 4–4〕大块\n' + '摘'.repeat(400) }] },
  ]
  const sess = { surface: { nodes }, deriveMessages: () => msgs, requestContext: () => ({ contextWindow: 200000 }), requestHeader: () => ({ config: { maxTokens: 8000 } }) }
  const c = { sessions: { get: () => sess }, get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) } : null) }
  const line = (renderMap(c, agent, config, usage).text.split('\n').find((l) => l.startsWith('l1 ')) || '')
  check('两块且首块不够地板时不拼出 to=2–1', !/to=2–1/.test(line), line)
}

// 首块单独不够改写开销时：表头不能再写「可写 to=1–N」（回归修复实测 97/166/116）。
{
  const sizes = [97, 166, 116]
  const nodes = [4, 1, 2, 3]
  const msgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }].concat(sizes.map((n, i) => ({
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [{ type: 'text', text: `〔L1｜T${i + 1}–T${i + 1}｜ev ${10 + i}–${20 + i}〕块${i + 1}\n` + '摘'.repeat(n) }],
  })))
  const sess = { surface: { nodes }, deriveMessages: () => msgs, requestContext: () => ({ contextWindow: 200000 }), requestHeader: () => ({ config: { maxTokens: 8000 } }) }
  const c = { sessions: { get: () => sess }, get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }, { turn: 3, seq: 99 }] }) } : null) }
  const line = (renderMap(c, agent, config, usage).text.split('\n').find((l) => l.startsWith('l1 ')) || '')
  check('首块不够开销时表头写「可写 to 的序号：2」而不是 1…2', /可写 to 的序号：2（to=1 单独不可行）/.test(line) && !/2…2/.test(line), line)
  check('首块不够开销时不再补 to=1 的成本句，仍给实际段的差额公式',
    !/to=1 只并最老的一块/.test(line) && /实际压到的块合计 − 139/.test(line), line)
}

// l1/l2 共用一套事实模板，l3 只报整区预算。此前夹具只有 L1，L2/L3 的行文与
// “摘要正文不超过 …（L3 单块上限）”之前没有直接断言，这次一并钉住。
{
  const mk = (tier, i) => ({
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [{ type: 'text', text: `〔${tier}｜T${i + 1}–T${i + 1}｜ev ${10 + i}–${20 + i}〕${tier} 块${i + 1}\n` + '摘'.repeat(400) }],
  })
  const renderTier = (tier, count, cfg = config) => {
    const nodes = Array.from({ length: count + 1 }, (_, i) => 10 + i * 10)
    const msgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] },
      ...Array.from({ length: count }, (_, i) => mk(tier, i))]
    const sess = {
      surface: { nodes },
      deriveMessages: () => msgs,
      requestContext: () => ({ contextWindow: 200000 }),
      requestHeader: () => ({ config: { maxTokens: 8000 } }),
    }
    const c = { sessions: { get: () => sess }, get: () => null }
    return renderMap(c, agent, cfg, usage).text
  }

  const l2Line = (renderTier('L2', 2).split('\n').find((line) => line.startsWith('l2 ')) || '')
  const l2Facts = l2Line.match(/可压段合计 (\d+) token，摘要正文不超过 5000（L3 单块上限），摘要\+标题合计不超过 (\d+) token 才过收益校验（= 实际压到的块合计 − 139）/)
  check('L2 用同一事实模板：从 L2 层最老块到 to，范围、正文上限与差额公式齐全，不列两端例',
    /^l2  从 L2 层最老块起压到 to 对应的块为止 -> 可写 to 的序号：1（该区共 2 块；to 只写一个序号、别写成区间）。/.test(l2Line)
      && !!l2Facts && Number(l2Facts[2]) === Number(l2Facts[1]) - 139
      && !/to=1|产物是新的 L3 块|1 最老|最后一块不能压|选更短的 to/.test(l2Line), l2Line)

  // 差额公式的 floor 必须来自 productFloor(key, config)：关掉会话搜索要求后 l1 地板从 139 变 129。
  const noQueryL1 = (renderTier('L1', 2, { ...config, requireSessionQuery: false }).split('\n').find((line) => line.startsWith('l1 ')) || '')
  const noQueryFacts = noQueryL1.match(/可压段合计 (\d+) token，摘要正文不超过 2000（L2 单块上限），摘要\+标题合计不超过 (\d+) token 才过收益校验（= 实际压到的块合计 − (\d+)）/)
  check('差额公式的地板动态取 productFloor（requireSessionQuery=false 时为 129）',
    !!noQueryFacts && Number(noQueryFacts[3]) === 129 && Number(noQueryFacts[2]) === Number(noQueryFacts[1]) - 129, noQueryL1)

  const l3Line = (renderTier('L3', 2).split('\n').find((line) => line.startsWith('l3 ')) || '')
  const l3Facts = l3Line.match(/^l3  整区（不写 to）：现在有 2 块，可压。可压段合计 (\d+) token，摘要正文不超过 5000（L3 单块上限），摘要\+标题合计不超过 (\d+) token 才过收益校验。$/)
  check('L3 可压行只报整区合计、L3 上限与预算（预算 = 合计 − 141），不再复述“压成一块”',
    !!l3Facts && Number(l3Facts[2]) === Number(l3Facts[1]) - 141 && !/把整个 L3 区压成一块/.test(l3Line), l3Line)
}

// l0 最早一轮自己不到 240（提醒门槛）时，仍给近端事实并走同一条“写到上限…”最大号句。
{
  const lowMsgs = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'T1 短问题' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T1 短回答' }] },
    { role: 'user', content: [{ type: 'text', text: 'T2 长问题 ' + '原'.repeat(500) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T2 长回答 ' + '答'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'T3 当前轮' }] },
  ]
  const lowSession = {
    surface: { nodes: [5, 10, 11, 20, 21, 30] },
    deriveMessages: () => lowMsgs,
    requestContext: () => ({ contextWindow: 100000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const lowCtx = {
    sessions: { get: () => lowSession },
    get: (name) => (name === 'sessionProjections'
      ? { stateOf: () => ({ turns: [{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }] }) }
      : null),
  }
  const lowLine = (renderMap(lowCtx, agent, config, usage).text.split('\n').find((l) => /^l0/.test(l)) || '')
  check('l0 最早一轮低于提醒门槛时仍写近端事实，最大号句与正常分支相同',
    /最早那一轮（T1）单独是 \d+ token（240 是整段的叫醒门槛，不管单轮；能不能压要看地板 153）；写到上限 T2 的后果是将压完整段（合计 \d+ token），细节只留在摘要里/.test(lowLine), lowLine)
}

// 240 是提醒门槛，不是压不动的硬边界：地图不能说「压完不会比原样更小」。
{
  const msgs = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'T1 的话' + '字'.repeat(200) }] },
    { role: 'user', content: [{ type: 'text', text: 'T2 的话' }] },
  ]
  const sess = { surface: { nodes: [5, 6, 7] }, deriveMessages: () => msgs, requestContext: () => ({ contextWindow: 200000 }), requestHeader: () => ({ config: { maxTokens: 8000 } }) }
  const c = { sessions: { get: () => sess }, get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 6 }, { turn: 2, seq: 7 }] }) } : null) }
  const line = (renderMap(c, agent, config, usage).text.split('\n').find((l) => l.startsWith('l0 ')) || '')
  check('l0 走叫醒门槛口径：说「门槛」而不是断言「压完不会更小」', /叫醒门槛/.test(line) && !/压完不会比原样更小/.test(line), line)
}

// 2026-11-12 用户 E 待办：地图必须与运行时 keepTurns 同源——占用达到总长线（triggerPct，默认 75%）时，
// 最近几轮进入可压范围，并在原文区上方说明这是临时降 0、不是配置被改。
{
  const autoMsgs = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'T1 的问题 ' + '原'.repeat(500) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T1 的回答 ' + '答'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'T2 的问题 ' + '原'.repeat(500) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T2 的回答 ' + '答'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'T3 当前轮' }] },
  ]
  const autoSession = {
    surface: { nodes: [5, 10, 11, 20, 21, 30] },
    deriveMessages: () => autoMsgs,
    requestContext: () => ({ contextWindow: 100000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const autoCtx = {
    sessions: { get: () => autoSession },
    get: (name) => (name === 'sessionProjections'
      ? { stateOf: () => ({ turns: [{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }] }) }
      : null),
  }
  const autoCfg = { ...config, keepTurns: 2 }
  const underUsage = { used: 10000, ratio: 10000 / 92000, budget: 92000 }
  const underText = renderMap(autoCtx, agent, autoCfg, underUsage).text
  // 正常有可压区间时走 kept 分支；五类场景共用同一条 l0 行，都要说“受保护”。
  const wideCtx = {
    ...autoCtx,
    get: (name) => (name === 'sessionProjections'
      ? { stateOf: () => ({ turns: [1, 2, 3, 4, 5].map((turn) => ({ turn, seq: turn * 10 })) }) }
      : null),
  }
  const sceneTexts = ['root-wake', 'root-line', 'sub-line', 'sub-start', 'plain'].map((scene) =>
    renderMap(wideCtx, agent, autoCfg, underUsage, scene.startsWith('sub'), null, scene).text)
  check('五类场景的可压分支都写“最后 2 轮受保护，不在可选范围内”；全保住分支保持原句',
    sceneTexts.every((t) => /可写 to 的轮号：T1/.test(t) &&
      /最后 2 轮受保护，不在可选范围内/.test(t) && !/最后 2 轮要留着/.test(t)) &&
      /暂不可用：keepTurns=2/.test(underText) && !/最后 2 轮受保护/.test(underText) &&
      /保护范围前移/.test(underText) && !/保护圈/.test(underText),
    sceneTexts.map((t) => t.split('\n').filter((l) => /^l0/.test(l)).join('\n')).join(' ⏎ ') +
      ' ⏎ [under] ' + underText.split('\n').filter((l) => /^l0/.test(l)).join('\n'))
  const overText = renderMap(autoCtx, agent, autoCfg, { used: 93000, ratio: 93000 / 92000, budget: 92000 }).text
  check('占用达到总长线：地图说明 keepTurns 临时按 0 生效',
    /keepTurns 本步按 0 生效/.test(overText) && /已达到总长线 75%/.test(overText) && /配置是 2/.test(overText), overText.slice(0, 900))
  check('自动降 0 后最近已结束轮进入可写范围（当前轮仍不出现）',
    /可写 to 的轮号：T1、T2（/.test(overText) && !/可写 to 的轮号：[^（]*T3/.test(overText), overText.split('\n').filter((l) => /^l0/.test(l)).join('\n'))
  check('l0 最大号只讲后果：写到上限会把整段压完整，保留两端成本事实',
    /T1 单独是 \d+ token；写到上限 T2 的后果是将压完整段（合计 \d+ token），细节只留在摘要里/.test(overText), overText.split('\n').find((l) => /^l0/.test(l)) || '')
  check('运行时覆盖不写回配置', autoCfg.keepTurns === 2)
  const ratioOnly = renderMap(autoCtx, agent, autoCfg, { ratio: 0.8 }).text
  check('只有 ratio 没有 used/budget 时，降 0 说明不渲染占位 em dash',
    /keepTurns 本步按 0 生效/.test(ratioOnly) && !/当前占用 — token|实际输入上限 —/.test(ratioOnly), ratioOnly.slice(0, 900))
}

// 2026-12-21：空节点说明必须跟映射状态一致。exact 时可以说“区间扫到时直接跳过”；
// ambiguous 时不能先说“不影响”再整批拒绝；映射失败、数量不等、没有块时只能如实说
// “暂按原文处理、按整轮边界判断”。节点 0 的空保护头也不能被说成区间里被跳过。
{
  const sysMessage = { role: 'system', content: [{ type: 'text', text: 'sys' }] }
  const blockMessage = (title, ev) => ({
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: `c-${ev}` },
    content: [{ type: 'text', text: `〔L1｜T1–T1｜ev ${ev}–${ev}〕${title}` }],
  })
  const emptySystem = { role: 'system', content: [] }
  const log = []
  log[1] = { type: 'system/message', data: sysMessage }
  log[2] = { type: 'user/message', data: blockMessage('一', 100) }
  log[3] = { type: 'system/message', data: emptySystem }
  log[4] = { type: 'user/message', data: blockMessage('二', 200) }
  const deriveEventMessage = (e) => {
    if (!e) return null
    if (e.type === 'system/message') return e.data && e.data.content && e.data.content.length ? e.data : null
    return e.data || null
  }
  const exactSession = {
    surface: { nodes: [1, 2, 3, 4] },
    log,
    deriveMessages: () => [log[1].data, log[2].data, log[4].data],
    deriveEventMessage,
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const exactCtx = { sessions: { get: () => exactSession }, get: () => null }
  const exactText = renderMap(exactCtx, agent, config, usage).text
  check('地图 exact 对齐：空节点说明为“区间扫到时直接跳过、不影响压缩”',
    /注意 表层 4 个节点里有 1 个空节点/.test(exactText)
      && /它们不占任何一层，区间扫到时直接跳过，不影响压缩/.test(exactText)
      && !/暂按原文处理/.test(exactText) && !/表头节点/.test(exactText), exactText.slice(0, 800))

  const ambiguousSession = {
    surface: exactSession.surface,
    log,
    deriveMessages: exactSession.deriveMessages,
    requestContext: exactSession.requestContext,
    requestHeader: exactSession.requestHeader,
  }
  const ambiguousText = renderMap({ sessions: { get: () => ambiguousSession }, get: () => null }, agent, config, usage).text
  check('地图 ambiguous：不印“空节点会被跳过、不影响压缩”，只印整批拒绝',
    /这张地图只供查看/.test(ambiguousText) && !/区间扫到时直接跳过/.test(ambiguousText)
      && !/1 个空节点/.test(ambiguousText), ambiguousText.slice(0, 700))

  const rawMessage = { role: 'user', content: [{ type: 'text', text: '一条真实原文' }] }
  const degradedLog = []
  degradedLog[1] = { type: 'system/message', data: sysMessage }
  degradedLog[2] = { type: 'user/message', data: rawMessage }
  degradedLog[3] = { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '答' }] } } }
  const degradedSession = {
    surface: { nodes: [1, 2, 3] },
    log: degradedLog,
    deriveMessages: () => [sysMessage, rawMessage],
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const degradedText = renderMap({ sessions: { get: () => degradedSession }, get: () => null }, agent, config, usage).text
  check('地图退化路径：不承诺空节点会被跳过，明说暂按原文、按整轮边界判断',
    /表层 3 个节点、消息只有 2 条/.test(degradedText)
      && /没有可用的逐节点投影/.test(degradedText)
      && /条数对不上/.test(degradedText)
      && /暂按原文处理/.test(degradedText)
      && /只能按整轮边界判断/.test(degradedText)
      && !/区间扫到时直接跳过/.test(degradedText), degradedText.slice(0, 800))

  // 退化路径里 messageFor 的 null 是“量不出来”，不是“空节点 0 成本”：地图不能把
  // 一大段原文说成“低于叫醒门槛”。有轮次可压（T1 已结束）时走成本分支。
  const bigRaw = { role: 'user', content: [{ type: 'text', text: '字'.repeat(3000) }] }
  const bigAnswer = { role: 'assistant', content: [{ type: 'text', text: '字'.repeat(3000) }] }
  const degradedCostLog = []
  degradedCostLog[3] = { seq: 3, type: 'turn/start', data: { turn: 1 } }
  degradedCostLog[5] = { seq: 5, type: 'system/message', data: { message: sysMessage } }
  degradedCostLog[10] = { seq: 10, type: 'user/message', data: bigRaw }
  degradedCostLog[20] = { seq: 20, type: 'assistant/message', data: { message: bigAnswer } }
  degradedCostLog[25] = { seq: 25, type: 'turn/start', data: { turn: 2 } }
  degradedCostLog[30] = { seq: 30, type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }
  const degradedCostSession = {
    surface: { nodes: [5, 10, 20, 30] },
    log: degradedCostLog,
    deriveMessages: () => [sysMessage, bigRaw, bigAnswer],
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const degradedCostText = renderMap({ sessions: { get: () => degradedCostSession }, get: () => null }, agent, config, usage).text
  check('地图退化路径：l0 成本说“量不出来”，不说“低于叫醒门槛”',
    /成本量不出来/.test(degradedCostText) && !/低于叫醒门槛/.test(degradedCostText),
    degradedCostText.split('\n').filter((l) => /^l0/.test(l)).join('\n'))

  const headLog = []
  headLog[1] = { type: 'system/message', data: emptySystem }
  headLog[2] = log[2]
  headLog[3] = log[4]
  const headSession = {
    surface: { nodes: [1, 2, 3] },
    log: headLog,
    deriveMessages: () => [log[2].data, log[4].data],
    deriveEventMessage,
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const headText = renderMap({ sessions: { get: () => headSession }, get: () => null }, agent, config, usage).text
  check('节点 0 空保护头计入节点/消息差，但单独说明按保护头处理',
    /注意 表层 3 个节点里有 1 个空节点/.test(headText)
      && /其中 1 个是表头节点，按保护头处理/.test(headText), headText.slice(0, 800))
}

// 2026-12-29：最小可压占比是硬门槛；地图必须同时给出本层实际占比/是否达线，
// 并在总占用到线时说明门槛按 0 生效（不写回配置）。
{
  const l1Block = (i) => ({
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [{ type: 'text', text: `〔L1｜T${i * 2 + 1}–T${i * 2 + 2}｜ev ${10 + i}–${20 + i}〕块${i + 1}\n` + '摘'.repeat(500) }],
  })
  const msgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, l1Block(0), l1Block(1)]
  const sess = {
    surface: { nodes: [1, 2, 3] },
    deriveMessages: () => msgs,
    requestContext: () => ({ contextWindow: 200000 }),
    requestHeader: () => ({ config: { maxTokens: 8000 } }),
  }
  const c = { sessions: { get: () => sess }, get: () => null }
  const thresholdCfg = { ...config, minCompressPct: { l1: 45, l2: 45, l3: 45 } }
  const defaultCfg = { ...config }
  delete defaultCfg.minCompressPct
  const defaultText = renderMap(c, agent, defaultCfg, usage).text
  check('未显式配置 minCompressPct 时按默认 45 展示三层',
    /最小可压占比：L1 45%（本层实际 [\d.]+%，未达）；L2 45%（本层实际 [\d.]+%，未达）；L3 45%（本层实际 [\d.]+%，未达）/.test(defaultText),
    defaultText.slice(0, 1200))
  const below = renderMap(c, agent, thresholdCfg, usage).text
  check('地图写出每层最小可压占比与实际占比/未达状态',
    /最小可压占比：L1 45%（本层实际 [\d.]+%，未达）/.test(below)
      && /低于门槛的层本步按没有可压块处理/.test(below)
      && /原文（L0）不受这个门槛影响/.test(below), below.slice(0, 1200))
  check('低于阈值时该层可压位置不列 to，并写明原因',
    /^l1\s+暂不可用：本层当前自估占本区上限 [\d.]+%，低于最小可压占比 45%；本步按没有可压块处理/m.test(below)
      && !/^l1\s+.*可写 to/m.test(below), (below.match(/^l1 .*$/m) || [''])[0])

  const lineCfg = { ...thresholdCfg, keepTurns: 0 }
  const lineUsage = { used: 144000, ratio: 0.75, budget: 192000 }
  const atLine = renderMap(c, agent, lineCfg, lineUsage).text
  check('到总长线时地图说明最小可压占比本步按 0 生效',
    /注意 最小可压占比本步按 0 生效：/.test(atLine) && /配置为 L1 45% \/ L2 45% \/ L3 45%/.test(atLine),
    atLine.slice(0, 1200))
  check('到总长线时即使 keepTurns 配置为 0，门槛仍被解除并列出可写 to',
    /^l1\s+从 L1 层最老块起压到 to 对应的块为止 -> 可写 to 的序号/m.test(atLine), (atLine.match(/^l1 .*$/m) || [''])[0])
  check('三层阈值都为 0 时地图不出现最小可压占比提示',
    !renderMap(c, agent, config, usage).text.includes('最小可压占比'))

  const decimalCfg = { ...thresholdCfg, minCompressPct: { l1: 45.55, l2: 45.55, l3: 45.55 } }
  const decimalText = renderMap(c, agent, decimalCfg, usage).text
  check('配置的阈值按原值展示：地图不把 45.55 取整成 45.6',
    /最小可压占比：L1 45\.55%（本层实际 [\d.]+%，未达）/.test(decimalText)
      && /低于最小可压占比 45\.55%；本步按没有可压块处理/.test(decimalText), decimalText.slice(0, 1200))

  const zeroCapCfg = { ...thresholdCfg, budget: { ...thresholdCfg.budget, l1: 0 } }
  const zeroCapText = renderMap(c, agent, zeroCapCfg, usage).text
  check('预算上限为 0 时明确写上限为 0，不冒充取不到上限',
    /L1 45%（本层预算上限为 0，无法计算占比；本步不按门槛拦截）/.test(zeroCapText)
      && !/L1 45%（无法判断：取不到本层上限）/.test(zeroCapText), zeroCapText.slice(0, 1200))
}

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}

console.log(`map 断言测试全部通过（${total} 项）`)
