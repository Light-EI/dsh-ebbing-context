// 区块划分与锚点解析的断言测试（失败以非零退出码结束）。
// 跑法：node plugin/test/blocks.test.mjs
import { PRODUCT_FLOOR, canCompressZone, costOfMessage, isTurnBoundaryPair, keepTurnsState, l0CostOf, lastCompressibleTurn, minimumCompressibleCost, minCompressState, parseHeader, projectionValueOf, readZones, resolveTurnAnchor, resolveZoneIndex, routeOf, productFloor, turnBounds, worthCompressing, writableTurns, writableTo, zoneOrderFault, zoneRangeCost } from '../lib/blocks.js'

let failed = 0
let total = 0
const check = (name, cond, detail) => {
  total++
  if (cond) return
  console.error(`FAIL ${name}${detail ? ' :: ' + detail : ''}`)
  failed++
}

// 造一个"宿主原位替换过"的表层：
//   下标 0 系统提示（seq 5）
//   第 1 轮的 turn/start 事件号是 9（只进日志，不是表层节点）；下标 1 是它的 user 消息（seq 10）
//   下标 2 第 1 轮的工具结果——被 pruner 原位替换过，事件号变成 100（比第 2 轮轮首还大）
//   下标 3 第 2 轮的 user 消息（seq 50，轮首）
//   下标 4 第 2 轮的 assistant 消息（seq 60）
const nodes = [5, 10, 100, 50, 60]
const messages = [
  { role: 'system', content: [{ type: 'text', text: 'sys' }] },
  { role: 'user', content: [{ type: 'text', text: 'T1 的问题' }] },
  { role: 'tool', content: [{ type: 'text', text: '被剪过的工具结果' }], sourceEventSeqs: [100] },
  { role: 'user', content: [{ type: 'text', text: 'T2 的问题' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'T2 的回答' }] },
]
const session = { surface: { nodes }, deriveMessages: () => messages }
const ctx = {
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) }
    : null),
}

// 0.3.0-alpha.1 把投影读口从 snapshot() 改名为 getProjections()；旧名与
// stateOf(session,key) 都还在。这里钉住“新名优先、旧名兜底、弃用读口最后”。
{
  const calls = []
  const alpha1 = {
    sessionProjections: {
      getProjections: (_session, keys) => {
        calls.push(keys)
        return { values: { contextPressure: { contextWindow: 111 } } }
      },
      snapshot: () => { throw new Error('旧名不应先被调用') },
      stateOf: () => { throw new Error('弃用读口不应先被调用') },
    },
  }
  const used = projectionValueOf(alpha1, {}, 'contextPressure')
  const fallback = projectionValueOf({
    sessionProjections: {
      getProjections: () => { throw new Error('新读口瞬态失败') },
      stateOf: () => ({ pressureTokens: 7 }),
    },
  }, {}, 'contextPressure')
  const missing = projectionValueOf({
    sessionProjections: {
      getProjections: () => ({ values: {} }),
      stateOf: () => ({ contextWindow: 9 }),
    },
  }, {}, 'contextPressure')
  const directThrow = projectionValueOf({
    get: () => { throw new Error('ctx.get 不可用') },
    get sessionProjections() { throw new Error('直接属性不可用') },
  }, {}, 'contextPressure')
  check('alpha.1 投影读口 getProjections 优先，缺 key/抛错退 stateOf，取服务失败返回 null',
    used && used.contextWindow === 111 && calls.length === 1 && calls[0][0] === 'contextPressure'
      && fallback && fallback.pressureTokens === 7
      && missing && missing.contextWindow === 9
      && directThrow === null,
    JSON.stringify({ used, calls, fallback, missing, directThrow }))
}
{
  const alpha4 = {
    get: (name) => (name === 'sessionProjections'
      ? {
          // alpha.4 的 snapshot 也给 wire view：turnOutline 的 view 是数组。
          snapshot: () => ({ values: { turnOutline: [{ turn: 1, seq: 9 }] } }),
          stateOf: () => { throw new Error('有 snapshot 时不应走弃用读口') },
        }
      : null),
  }
  const used = projectionValueOf(alpha4, {}, 'turnOutline')
  check('alpha.4 投影旧名 snapshot 兜底，且服务经 ctx.get 也能取到',
    Array.isArray(used) && used[0] && used[0].turn === 1, JSON.stringify(used))
}
{
  const old = { sessionProjections: { stateOf: () => ({ pressureTokens: 42 }) } }
  const used = projectionValueOf(old, {}, 'contextPressure')
  check('更老宿主只剩 stateOf 时仍可读', used && used.pressureTokens === 42, JSON.stringify(used))
}

const zones = readZones(ctx, session)
{
  // 端到端钉住 alpha.1 的 wire view 形状：getProjections.values.turnOutline
  // 是 [{turn,seq}] 数组，不是 { turns: [...] }。readTurnStarts 必须两种都收。
  const wireCtx = {
    get: (name) => (name === 'sessionProjections'
      ? { getProjections: () => ({ values: { turnOutline: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] } }) }
      : null),
  }
  const wireZones = readZones(wireCtx, session)
  check('alpha.1 turnOutline 的 wire view 数组能被 readTurnStarts 读回',
    Array.isArray(wireZones.turnStarts) && wireZones.turnStarts.length === 2
      && wireZones.turnStarts[0].turn === 1 && wireZones.turnStarts[1].turn === 2,
    JSON.stringify(wireZones.turnStarts))
}
const pruned = zones.zones.l0.find((n) => n.seq === 100)
check('被替换过的工具结果算第 1 轮（按表层位置，不按事件号）', pruned && pruned.turn === 1, pruned ? `实际 turn=${pruned.turn}` : '没找到该节点')

const anchor = resolveTurnAnchor(zones, 'T1')
check('T1 锚点落在那一轮最后仍在表层的节点上', anchor.ok && anchor.seq === 100, JSON.stringify(anchor))

const t2 = resolveTurnAnchor(zones, 'T2')
check('当前轮不能被压', !t2.ok && /还没结束/.test(t2.reason), JSON.stringify(t2))

// 整轮边界：这是"节点数≠消息数"时唯一还算得准的安全判据，它只依赖表层节点与轮次大纲。
const bounds = turnBounds(zones)
check(
  '整轮边界按表层下标算出来',
  Array.isArray(bounds) && bounds.length === 2 && bounds[0].start === 1 && bounds[0].end === 2 && bounds[1].start === 3 && bounds[1].end === 4,
  JSON.stringify(bounds),
)
check('整轮区间被放行', isTurnBoundaryPair(zones, 1, 2) === true, String(isTurnBoundaryPair(zones, 1, 2)))
check('从表层最前面开始切也放行', isTurnBoundaryPair(zones, 0, 2) === true, String(isTurnBoundaryPair(zones, 0, 2)))
check('切在一轮中间要被拦下（终点不是轮末）', isTurnBoundaryPair(zones, 1, 1) === false)
check('切在一轮中间要被拦下（起点不是轮首）', isTurnBoundaryPair(zones, 2, 4) === false)
check('拿不到轮次大纲时返回 null（判不了）', isTurnBoundaryPair({ nodes, turnStarts: null, turnStartIndex: new Map() }, 1, 2) === null)

// 第二张表：第 1 轮的轮首被压成检查点块（新事件号 9000，比第 2 轮起点还大）。
// 这是"轮号对齐"最容易出事的地方：块占了轮首的位置，但它的号码在日志末尾。
// 规则要求：这一轮**不再有地标**（标签塌缩、被相邻轮吸收），而不是随便指一个位置。
const blockNodes = [5, 9000, 50, 60]
const blockMessages = [
  { role: 'system', content: [{ type: 'text', text: 'sys' }] },
  {
    role: 'user',
    content: [{ type: 'text', text: '〔L1｜T1–T1｜ev 10–40〕第 1 轮的结论\n' + '摘'.repeat(200) }],
    source: { kind: 'compact-checkpoint', compactionId: 'c1' },
  },
  { role: 'user', content: [{ type: 'text', text: 'T2 的问题' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'T2 的回答' }] },
]
const blockZones = readZones(ctx, { surface: { nodes: blockNodes }, deriveMessages: () => blockMessages })
const blockBounds = turnBounds(blockZones)
check(
  '轮首被块占掉的那一轮不当地标：只剩第 2 轮的区间',
  Array.isArray(blockBounds) && blockBounds.length === 1 && blockBounds[0].turn === 2 && blockBounds[0].start === 2 && blockBounds[0].end === 3,
  JSON.stringify(blockBounds),
)
check('块所在的位置不被当成可切起点（保守拒绝）', isTurnBoundaryPair(blockZones, 1, 3) === false)
check('真正的轮首照常放行', isTurnBoundaryPair(blockZones, 2, 3) === true)
const goneAnchor = resolveTurnAnchor(blockZones, 'T1')
check(
  '第 1 轮在表层上已经没有原文时说清楚，而不是乱指',
  !goneAnchor.ok && /找不到第 1 轮/.test(goneAnchor.reason),
  JSON.stringify(goneAnchor),
)

// 第三组：每层最后一块不能压、原文区保住最后 N 轮。
// 这两条不只是"少压一点"——它们决定级联会不会把整批锁死，所以必须被测试钉住。
const fake = {
  nodes: [],
  turnStarts: [],
  turnStartIndex: new Map(),
  currentTurn: 5,
  zones: {
    l0: [],
    // 用中文正文：中文按 0.6 token/字估（200 字≈120 token），凑不够"最小产物成本"那道关。
    l1: [{ seq: 1, text: '摘'.repeat(200) }, { seq: 2, text: '摘'.repeat(200) }, { seq: 3, text: '摘'.repeat(200) }],
    l2: [{ seq: 4, text: '摘'.repeat(200) }],
    l3: [],
  },
}
const lastBlock = resolveZoneIndex(fake, 'l1', 3)
check('该区最后一块不能压（写满到区尾要被拒）', !lastBlock.ok && /最后一块不能压/.test(lastBlock.reason), JSON.stringify(lastBlock))
check('倒数第二块照常放行', resolveZoneIndex(fake, 'l1', 2).ok, JSON.stringify(resolveZoneIndex(fake, 'l1', 2)))
const single = resolveZoneIndex(fake, 'l2', 1)
check('该区只有 1 块时说清楚"暂时没得压"', !single.ok && /只有 1 块/.test(single.reason), JSON.stringify(single))

check('keepTurns 只在最后几轮上生效：keep=0 时 T1 可压', resolveTurnAnchor(zones, 'T1', 0).ok)
// keepTurns 保的是「最近 N 个已结束的轮」（设计约束）：当前是第 2 轮时，
// 已结束的只有 T1，keep=1 就该把它留住——一个都不压。
check('keep=1 时第 2 轮已无可压（唯一结束的轮被保住）', !resolveTurnAnchor(zones, 'T1', 1).ok, JSON.stringify(resolveTurnAnchor(zones, 'T1', 1)))
const kept = resolveTurnAnchor(zones, 'T1', 2)
check('keepTurns 把可压范围吃光时说清楚"现在才第几轮"', !kept.ok && /可压范围是空的/.test(kept.reason), JSON.stringify(kept))
// 2026-11-12：不再劝"把 keepTurns 调小 / 等轮次多了再压"——当前轮永远不可压，
// 这句建议会误导模型；拒因只陈述事实与宿主压缩。
check('keepTurns 吃光可压范围时不再给"调小 keepTurns"建议',
  !/把 keepTurns 调小/.test(kept.reason) && !/等轮次多了再压/.test(kept.reason) && /当前轮本身永远不可压/.test(kept.reason),
  String(kept.reason))
const wide = { ...zones, currentTurn: 5 }
check('keepTurns 只挡最近几轮，更早的仍可压', resolveTurnAnchor(wide, 'T1', 2).ok, JSON.stringify(resolveTurnAnchor(wide, 'T1', 2)))
const rawT4 = { zones: { l0: [{ seq: 1, turn: 4 }], l1: [], l2: [], l3: [] }, currentTurn: 5, turnStarts: [], turnStartIndex: new Map(), nodes: [1] }
const tooNew = resolveTurnAnchor(rawT4, 'T4', 2)
// 名额上限是 T2，但 T2 及更早的轮在表层上没有原文：文案要把"名额"和"实际能不能写"分开说。
check('越过保护范围的轮号被拒并给出名额上限', !tooNew.ok && /最后 2 轮受保护，不在可选范围内/.test(tooNew.reason) && !/最后 2 轮要留着/.test(tooNew.reason) && /名额上限是 T2/.test(tooNew.reason) && /没有可写的 to/.test(tooNew.reason), JSON.stringify(tooNew))
check('最远可压轮号 = 当前轮 − 1 − keepTurns', lastCompressibleTurn(zones, 0) === 1 && lastCompressibleTurn(zones, 1) === null)

// 级联判据是"还能压"：某层只剩 1 块时不该再逼着一起压，否则整批永远过不去。
check('L1 有 3 块：算可压', canCompressZone(fake, 'l1', 0) === true)
check('L2 只有 1 块：不算可压（不逼着一起压）', canCompressZone(fake, 'l2', 0) === false)
const onlyKeptRaw = {
  nodes: [],
  turnStarts: [],
  turnStartIndex: new Map(),
  currentTurn: 2,
  zones: { l0: [{ seq: 1, turn: 1 }], l1: [], l2: [], l3: [] },
}
check('原文区只剩被保住的轮：不算可压', canCompressZone(onlyKeptRaw, 'l0', 1) === false)
check('原文区有可压轮：算可压', canCompressZone(onlyKeptRaw, 'l0', 0) === true)

// 第四组：轮次大纲自检（缺轮/乱序/当前轮没有节点）与"空节点 + 已有块"的歧义。
// 这四条对应回归修复 / A2 / A3：都是在"不报错的情况下压错轮"的路子上。
const gapCtx = {
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }, { turn: 4, seq: 55 }] }) }
    : null),
}
const gapZones = readZones(gapCtx, session)
// 缺轮不再报红、也不再夹上界（回归修复）：缺的那一轮没有自己的边界，
// 但它的内容一直延续到下一个已知边界——`to` 写到它前一轮，切点落在 T4 起点之前，
// 顺手把缺掉的轮一起压掉。标签粗一点，切点仍然是真边界。
check('大纲缺一轮（1,2,4）不再报红', gapZones.outlineFault === null, String(gapZones.outlineFault))
check('缺轮不再夹上界（可压上界=最后一个已知轮）', gapZones.maxTurn === 4, String(gapZones.maxTurn))
check('缺轮记进 turnNotes（排查时看得到，不当故障）', gapZones.turnNotes.some((n) => n.turn === 3 && n.reason === 'missing'))
const gapAnchor = resolveTurnAnchor(gapZones, 'T2')
check('缺轮时 to=T2 照常可压，切点落在下一个已知边界之前', gapAnchor.ok === true, JSON.stringify(gapAnchor))
check('压 T2 会把缺掉的 T3 一起吞进来（切点= T4 起点 − 1）', Array.isArray(gapAnchor.swallowed) && gapAnchor.swallowed.join() === '3', JSON.stringify(gapAnchor))

const orderCtx = {
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 9 }] }) }
    : null),
}
check('两轮抢同一个起点 seq 能认出来（顺序不可靠）', readZones(orderCtx, session).outlineFault === 'order')

// 两个来源都"看不到"轮号（投影没挂、日志里也没有 turn/start）不是损坏，只降级。
// 宿主换装载方式、测试桩、从中间截断的日志都会长这样；判成损坏等于把正常会话锁死
// （隔离实验抓到的回归，SPEC §3.6）。
const noSourceCtx = { get: () => null }
const noSource = readZones(noSourceCtx, { surface: { nodes: [5, 11, 12] }, log: [null, { type: 'user/message' }, { type: 'assistant/message' }] , deriveMessages: () => [], deriveEventMessage: () => null })
check('两个来源都拿不到轮号：不报红（只降级）', noSource.outlineFault === null, String(noSource.outlineFault))
check('两个来源都拿不到轮号：turnStarts 为 null（上层给"拿不到轮号"的文案）', noSource.turnStarts === null)
const noSourceAnchor = resolveTurnAnchor(noSource, 'T1', 2)
check('拿不到轮号的拒绝文案：说原文仍在日志，不说再也取不回',
  noSourceAnchor.ok === false
  && /原文事件仍在会话日志里/.test(noSourceAnchor.reason)
  && !/再也取不回/.test(noSourceAnchor.reason),
  String(noSourceAnchor.reason))

const farCtx = {
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }, { turn: 3, seq: 500 }] }) }
    : null),
}
// 回归修复：'current' 不是故障（宿主每轮第 1 步都这样），只记成 currentEmpty。
const far = readZones(farCtx, session)
check('当前轮还没有节点时不算大纲故障（那是宿主的正常时序）', far.outlineFault === null, String(far.outlineFault))
check('当前轮还没有节点时 currentEmpty 为真（地图据此说这一轮还没内容）', far.currentEmpty === true)
check('大纲正常时没有 fault', zones.outlineFault === null, String(zones.outlineFault))

// 大纲不可靠时 l0 必须算「压不了」：否则级联会一直要求带上一个必然被拒的 l0，
// 连带把 l1 / l2 / l3 一起锁死（整会话压不动），而地图还在说「l1 / l2 不受影响」。
check('大纲缺轮时 l0 不算可压（级联不该逼着带它）', canCompressZone(gapZones, 'l0', 0) === false)
check('大纲缺轮时 l1 照旧看块数（不被 l0 连坐）', canCompressZone({ ...fake, outlineFault: 'gap' }, 'l1', 0) === true)
// 正文放大到门槛之上：l0 还要过"压了能不能比原文小"的收益门槛（MIN_L0_COST）。
const fatSession = { surface: { nodes: session.surface.nodes }, deriveMessages: () => session.deriveMessages().map((m) => ({ ...m, content: [{ type: 'text', text: '长'.repeat(1200) }] })) }
const thinSession = { surface: { nodes: session.surface.nodes }, deriveMessages: () => session.deriveMessages().map((m) => ({ ...m, content: [{ type: 'text', text: '短' }] })) }
check('当前轮还没有节点时 l0 照常可压（不再被伪故障拦下）', canCompressZone(readZones(farCtx, fatSession), 'l0', 0) === true)
check('原文区剩余不足门槛：l0 不算可压（压了也会被收益校验拒）', canCompressZone(readZones(farCtx, thinSession), 'l0', 0) === false)

// 空节点让 messages 比 nodes 少一条：
//  - 表层没有块 → 每条消息都是原文，按下标分类与对齐无关，整表按原文处理即可（保住可压性）；
//  - 表层已经有块 → 块在哪一行推不出来，必须报"歧义"，由上层整批拒绝。
const holeSession = { surface: { nodes: [5, 10, 11, 100, 50] }, deriveMessages: () => messages.slice(0, 4) }
const holeZones = readZones(ctx, holeSession)
check('空节点 + 没有块：不报歧义', holeZones.ambiguous === false)
check('空节点 + 没有块：尾节点不被丢掉', holeZones.zones.l0.length === 4, String(holeZones.zones.l0.length))

const holeBlockSession = { surface: { nodes: [5, 9000, 50, 60] }, deriveMessages: () => blockMessages.slice(0, 3) }
const holeBlockZones = readZones(ctx, holeBlockSession)
check('空节点 + 已经有块：报歧义（块的位置推不出来）', holeBlockZones.ambiguous === true)

// 带 "+" 的块头必须能被自己解析回来：`frame()` 在轮号不明时会写 `T16–T19+`，
// 若解析器读不懂这个后缀，那块就永远没有轮号，覆盖它的 l0 会被一次次拒。
const openHeader = parseHeader('〔L2｜T16–T19+｜ev 4121–4390〕标题')
const openMeta = openHeader.meta || {}
check('带 + 的块头能解析出轮号', openMeta.turns && openMeta.turns[0] === 16 && openMeta.turns[1] === 19, JSON.stringify(openMeta))
check('带 + 的块头标记轮号未封口', openMeta.turnsOpen === true, String(openMeta.turnsOpen))
check('带 + 的块头层级与事件号照样读得回', openMeta.tier === 2 && openMeta.events[0] === 4121 && openMeta.events[1] === 4390, JSON.stringify(openMeta))
const closedHeader = parseHeader('〔L1｜T16–T19｜ev 4121–4390〕标题')
check('不带 + 的块头不算未封口', closedHeader.meta && closedHeader.meta.turnsOpen === false, String(closedHeader.meta && closedHeader.meta.turnsOpen))

// node 0 的判定要看书里那一条自己的消息，不能拿 messages[0] 顶替：
// 空 system 消息在宿主投影里被跳过，messages[0] 其实是第二个节点。
const holeHeadSession = { surface: { nodes: [5, 6, 7] }, deriveMessages: () => messages.slice(1, 3) }
const holeHeadZones = readZones(ctx, holeHeadSession)
check('数量对不上时头部一律当保护，不把 node 0 算进原文区', holeHeadZones.zones.l0.every((n) => n.seq !== 5), JSON.stringify(holeHeadZones.zones.l0.map((n) => n.seq)))

// 精确映射：旧宿主公开 `session.log`；alpha.4 起改由 `eventLogOf(session)`
// 取事件快照，`session.deriveEventMessage(event)` 仍是公开方法，
// 于是"消息数少于节点数"不再等于"认不出块"。这一条是那个
// 「空节点 + 已经有块 → 此后一次都压不了、而且只增不减」永久死锁的根治回归。
const exactLog = []
exactLog[5] = { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } }
exactLog[9000] = { type: 'user/message', data: blockMessages[1] }
exactLog[77] = { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }
exactLog[50] = { type: 'user/message', data: blockMessages[2] }
exactLog[60] = { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'T2 的回答' }] } } }
// 与宿主 deriveEventMessage 同一套规则：空内容的 system/developer/assistant 投影成 null。
const exactSession = {
  surface: { nodes: [5, 9000, 77, 50, 60] },
  log: exactLog,
  deriveEventMessage: (event) => {
    if (!event) return null
    if (event.type === 'user/message') return event.data
    if (event.type === 'tool/result') return event.data.message
    const m = event.data && event.data.message
    if (!m) return null
    return (m.content || []).length ? m : null
  },
  // 宿主会跳过空节点：5 条节点只派生出 4 条消息。
  deriveMessages: () => [blockMessages[0], blockMessages[1], blockMessages[2], blockMessages[3]],
}
const exactZones = readZones(ctx, exactSession)
check('有精确映射时不再报歧义（空节点不再让会话永久压不动）', exactZones.ambiguous === false)
check('有精确映射时块照旧认得出（落在 L1 区）', exactZones.zones.l1.length === 1 && exactZones.zones.l1[0].seq === 9000, JSON.stringify(exactZones.zones.l1.map((b) => b.seq)))
check('空节点既不进原文区、也不丢尾节点', exactZones.zones.l0.every((n) => n.seq !== 77) && exactZones.zones.l0.some((n) => n.seq === 60), JSON.stringify(exactZones.zones.l0.map((n) => n.seq)))
check('按节点取消息能拿到那一条自己的消息', (exactZones.messageFor(50) || {}).content !== undefined && exactZones.messageFor(77) === null)

// alpha.4：Session.log 不再是公开字段，事件只能从 snapshotEvents() 取。
// 这个夹具故意没有 log；旧实现会退回“整表当原文”，把块认错。
{
  const noLogSession = {
    surface: { nodes: exactSession.surface.nodes },
    snapshotEvents: () => exactLog,
    deriveEventMessage: exactSession.deriveEventMessage,
    deriveMessages: exactSession.deriveMessages,
  }
  const noLogZones = readZones(ctx, noLogSession)
  check('只有 snapshotEvents 没有 log 时仍能精确认出块', noLogZones.ambiguous === false
    && noLogZones.zones.l1.length === 1 && noLogZones.zones.l1[0].seq === 9000,
  JSON.stringify(noLogZones.zones.l1.map((b) => b.seq)))
  check('只有 snapshotEvents 时仍能按节点取到消息', (noLogZones.messageFor(50) || {}).content !== undefined
    && noLogZones.messageFor(77) === null)
}

// 某些装配里根本没有 turnOutline 投影（它是可选依赖）。这时不许整个插件变哑：
// 宿主每开一轮都 append("turn/start", { turn })，事件号就是下标，自己扫一遍即可。
{
  const log = []
  log[9] = { type: 'turn/start', data: { turn: 1 } }
  log[10] = { type: 'user/message', data: {} }
  log[49] = { type: 'turn/start', data: { turn: 2 } }
  log[50] = { type: 'user/message', data: {} }
  const bare = {
    surface: { nodes: [5, 10, 50] },
    log,
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: 'T1' }] },
      { role: 'user', content: [{ type: 'text', text: 'T2' }] },
    ],
  }
  const bareZones = readZones({ get: () => null }, bare)
  check(
    '没有轮次大纲投影时，从日志的 turn/start 读出轮号（不再永久压不动）',
    Array.isArray(bareZones.turnStarts) && bareZones.turnStarts.length === 2 && bareZones.currentTurn === 2,
    JSON.stringify(bareZones.turnStarts),
  )
}

// 没有投影 + 日志里有重号 turn/start（fork/迁移/异常重试的痕迹）：必须去重救回来，
// 不能因为"单一来源没去重"就判 order、把整条对话停掉（回归修复）。
{
  const log = []
  log[5] = { type: 'turn/start', data: { turn: 1 } }
  log[10] = { type: 'turn/start', data: { turn: 2 } }
  log[99] = { type: 'turn/start', data: { turn: 2 } }
  const dirty = {
    surface: { nodes: [5, 10, 99] },
    log,
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: 'T1' }] },
      { role: 'user', content: [{ type: 'text', text: 'T2' }] },
    ],
  }
  const dirtyZones = readZones({ get: () => null }, dirty)
  check(
    '没有投影 + 日志重号：按轮号去重保首现，不判损坏',
    dirtyZones.outlineFault === null && Array.isArray(dirtyZones.turnStarts) && dirtyZones.turnStarts.length === 2,
    JSON.stringify({ fault: dirtyZones.outlineFault, starts: dirtyZones.turnStarts }),
  )
}

// 投影自己也可能是坏的（缺轮、乱序）。这时不能一口咬定"大纲不连续"就永久拒压：
// 日志里的 turn/start 是完备的，换那条路读出来的串是连续的，就该照它干。
{
  const log = []
  log[9] = { type: 'turn/start', data: { turn: 1 } }
  log[19] = { type: 'turn/start', data: { turn: 2 } }
  log[29] = { type: 'turn/start', data: { turn: 3 } }
  const fixable = {
    surface: { nodes: [5, 10, 20, 30] },
    log,
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: 'T1' }] },
      { role: 'user', content: [{ type: 'text', text: 'T2' }] },
      { role: 'user', content: [{ type: 'text', text: 'T3' }] },
    ],
  }
  const brokenProjection = {
    get: (name) =>
      name === 'sessionProjections'
        ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 3, seq: 29 }] }) }
        : null,
  }
  const fixedZones = readZones(brokenProjection, fixable)
  check(
    '投影缺轮时改用日志的 turn/start，大纲故障不再永久拒压',
    Array.isArray(fixedZones.turnStarts) && fixedZones.turnStarts.length === 3 && fixedZones.outlineFault === null,
    JSON.stringify({ starts: fixedZones.turnStarts, fault: fixedZones.outlineFault }),
  )
}

// 第八组：标记即锚点（回归修复）。标记是上下文里写死的轮号，边界以它为准。
// 场景：T1 里某个节点被宿主机原位替换（pruneFirst 剪枝），拿到一个比 T2 起点更大的事件号，
// 但位置仍在 T1 —— 按事件号算出来的交界会落到 T2 的「下一轮 T2」标记上，把 T1 的尾巴错算成 T2。
// 以前的处理是报 outlineFault='marker' 停用整条对话，而触发它的正是我们自己的剪枝/压缩。
const mkLog = []
mkLog[3] = { type: 'turn/start', data: { turn: 1 } }
mkLog[7] = { type: 'turn/start', data: { turn: 2 } }
mkLog[1] = { type: 'message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } }
mkLog[5] = { type: 'message', data: { message: { role: 'user', content: [{ type: 'text', text: 'T1 question' }] } } }
mkLog[20] = { type: 'message', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'T1 pruned result' }] } } }
mkLog[8] = {
  type: 'message',
  data: {
    message: {
      role: 'user',
      source: { kind: 'ebbing-context-marker' },
      content: [{ type: 'text', text: '〔轮次标记〕下一轮 T2' }],
    },
  },
}
mkLog[9] = { type: 'message', data: { message: { role: 'user', content: [{ type: 'text', text: 'T2 question' }] } } }
const repaired = readZones(
  { get: () => null },
  {
    surface: { nodes: [1, 5, 20, 8, 9] },
    log: mkLog,
    deriveEventMessage: (event) => (event && event.data ? event.data.message : null),
    deriveMessages: () => [],
  },
)
check(
  '标记与事件号不一致不再报红（outlineFault 为 null）',
  repaired.outlineFault === null,
  String(repaired.outlineFault),
)
check(
  '「下一轮 T2」把 T2 的交界钉在它后面一格（不是那条被替换节点）',
  repaired.turnStartIndex.get(2) === 4,
  String(repaired.turnStartIndex.get(2)),
)
const markerEntry = repaired.zones.l0.find((n) => n.seq === 8)
check(
  '标记自己仍算在 T1（不被事件号法抢到 T2）',
  markerEntry && markerEntry.turn === 1,
  markerEntry ? String(markerEntry.turn) : 'missing',
)

// 第十组：标记补缺轮（设计约束）。投影里 T3 的 turn/start 丢了（fork / 迁移常见），
// 但「本轮 T3」的标记还在表层上——标记是我们自己写的，位置就是地面真值，用它补回去。
const healLog = []
healLog[1] = { type: 'message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } }
healLog[3] = { type: 'turn/start', data: { turn: 1 } }
healLog[4] = { type: 'message', data: { message: { role: 'user', content: [{ type: 'text', text: 'q1' }] } } }
healLog[6] = { type: 'turn/start', data: { turn: 2 } }
healLog[7] = { type: 'message', data: { message: { role: 'user', content: [{ type: 'text', text: 'q2' }] } } }
healLog[9] = {
  type: 'message',
  data: {
    message: {
      role: 'user',
      source: { kind: 'ebbing-context-marker' },
      content: [{ type: 'text', text: '〔轮次标记〕本轮 T3' }],
    },
  },
}
healLog[10] = { type: 'message', data: { message: { role: 'user', content: [{ type: 'text', text: 'q3' }] } } }
healLog[12] = { type: 'turn/start', data: { turn: 5 } }
healLog[13] = { type: 'message', data: { message: { role: 'user', content: [{ type: 'text', text: 'q5' }] } } }
const healCtx = {
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 3 }, { turn: 2, seq: 6 }, { turn: 5, seq: 12 }] }) }
    : null),
}
const healed = readZones(healCtx, {
  surface: { nodes: [1, 3, 4, 6, 7, 9, 10, 12, 13] },
  log: healLog,
  deriveEventMessage: (event) => (event && event.data ? event.data.message : null),
  deriveMessages: () => [],
})
check('缺轮被标记补回来（T3 重新出现在轮次表里）', healed.turnStarts.some((s) => s.turn === 3), JSON.stringify(healed.turnStarts))
check('补回来的 T3 不再记 missing', !healed.turnNotes.some((n) => n.turn === 3 && n.reason === 'missing'), JSON.stringify(healed.turnNotes))
check('补回来的 T3 边界落在标记那个节点上', healed.turnStartIndex.get(3) === 5, String(healed.turnStartIndex.get(3)))
check('补轮不改 keepTurns 语义：可直接压到 T3', resolveTurnAnchor(healed, 'T3', 1).ok === true, JSON.stringify(resolveTurnAnchor(healed, 'T3', 1)))

// alpha.2：fork 子代理继承父级截至当前步骤之前的全部事件（不再退到上一 turn/end），
// 宿主给继承下来的开放轮补 forked turn/end 后再开子级下一轮。EC 的轮次/标记必须照常对齐。
// 这里保留「被原位替换的旧工具结果拿到更大的事件号」：按 seq 算 T2 会落到下一轮标记，
// 断言 T2 边界在标记后一格（下标 4）才证明是标记规则而非 seq 碰巧对齐。
{
  const forkLog = []
  const sysMessage = { role: 'system', content: [{ type: 'text', text: 'sys' }] }
  const t1User = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '父级旧轮' }] }
  const t1Result = {
    role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' },
    content: [{ type: 'text', text: '父级旧轮的工具结果（原位替换后拿到更大的事件号）' }],
  }
  const nextT2 = {
    role: 'user', source: { kind: 'ebbing-context-marker' },
    content: [{ type: 'text', text: '〔轮次标记〕下一轮 T2' }],
  }
  const t2User = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '父级本轮' }] }
  const t3Marker = {
    role: 'user', source: { kind: 'ebbing-context-marker' },
    content: [{ type: 'text', text: '〔轮次标记〕本轮 T3' }],
  }
  const t3User = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '子级任务' }] }
  forkLog[0] = { type: 'system/message', data: { turn: 1, step: 0, message: sysMessage } }
  forkLog[1] = { type: 'turn/start', data: { turn: 1 } }
  forkLog[2] = { type: 'user/message', surfaceOp: 'append', data: t1User }
  forkLog[3] = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
  forkLog[4] = { type: 'turn/start', data: { turn: 2 } }
  forkLog[5] = { type: 'user/message', surfaceOp: 'append', data: nextT2 }
  forkLog[6] = { type: 'user/message', surfaceOp: 'append', data: t2User }
  forkLog[7] = { type: 'tool/result', data: { turn: 1, step: 1, message: t1Result } }
  // 上一轮 tool/result 被原位替换并拿到 seq 20，仍在表层旧位置；按 seq 取 T2 起点会
  // 错选 seq 5 的「下一轮 T2」标记（下标 3）。alpha.2 的 fork 前缀原样复制这种旧节点。
  forkLog[19] = {
    type: 'compaction/prune',
    data: { shadowedRange: { start: 7, end: 7 }, shadowedSeqs: [7], shadowedTokenCount: 12 },
  }
  forkLog[20] = {
    type: 'tool/result',
    data: { turn: 1, step: 1, message: t1Result },
    surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 },
    sourceEventSeqs: [7],
  }
  forkLog[21] = { type: 'session/end-seed', data: { inherited: true } }
  forkLog[22] = { type: 'turn/end', data: { turn: 2, reason: { kind: 'forked' } } }
  forkLog[23] = { type: 'turn/start', data: { turn: 3 } }
  forkLog[24] = { type: 'user/message', surfaceOp: 'append', data: t3Marker }
  forkLog[25] = { type: 'user/message', surfaceOp: 'append', data: t3User }
  const forkSession = {
    surface: { nodes: [0, 2, 20, 5, 6, 24, 25] },
    log: forkLog,
    deriveEventMessage: (event) => {
      if (!event) return null
      if (event.type === 'user/message') return event.data
      if (event.type === 'system/message' || event.type === 'assistant/message') return event.data.message
      if (event.type === 'tool/result') return event.data.message
      return null
    },
    deriveMessages: () => [sysMessage, t1User, t1Result, nextT2, t2User, t3Marker, t3User],
  }
  const forkZones = readZones({ get: () => null }, forkSession)
  check(
    'alpha.2 fork 种子继承的当前轮被 forked 关闭后，子级下一轮与父级留下的标记仍对齐',
    forkZones.currentTurn === 3 && forkZones.openTurn === 3
      && forkZones.turnStartIndex.get(2) === 4 && forkZones.turnStartIndex.get(3) === 5,
    JSON.stringify({ currentTurn: forkZones.currentTurn, openTurn: forkZones.openTurn,
      t2: forkZones.turnStartIndex.get(2), t3: forkZones.turnStartIndex.get(3) }),
  )
}

// 第九组：node 0 是空系统节点、但精确映射可用（边界情形）。
// 以前 condition 要求"节点 0 有消息且是 system"，空节点就被算进原文区，
// 于是 l0 的区间永远从下标 0 开始 → 每次都被宿主的 node0 保护拒掉。
const evNode = (message) => ({ type: 'message', data: { message } })
const logE = []
logE[3] = evNode(null)
logE[4] = evNode({ role: 'user', content: [{ type: 'text', text: 'q' }] })
logE[5] = evNode({ role: 'assistant', content: [{ type: 'text', text: 'a' }] })
const emptyHead = {
  surface: { nodes: [3, 4, 5] },
  log: logE,
  deriveEventMessage: (event) => (event && event.data ? event.data.message : null),
  deriveMessages: () => [
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
  ],
}
const eh = readZones({ get: () => null }, emptyHead)
check(
  'node 0 没有消息（精确映射可用）→ 算表头，原文区从下一个节点开始',
  eh.sys.length === 1 && eh.sys[0] === 3 && eh.zones.l0.length === 2 && eh.zones.l0[0].seq === 4,
  JSON.stringify({ sys: eh.sys, l0: eh.zones.l0.map((n) => n.seq) }),
)

// 第十组：区间里的空派生节点记一条 empty，事件号范围不会因此变窄。
const logF = []
logF[1] = evNode({ role: 'system', content: [{ type: 'text', text: 'sys' }] })
logF[2] = evNode({ role: 'user', content: [{ type: 'text', text: 'q1' }] })
logF[3] = evNode(null)
logF[4] = evNode({ role: 'assistant', content: [{ type: 'text', text: 'a1' }] })
const gapSession = {
  surface: { nodes: [1, 2, 3, 4] },
  log: logF,
  deriveEventMessage: (event) => (event && event.data ? event.data.message : null),
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'q1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
  ],
}
const gz = readZones({ get: () => null }, gapSession)
check(
  '空派生节点被记成 empty（不占原文区，但保留事件号）',
  gz.info.get(3) && gz.info.get(3).kind === 'empty' && gz.zones.l0.length === 2,
  JSON.stringify({ info: [...gz.info.keys()], l0: gz.zones.l0.map((n) => n.seq) }),
)

// 第十一组：l1/l2 的 `to` 只认十进制裸串（与 l0 的严格度对齐）。
const zidx = { zones: { l1: [{ seq: 10 }, { seq: 11 }, { seq: 12 }], l2: [], l3: [] }, info: new Map(), nodes: [] }
check('序号 "2" 正常解析', resolveZoneIndex(zidx, 'l1', '2').ok === true)
for (const bad of ['0x2', '1.0', ' 2x', 'two', '1e1']) {
  check(
    `序号 ${JSON.stringify(bad)} 被拒（不再被 Number() 静默接受）`,
    resolveZoneIndex(zidx, 'l1', bad).ok === false,
  )
}

// 第十二组：认检查点只认来源标记，不再靠正文前面的那句英文（设计约束）。
// 用户把那段英文贴进对话、或模型引用它，都不该被当成外来块。
const preambleSession = {
  surface: { nodes: [5, 10, 20] },
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'This is an automatically generated checkpoint. 这是我从 README 里粘过来的示例。' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  ],
}
const pz = readZones({ get: () => null }, preambleSession)
check(
  '没有来源标记、只以那句英文开头的用户消息算原文（不再被猜成外来块）',
  pz.zones.l0.length === 2 && pz.zones.l1.length === 0,
  JSON.stringify({ l0: pz.zones.l0.length, l1: pz.zones.l1.length }),
)

// 第十三组：宿主拍平之后只剩一个检查点 → 登记成 L3（设计约束）。
// 只有"除表头外只剩它"才这么做；夹在原文中间的仍按外来块进 L1（位置无从推断）。
const flatSession = {
  surface: { nodes: [5, 9000] },
  // 出身核对：日志里真有这次压缩事务（compaction/start + compaction/summary 同 id），
  // 才算"宿主真的压过"，这是升 L3 的前提（设计约束）。
  log: [
    { type: 'compaction/start', data: { compactionId: 'host1' } },
    { type: 'compaction/summary', data: { compactionId: 'host1' } },
  ],
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: '宿主压缩后的摘要正文……' }], source: { kind: 'compact-checkpoint', compactionId: 'host1' } },
  ],
}
const fz = readZones({ get: () => null }, flatSession)
check(
  '只剩宿主检查点时登记成 L3（不是 L1）',
  fz.zones.l3.length === 1 && fz.zones.l1.length === 0 && fz.zones.l3[0].foreign === true && fz.zones.l3[0].tier === 3,
  JSON.stringify({ l3: fz.zones.l3.length, l1: fz.zones.l1.length }),
)
check('L3 里那个外来块的 info 也是 tier 3', fz.info.get(9000) && fz.info.get(9000).tier === 3, JSON.stringify(fz.info.get(9000)))

// 0.4.0-alpha.1 的官方压缩检查点带新包装（preamble + <compacted-summary> + <recent-messages>），
// compaction/summary 还会带 omittedSeqs/toolResultLimits；仍应按同一外来 L3 身份收纳。
const v040Session = {
  surface: { nodes: [5, 9000] },
  log: [
    { type: 'compaction/start', data: { compactionId: 'host4', turn: null } },
    {
      type: 'compaction/summary',
      data: {
        compactionId: 'host4',
        summary: [{ type: 'text', text: 'summary' }],
        shadowedRange: { start: 6, end: 8 },
        shadowedSeqs: [6, 7, 8],
        omittedSeqs: [6],
        toolResultLimits: { thresholdChars: 2048, headChars: 1536, tailChars: 448 },
        shadowedTokenCount: 123,
        provider: 'p',
        model: 'm',
      },
    },
    { type: 'compaction/end', data: { compactionId: 'host4', turn: null } },
  ],
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'host4' },
      sourceEventSeqs: [101, 102, 6, 7, 8],
      content: [{ type: 'text', text: 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.\n\n<compacted-summary>\nsummary\n</compacted-summary>\n\n<recent-messages>\n[User] recent\n</recent-messages>' }],
    },
  ],
}
const v040z = readZones({ get: () => null }, v040Session)
check(
  '0.4.0-alpha.1 新检查点包装（含 omittedSeqs/toolResultLimits）仍收纳成外来 L3',
  v040z.zones.l3.length === 1 && v040z.zones.l3[0].foreign === true && v040z.zones.l1.length === 0,
  JSON.stringify({ l3: v040z.zones.l3.length, l1: v040z.zones.l1.length }),
)
check(
  '外来检查点不把 shadowedSeqs 冒充事件号范围（那只是本次被换掉的表层节点）',
  JSON.stringify(v040z.zones.l3[0].events) === '[null,null]',
  JSON.stringify(v040z.zones.l3[0].events),
)

// 外来检查点的轮次范围：官方压缩从会话最前头开始，到这次最后一个被替换的节点为止。
// 用有轮次大纲的日志算出终轮，不按“当前轮减一”猜；omittedSeqs 不影响被替换范围。
const turnCheckpointLog = Array.from({ length: 12 }, () => null)
turnCheckpointLog[2] = { type: 'turn/start', data: { turn: 1 } }
turnCheckpointLog[3] = { type: 'user/message', surfaceOp: 'append', data: {} }
turnCheckpointLog[4] = { type: 'assistant/message', data: { turn: 1 } }
turnCheckpointLog[5] = { type: 'turn/start', data: { turn: 2 } }
turnCheckpointLog[6] = { type: 'user/message', surfaceOp: 'append', data: {} }
turnCheckpointLog[7] = { type: 'assistant/message', data: { turn: 2 } }
turnCheckpointLog[8] = { type: 'compaction/start', data: { compactionId: 'host-turn' } }
turnCheckpointLog[9] = {
  type: 'compaction/summary',
  data: { compactionId: 'host-turn', shadowedSeqs: [3, 4, 6, 7], omittedSeqs: [3] },
}
turnCheckpointLog[10] = { type: 'compaction/end', data: { compactionId: 'host-turn' } }
const turnCheckpointSession = {
  surface: { nodes: [9000] },
  log: turnCheckpointLog,
  deriveMessages: () => [{
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'host-turn' },
    content: [{ type: 'text', text: '宿主检查点' }],
  }],
}
const turnCheckpointZones = readZones({ get: () => null }, turnCheckpointSession)
check(
  '外来检查点的轮次范围来自最后一个被替换节点（不是当前轮猜、不被 omittedSeqs 缩窄）',
  JSON.stringify(turnCheckpointZones.zones.l3[0].turns) === '[1,2]',
  JSON.stringify(turnCheckpointZones.zones.l3[0].turns),
)
check(
  '没有轮次大纲时外来检查点的轮次仍留未知，不编范围',
  JSON.stringify(v040z.zones.l3[0].turns) === '[null,null]',
  JSON.stringify(v040z.zones.l3[0].turns),
)

// 原位剪枝：T1 的工具结果在 T2 被 pruner 换成新 seq（事件自己 data.turn 仍是 1）。
// 轮次必须按节点事件归属，不能按新 seq 落在 T2 之后就算 T2。
const pruneTurnLog = Array.from({ length: 24 }, () => null)
pruneTurnLog[2] = { type: 'turn/start', data: { turn: 1 } }
pruneTurnLog[3] = { type: 'assistant/message', data: { turn: 1 } }
pruneTurnLog[4] = { type: 'tool/result', data: { turn: 1 } }
pruneTurnLog[5] = { type: 'turn/start', data: { turn: 2 } }
pruneTurnLog[8] = { type: 'tool/result', data: { turn: 1 } }
pruneTurnLog[9] = { type: 'compaction/start', data: { compactionId: 'host-pruned' } }
pruneTurnLog[10] = {
  type: 'compaction/summary',
  data: { compactionId: 'host-pruned', shadowedSeqs: [3, 4, 8] },
}
pruneTurnLog[11] = { type: 'compaction/end', data: { compactionId: 'host-pruned' } }
const pruneTurnZones = readZones({ get: () => null }, {
  surface: { nodes: [9000] },
  log: pruneTurnLog,
  deriveMessages: () => [{
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'host-pruned' },
    content: [{ type: 'text', text: '宿主检查点' }],
  }],
})
check(
  '原位剪枝换了新 seq 的旧轮工具结果仍按自身 data.turn 定轮（不把范围报晚）',
  JSON.stringify(pruneTurnZones.zones.l3[0].turns) === '[1,1]',
  JSON.stringify(pruneTurnZones.zones.l3[0].turns),
)

// 旧检查点节点没有 data.turn，且是 replace 而非 append：它盖到哪一轮不能从这个节点
// 的 seq 猜。只要有一个节点定不了，整段保持未知。
const unknownTurnLog = pruneTurnLog.slice()
unknownTurnLog[8] = { type: 'user/message', surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, data: {} }
const unknownTurnZones = readZones({ get: () => null }, {
  surface: { nodes: [9001] },
  log: unknownTurnLog,
  deriveMessages: () => [{
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'host-pruned' },
    content: [{ type: 'text', text: '宿主检查点' }],
  }],
})
check(
  '被遮节点里有无 data.turn 的 replace 节点时，整段轮次留未知，不拿其它节点凑范围',
  JSON.stringify(unknownTurnZones.zones.l3[0].turns) === '[null,null]',
  JSON.stringify(unknownTurnZones.zones.l3[0].turns),
)

// 冒充的检查点：kind 对、compactionId 也有，但日志里根本没有这次压缩事务。
// 内容是什么谁也不知道，只能当外来块留在 L1，绝不升 L3（设计约束）。
const fakeLog = []
const fakeSession = {
  surface: { nodes: [5, 9000] },
  log: [{ type: 'compaction/summary', data: { compactionId: 'other' } }],
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: '伪装成宿主摘要的一段话' }], source: { kind: 'compact-checkpoint', compactionId: 'host-forged' } },
  ],
}
const forged = readZones({ get: () => null }, fakeSession, null, (event, data) => fakeLog.push([event, data]))
check(
  '出身对不上的检查点：不收进 L1，当成原文区里的一段普通内容（设计约束）',
  forged.zones.l1.length === 0 && forged.zones.l3.length === 0 && forged.zones.l0.some((n) => n.seq === 9000),
  JSON.stringify({ l0: forged.zones.l0.length, l1: forged.zones.l1.length, l3: forged.zones.l3.length }),
)
check('出身对不上会记一条 foreign-block-unproven', fakeLog.some(([event]) => event === 'foreign-block-unproven'), JSON.stringify(fakeLog.map(([e]) => e)))
// 同一条里只报一次：每个 pre-step 都报一遍会把滚动日志刷满（找茬意见 2）。
const before = fakeLog.length
readZones({ get: () => null }, fakeSession, null, (event, data) => fakeLog.push([event, data]))
check('同一条未证实的块不重复刷日志', fakeLog.length === before, `${before} -> ${fakeLog.length}`)

// 缓存不能只看长度：日志被改写但长度不变时，出身判定必须跟着变（找茬报告的真缺陷 1）。
const rewriteLog = [{ type: 'compaction/start', data: { compactionId: 'a' } }]
const rewriteSession = {
  surface: { nodes: [5, 9000] },
  log: rewriteLog,
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'compact-checkpoint', compactionId: 'a' } },
  ],
}
const rw1 = readZones({ get: () => null }, rewriteSession)
rewriteLog[0] = { type: 'compaction/start', data: { compactionId: 'b' } } // 同长度改写
const rw2 = readZones({ get: () => null }, rewriteSession)
rewriteLog[0] = { type: 'compaction/start', data: { compactionId: 'a' } }
const rw3 = readZones({ get: () => null }, rewriteSession)
check(
  '同长度改写日志后重新核对出身（改掉 → 不认、当原文；改回 → 又认成 L3）',
  rw1.zones.l3.length === 1 && rw2.zones.l3.length === 0 && rw2.zones.l0.some((n) => n.seq === 9000) && rw3.zones.l3.length === 1,
  JSON.stringify({ rw1: rw1.zones.l3.length, rw2: rw2.zones.l3.length, rw3: rw3.zones.l3.length }),
)

const mixedSession = {
  surface: { nodes: [5, 9000, 20, 30] },
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: '宿主压缩后的摘要正文……' }], source: { kind: 'compact-checkpoint', compactionId: 'host1' } },
    { role: 'user', content: [{ type: 'text', text: '后来的问题' }] },
    { role: 'assistant', content: [{ type: 'text', text: '后来的回答' }] },
  ],
}
const mz = readZones({ get: () => null }, mixedSession)
check(
  '来历不明的检查点夹在原文中间：当成原文（不收 L1、不升 L3），压缩时才不会被两个区间互相卡住',
  mz.zones.l1.length === 0 && mz.zones.l3.length === 0 && mz.zones.l0.some((n) => n.seq === 9000),
  JSON.stringify({ l0: mz.zones.l0.length, l1: mz.zones.l1.length, l3: mz.zones.l3.length }),
)

// 第十四组：标记与已知边界打架时只记 notes、不抛错（设计约束）。
const clashSession = {
  surface: { nodes: [5, 10, 50, 60] },
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'T1 的问题' }] },
    { role: 'user', content: [{ type: 'text', text: 'T2 的问题' }] },
    { role: 'user', content: [{ type: 'text', text: '〔轮次标记〕本轮 T1' }], source: { kind: 'ebbing-context-marker' } },
  ],
}
const clashCtx = {
  get: (name) => (name === 'sessionProjections'
    ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }, { turn: 2, seq: 49 }] }) }
    : null),
}
const cz = readZones(clashCtx, clashSession)
check(
  '前后都有边界的越界标记被挡下来、记进 markerNotes，不抛错',
  Array.isArray(cz.markerNotes) && cz.markerNotes.length === 1 && cz.markerNotes[0].turn === 1,
  JSON.stringify(cz.markerNotes),
)

// 第十八组：块头写了 `T?+`（盖到哪几轮不可知）的 L3 块，照样能被 l3 再收一次。
// 宿主拍平之后我们只能把那个检查点登记成 L3；它的轮号永远是"不知道"，
// 但 l3 按块收、不看轮号——不能因为轮号糊了就把整条 L3 判死（用户 0.1.16 追问）。
const unknownHeadSession = {
  surface: { nodes: [5, 70, 80] },
  deriveMessages: () => [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: '〔L3｜T?+｜ev 12–40〕宿主拍平之后留下的那一块\n正文 A' + '摘'.repeat(200) }], source: { kind: 'compact-checkpoint' } },
    { role: 'user', content: [{ type: 'text', text: '〔L3｜T4–T6｜ev 90–120〕我们自己压出来的一块\n正文 B' + '摘'.repeat(200) }], source: { kind: 'compact-checkpoint' } },
  ],
}
const unknownCtx = {
  get: (name) => (name === 'sessionProjections' ? { stateOf: () => ({ turns: [{ turn: 1, seq: 9 }] }) } : null),
}
const uz = readZones(unknownCtx, unknownHeadSession)
check('`T?+` 的块被认成 L3 块（不是原文、不是外来孤儿）', uz.zones.l3.length === 2 && uz.zones.l0.length === 0, JSON.stringify(uz.zones.l3.length))
check('`T?+` 解析成"轮号未知"，不会被误读成某个具体轮', (() => {
  const meta = parseHeader('〔L3｜T?+｜ev 12–40〕标题').meta
  return meta && meta.tier === 3 && meta.turns[0] === null && meta.turns[1] === null
})())
check('L3 里有一块轮号未知，但 l3 仍然可压（按块收，不看轮号）', canCompressZone(uz, 'l3') === true)

// 第十九组：日志里有没有没闭合的压缩事务（写前预检，避免再写第二个 start）。
{
  const { openCompaction } = await import('../lib/blocks.js')
  const mk = (types) => ({ log: types.map((t, i) => ({ seq: i, type: t, data: { compactionId: 'c1' } })) })
  check('openCompaction：start 后面有 end → 不算开着', openCompaction(mk(['compaction/start', 'compaction/summary', 'compaction/end'])) === null)
  const stuck = openCompaction(mk(['turn/start', 'compaction/start', 'compaction/summary']))
  check('openCompaction：只有 start 没有 end → 认为开着', stuck && stuck.compactionId === 'c1' && stuck.seq === 1)
  check('openCompaction：被 session/end-seed 认领成孤儿 → 不算开着', openCompaction(mk(['compaction/start', 'session/end-seed'])) === null)
  check('openCompaction：没有日志 → null', openCompaction({}) === null && openCompaction(null) === null)
  const snap = (types) => {
    const events = types.map((t, i) => ({ seq: i, type: t, data: { compactionId: 'c1' } }))
    return { snapshotEvents: () => events }
  }
  const stuckBySnapshot = openCompaction(snap(['turn/start', 'compaction/start', 'compaction/summary']))
  check('openCompaction：只有 snapshotEvents 没有 log 也能认出未闭合事务', stuckBySnapshot && stuckBySnapshot.compactionId === 'c1' && stuckBySnapshot.seq === 1,
    JSON.stringify(stuckBySnapshot))
}

// 第二十组：含空节点的原文区，成本要按"空节点 = 0"算，不能整段算成量不出来。
// 否则 canCompressZone 永远说可压、绕过 300 token 闸门，而 compress 一比就永久拒（疑点 a 的真形态）。
{
  const mkZones = (chars) => ({
    currentTurn: 4,
    outlineFault: null,
    zones: { l0: [{ seq: 1, turn: 1 }, { seq: 2, turn: 1 }, { seq: 3, turn: 2 }], l1: [], l2: [], l3: [] },
    messageFor: (seq) => (seq === 2 ? null : { role: 'user', content: [{ type: 'text', text: '字'.repeat(chars) }] }),
    imagePricer: null,
  })
  check('空节点算 0：整段才 60 token → 不够 300，不算可压', canCompressZone(mkZones(30), 'l0', 0) === false)
  check('对照：同样的结构换成大段原文 → 可压', canCompressZone(mkZones(400), 'l0', 0) === true)
}

// 第二十一组：C2 的两条新口径与 C4 的空消息成本。
{
  // 真检查点前面还有原文：按原文处理（不进 L3、也不收进 L1），否则 l0/l1 两个区间互相污染。
  const beforeLog = []
  const beforeCheckpoint = {
    role: 'user', content: [{ type: 'text', text: '宿主压缩摘要' }],
    source: { kind: 'compact-checkpoint', compactionId: 'host1' },
  }
  const beforeSessionLog = new Array(9001).fill(null)
  beforeSessionLog[1] = { type: 'compaction/start', data: { compactionId: 'host1' } }
  // 真实宿主形状：sourceEventSeqs 在事件顶层，且检查点的 [0] 是 compaction/start（不是消息）。
  beforeSessionLog[9000] = {
    type: 'user/message',
    data: beforeCheckpoint,
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 },
    sourceEventSeqs: [1, 2, 3, 4],
  }
  const beforeSession = {
    surface: { nodes: [5, 10, 9000] },
    log: beforeSessionLog,
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: '早先的问题' }] },
      beforeCheckpoint,
    ],
  }
  const beforeZones = readZones({ get: () => null }, beforeSession, null, (e, d) => beforeLog.push([e, d]))
  check(
    '真检查点前面还有原文：当成原文、不升 L3（设计约束）',
    beforeZones.zones.l3.length === 0 && beforeZones.zones.l1.length === 0 && beforeZones.zones.l0.some((n) => n.seq === 9000),
    JSON.stringify({ l0: beforeZones.zones.l0.length, l1: beforeZones.zones.l1.length, l3: beforeZones.zones.l3.length }),
  )
  check('这种情形记一条 foreign-block-as-raw', beforeLog.some(([e]) => e === 'foreign-block-as-raw'), JSON.stringify(beforeLog.map(([e]) => e)))
  const rawEntry = beforeZones.zones.l0.find((n) => n.seq === 9000)
  check('当成原文的检查点 originSeq 不取 log-only 的 compaction/start（退回节点自己的 seq）', !!rawEntry && rawEntry.originSeq === 9000, JSON.stringify(rawEntry))

  // 回归修复 R2：这条"有来历但前面还有内容"的日志要按节点去重，不能每个 pre-step 刷一条。
  for (let i = 0; i < 3; i += 1) readZones({ get: () => null }, beforeSession, null, (e, d) => beforeLog.push([e, d]))
  const asRawTimes = beforeLog.filter(([e]) => e === 'foreign-block-as-raw').length
  check('foreign-block-as-raw 同一个节点只记一次（三个 pre-step 也只一条）', asRawTimes === 1, String(asRawTimes))
  // C4：空消息按 0 计，不能抛。
  check('costOfMessage 收到 null 时按 0 计（空节点不该让地图崩）', costOfMessage({}, null) === 0)
}

// 回归修复：缺轮与空轮要用不同的拒绝文案。
const missZones = {
  currentTurn: 5,
  outlineFault: null,
  turnStarts: [{ turn: 1, seq: 9 }, { turn: 2, seq: 19 }, { turn: 3, seq: 29 }, { turn: 5, seq: 49 }],
  turnStartIndex: new Map([[1, 0], [2, 10], [3, 20], [4, 40]]),
  nodeIndex: new Map([[9, 0], [19, 10], [29, 20], [49, 40]]),
  turnNotes: [{ turn: 4, reason: 'missing' }],
  zones: {
    l0: [{ seq: 11, turn: 1 }, { seq: 21, turn: 2 }, { seq: 31, turn: 3 }, { seq: 51, turn: 5 }],
    l1: [],
    l2: [],
    l3: [],
  },
}
const missAnchor = resolveTurnAnchor(missZones, 'T4', 0)
check('缺轮当 to：说清"这是缺轮、不能当 to"并列出缺的轮号',
  missAnchor.ok === false && /缺轮/.test(missAnchor.reason) && /T4/.test(missAnchor.reason),
  JSON.stringify(missAnchor))
// 这里是「能写什么」，必须扣掉缺轮号：T4 是缺轮，可写上界只能到 T3（回归修复）。
check('缺轮当 to 时给出可写的真实区间（不含缺轮号）', /现在能写的是 T1–T3/.test(missAnchor.reason) && !/T1–T4/.test(missAnchor.reason), missAnchor.reason)

// 第二十二组：物理切点 vs 可写的 to（回归修复）
{
  const zones = {
    currentTurn: 5,
    zones: { l0: [{ seq: 1, turn: 1 }, { seq: 2, turn: 2 }, { seq: 3, turn: 3 }], l1: [], l2: [], l3: [] },
    turnNotes: [{ turn: 3, reason: 'missing' }],
  }
  check('物理切点落在缺轮上：可写的 to 要退到 T2', writableTo(zones, 0) === 2)
  check('物理切点仍在 T3（缺轮内容要跟着前一轮一起被带走）', lastCompressibleTurn(zones, 0) === 3)
  const noMissing = { ...zones, turnNotes: [] }
  check('没有缺轮时两者一致', writableTo(noMissing, 0) === 3)
  const allMissing = { currentTurn: 2, zones: { l0: [{ seq: 1, turn: 1 }], l1: [], l2: [], l3: [] }, turnNotes: [{ turn: 1, reason: 'missing' }] }
  check('退到 0 就没有可写的 to', writableTo(allMissing, 0) === null)
  // 空轮（有 turn/start、表层上没有这一轮的正文）同样写不得：可写的 to 要往回落一格。
  // 回归修复：以前只退缺轮，模型照地图写空轮号必吃一次拒绝。
  // fixture 必须让「空轮」真的落在 cutoff 上，否则 lastCompressibleTurn 的 lastRaw 夹一下，
  // 新旧实现同值、断言空转（回归修复）。这里 T3 有 turn/start 但表层没有它的原文：
  // 物理切点=3（T3 的内容跟着前一轮被带走），可写的 to 必须退到 2。
  const emptyTurnZones = { currentTurn: 4, zones: { l0: [{ seq: 1, turn: 1 }, { seq: 2, turn: 2 }, { seq: 3, turn: 4 }], l1: [], l2: [], l3: [] }, turnNotes: [] }
  check('空轮也算写不得：可写的 to 往回落一格，物理切点不动',
    writableTo(emptyTurnZones, 0) === 2 && lastCompressibleTurn(emptyTurnZones, 0) === 3,
    `${String(writableTo(emptyTurnZones, 0))} / ${String(lastCompressibleTurn(emptyTurnZones, 0))}`)
}

// 第二十三组：空轮与缺轮是两件事，文案要分开（回归修复）
{
  const emptyTurnZones = {
    currentTurn: 4,
    zones: { l0: [{ seq: 3, originSeq: 3, turn: 1 }], l1: [], l2: [], l3: [] },
    turnStarts: [{ turn: 1, seq: 1 }, { turn: 2, seq: 3 }, { turn: 3, seq: 5 }],
    turnStartIndex: new Map([[1, 0], [2, 2], [3, 4]]),
    turnNotes: [],
    nodes: [3],
  }
  const empty = resolveTurnAnchor(emptyTurnZones, 'T2')
  check('空轮：说「表层上已经没有原文了（空轮）」并给出能写的 to',
    empty.ok === false && /（空轮）/.test(empty.reason) && /能写的 to 只有 T1/.test(empty.reason)
      && !/最后一个可压的位置/.test(empty.reason), empty.reason)
  check('空轮不说“缺轮”那套话', !/缺轮/.test(empty.reason), empty.reason)

  // 关键回归：T3 是空轮，但 T4 还有原文时，不能只说“最后能压 T1”——
  // 那会让模型以为 T4 写不得。只给最早/最远两端事实，不写 T1–T4 这种连续区间
  //（SPEC §6：区间会被模型整串抄进 to，而且区间里夹着空轮会自相矛盾）。
  const emptyWithLaterZones = {
    currentTurn: 5,
    zones: { l0: [{ seq: 1, turn: 1 }, { seq: 2, turn: 2 }, { seq: 3, turn: 4 }], l1: [], l2: [], l3: [] },
    turnStarts: [{ turn: 1, seq: 1 }, { turn: 2, seq: 3 }, { turn: 3, seq: 5 }, { turn: 4, seq: 7 }],
    turnStartIndex: new Map([[1, 0], [2, 2], [3, 4], [4, 6]]),
    turnNotes: [],
    nodes: [5],
  }
  const later = resolveTurnAnchor(emptyWithLaterZones, 'T3')
  check('空轮：给最早/最远两端事实，不写连续区间',
    later.ok === false && /（空轮）/.test(later.reason)
      && /能写的 to 最早是 T1，最远是 T4/.test(later.reason)
      && !/T1[–-]T4/.test(later.reason) && !/最后一个可压的位置/.test(later.reason),
    later.reason)
  check('空轮：点明被拒的 T3 本身不能当 to', /T3 本身以及其它写不得的轮号都不能当 to/.test(later.reason), later.reason)
  check('空轮文案不混入“缺轮”那套话', !/缺轮/.test(later.reason), later.reason)
}


// 第二十四组：首界标之前的无主原文（回归修复）
{
  const um = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
  const sess = {
    surface: { nodes: [1, 3] },
    log: [
      undefined,
      { type: 'user/message', data: um('T1 之前的问题（轮次记录丢了）') },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: um('T2 的问题') },
    ],
    deriveMessages: () => [um('T1 之前的问题（轮次记录丢了）'), um('T2 的问题')],
    deriveEventMessage: (e) => (e && e.data) || null,
    requestContext: () => ({ contextWindow: 100000 }),
  }
  const z = readZones({ get: () => null }, sess, null, () => {})
  check('首界标之前的原文记进 orphan（不是静默消失）', !!z.orphan && z.orphan.count === 1, JSON.stringify(z.orphan))
}
check('块头能读回「T?–T2」这种下界未知的写法', JSON.stringify(parseHeader('〔L1｜T?–T2｜ev 1–4〕标题').meta.turns) === '[null,2]')
check('块头能读回「ev 9–12+」这种事件号上界只是下限的写法（写得出就要读得回）', (() => { const m = parseHeader('〔L3｜T1–T2｜ev 9–12+〕标题').meta; return JSON.stringify(m.events) === '[9,12]' && m.eventsOpen === true })())

// 回归修复：标记补轮会改写 starts，currentTurn 必须跟着重算——
// 否则地图说"当前第 N 轮"、而 T{N} 早已结束，最近一整轮压不了。
{
  const healSession = {
    surface: { nodes: [5, 10, 20, 30, 40] },
    deriveMessages: () => [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: '〔轮次标记〕本轮 T1' }], source: { kind: 'ebbing-context-marker' } },
      { role: 'user', content: [{ type: 'text', text: '第 2 轮的原文' }] },
      { role: 'user', content: [{ type: 'text', text: '〔轮次标记〕本轮 T3' }], source: { kind: 'ebbing-context-marker' } },
      { role: 'user', content: [{ type: 'text', text: '第 3 轮的原文' }] },
    ],
  }
  const healCtx = {
    get: (name) => (name === 'sessionProjections'
      ? { stateOf: () => ({ turns: [{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }] }) }
      : null),
  }
  const hz = readZones(healCtx, healSession)
  check('标记补进来的轮要更新 currentTurn（否则最近一轮永远压不了）',
    hz.currentTurn === 3 && hz.turnStarts.some((s) => s.turn === 3),
    JSON.stringify({ currentTurn: hz.currentTurn, starts: hz.turnStarts }))
  check('补轮之后 T2 被认成"已结束"（不再报"还没结束"）',
    resolveTurnAnchor(hz, 'T2').ok === true, JSON.stringify(resolveTurnAnchor(hz, 'T2')))
}

// 路由来源的顺序：agent.model.current() → session.requestContext() → agent.options。
// rc.1 起第一条才是"记录下来的选择"，options 只是回退（model-selection.ts:105-115）。
{
  const agent = {
    model: { current: () => ({ provider: 'p-model', model: 'm-model' }) },
    options: { provider: 'p-options', model: 'm-options' },
  }
  const session = { requestContext: () => ({ provider: 'p-req', model: 'm-req' }) }
  check('路由优先 agent.model.current()', JSON.stringify(routeOf(agent, session)) === JSON.stringify({ provider: 'p-model', model: 'm-model' }),
    JSON.stringify(routeOf(agent, session)))
  check('没有 model.current 时退回 requestContext',
    JSON.stringify(routeOf({ options: { provider: 'p-options' } }, session)) === JSON.stringify({ provider: 'p-req', model: 'm-req' }))
  check('两者都没有才用 options',
    JSON.stringify(routeOf({ options: { provider: 'p-options', model: 'm-options' } }, {})) === JSON.stringify({ provider: 'p-options', model: 'm-options' }))
  check('全都没有返回 null', routeOf(null, null) === null)
  check('model.current 抛错时安静退回', JSON.stringify(routeOf({ model: { current() { throw new Error('x') } }, options: { provider: 'p' } }, session)) === JSON.stringify({ provider: 'p-req', model: 'm-req' }))
}
// —— 成本闸门（用户 2026-11-05 第 2 条）：可压区间的合计盖不住改写开销时，这一层判为不可压 ——
// 死锁场景：L1 恰好 2 块、每块 116 token → 能压的只有第一块，116 < 改写开销，
// compress 一定回「压完反而更大」；提醒若照发，模型每轮都要撞一次。
const gateZones = (sizesByKey) => {
  const size = new Map()
  let seq = 1
  const mk = (key, sizes) => sizes.map((n) => {
    const s = seq++
    size.set(s, n)
    return { seq: s, tier: key === 'l3' ? 3 : key === 'l2' ? 2 : 1 }
  })
  const l1 = mk('l1', sizesByKey.l1 || [])
  const l2 = mk('l2', sizesByKey.l2 || [])
  const l3 = mk('l3', sizesByKey.l3 || [])
  const l0 = mk('l0', sizesByKey.l0 || [])
  return {
    nodes: [...l1, ...l2, ...l3, ...l0].map((b) => b.seq),
    messages: [],
    zones: { l1, l2, l3, l0 },
    // 让每个块正文的"自估价"正好等于 n（新密度：中文 0.6 token/字）：
    // floor(n / 0.6) 个字乘 0.6 向上取整后仍是 n。用例里的数字因此仍是 token 数。
    messageFor: (s) => ({ role: 'user', content: [{ type: 'text', text: '摘'.repeat(Math.max(1, Math.floor((size.get(s) || 0) / 0.6))) }] }),
    currentTurn: 99,
  }
}
{
  const tiny = gateZones({ l1: [116, 116] })
  check('L1 两块各 116：可压区间盖不住改写开销 → 判为不可压', worthCompressing(tiny, 'l1') === false,
    JSON.stringify(zoneRangeCost(tiny, 'l1')))
  // 关键：级联用的 canCompressZone 必须给出同一个答案，否则地图说"暂不可用"、回执说"必须压它"。
  check('级联判据与叫醒判据同源：canCompressZone(l1) 也必须是 false', canCompressZone(tiny, 'l1') === false)
  check('zoneRangeCost 只算能压的那一段（最后一块不能压）', zoneRangeCost(tiny, 'l1') === 116)
  const enough = gateZones({ l1: [200, 200] })
  check('L1 第一块 200 > 开销：照旧可压', worthCompressing(enough, 'l1') === true)
  const atFloor = gateZones({ l1: [139, 139] })
  check('B3：首段正好 139（拼装地板）仍不可压——非空 title/summary 还要 2 token 且必须严格变小',
    zoneRangeCost(atFloor, 'l1') === 139 && canCompressZone(atFloor, 'l1') === false && worthCompressing(atFloor, 'l1') === false)
  const atThreshold = gateZones({ l1: [141, 141] })
  check('B3：首段 141 起才是真可写下限（minimumCompressibleCost = productFloor + 2）',
    minimumCompressibleCost('l1', {}) === 141 && canCompressZone(atThreshold, 'l1') === true && worthCompressing(atThreshold, 'l1') === true)
  check('B3：关闭会话搜索要求后有效下限仍 +2（129→131）', minimumCompressibleCost('l1', { requireSessionQuery: false }) === 131)
  const l3tiny = gateZones({ l3: [117] })
  check('L3 单块 117：整区压成一块也盖不住开销 → 不可压', worthCompressing(l3tiny, 'l3') === false)
  const l3ok = gateZones({ l3: [400, 300] })
  check('L3 两块合计 700：可压', worthCompressing(l3ok, 'l3') === true)
  check('地板：块层 139（会话搜索开）/ 129（关）', productFloor('l1', {}) === 139 && productFloor('l1', { requireSessionQuery: false }) === 129)
check('地板：l0 多一行交界声明 +14', productFloor('l0', {}) === 153 && productFloor('l0', { requireSessionQuery: false }) === 143)
check('地板：区间里每张图 +27（关掉会话搜索 +16）', productFloor('l2', {}, 2) === 139 + 54 && productFloor('l2', { requireSessionQuery: false }, 1) === 145)
check('地板常量与函数一致（改一处漏一处会红）', PRODUCT_FLOOR.blockQuery === 139 && PRODUCT_FLOOR.l0Extra === 14)
check('writableTurns 给出真正可写的全部轮号（去重、升序、不含空轮/缺轮）',
  writableTurns({ currentTurn: 5, turnStarts: [], turnNotes: [{ turn: 3, reason: 'missing' }], zones: { l0: [{ seq: 1, turn: 1 }, { seq: 2, turn: 2 }, { seq: 3, turn: 3 }, { seq: 4, turn: 4 }, { seq: 5, turn: 1 }] } }, 0).join(',') === '1,2,4')
}

// 2026-11-09：锚点写错时的拒因也不能再让人去抄一个固定示例轮号（与 compress 的 checkShape 同一类坑）。
const badAnchor = resolveTurnAnchor(zones, '117')
check('轮号写成纯数字时拒因指向地图、不出现示例轮号',
  badAnchor.ok === false && badAnchor.reason.includes('地图') && !/T\d/.test(badAnchor.reason), badAnchor.reason)


// 2026-11-12 用户 E 待办：占用达到总长线（triggerPct，默认 75%）时 keepTurns 运行时按 0，降下去恢复。
{
  const cfg = { keepTurns: 2, triggerPct: 0.75 }
  check('总长线 = triggerPct（不是实际输入上限，也不是三层预算合计）',
    keepTurnsState(cfg, { used: 100000, budget: 100000 }).line === 0.75)
  const atLine = keepTurnsState(cfg, { ratio: 0.75, used: 75000, budget: 100000 })
  check('占用恰好达到总长线：运行时 keepTurns=0，且保留配置值',
    atLine.value === 0 && atLine.configured === 2 && atLine.auto === true, JSON.stringify(atLine))
  const under = keepTurnsState(cfg, { ratio: 0.749, used: 74900, budget: 100000 })
  check('占用未到线：仍按配置 keepTurns=2', under.value === 2 && under.auto === false, JSON.stringify(under))
  const back = keepTurnsState(cfg, { ratio: 0.5, used: 50000, budget: 100000 })
  check('占用降回线下：自动恢复配置值', back.value === 2 && back.auto === false, JSON.stringify(back))
  check('取不到用量/比例/线时不启用自动降 0（缺 keepTurns 退回默认 2）',
    keepTurnsState(cfg, null).value === 2
      && keepTurnsState(cfg, { used: 999999 }).value === 2
      && keepTurnsState({ triggerPct: 0.75 }, null).value === 2
      && keepTurnsState({ keepTurns: 2 }, { ratio: 0.99 }).value === 2)
  check('ratio 缺失时用 used / budget 兜底判断（仍是同一条线）',
    keepTurnsState(cfg, { used: 80000, budget: 100000 }).value === 0)
  check('低于总长线时真实三层预算（0.19）和增长配置都不参与（只看 triggerPct）',
    keepTurnsState({ keepTurns: 2, triggerPct: 0.75, budget: { l1: 0.10, l2: 0.06, l3: 0.03 }, notice: { growthTokens: 1 } },
      { ratio: 0.5, used: 50000, budget: 100000 }).value === 2)
}

// 2026-12-21：层级倒挂自检必须对空节点透明，否则块间夹一个空 system 就会被误报成
// “原文区下面还压着块”。同时保留真正的倒挂报错（负向）。
{
  const blockInfo = (title) => ({ kind: 'block', block: { tier: 1, title, foreign: false } })
  const healthy = {
    nodes: [1, 2, 3],
    info: new Map([[1, blockInfo('a')], [2, { kind: 'empty' }], [3, blockInfo('b')]]),
  }
  check('zoneOrderFault 跳过块间空节点，不误报倒挂', zoneOrderFault(healthy) === null, String(zoneOrderFault(healthy)))
  const inverted = {
    nodes: [1, 2, 3],
    info: new Map([[1, { kind: 'raw' }], [2, blockInfo('b')], [3, { kind: 'empty' }]]),
  }
  check('原文下面压着块时 zoneOrderFault 仍报红',
    typeof zoneOrderFault(inverted) === 'string' && /原文区下面还压着一块/.test(zoneOrderFault(inverted)),
    String(zoneOrderFault(inverted)))
}

// 2026-12-21 守卫：exact 说“空”的节点数不能超过 deriveMessages() 实际跳过的消息数。
// 超过说明两份宿主投影分叉；必须丢弃 exact，退回旧对齐，而不是把真实消息当空节点遮掉。
{
  const guardLog = []
  guardLog[5] = { seq: 5, type: 'system/message', data: blockMessages[0] }
  guardLog[9000] = { seq: 9000, type: 'user/message', data: blockMessages[1] }
  guardLog[50] = { seq: 50, type: 'user/message', data: blockMessages[2] }
  guardLog[60] = { seq: 60, type: 'assistant/message', data: { message: blockMessages[3] } }
  const guardDerive = (event) => {
    if (!event) return null
    if (event.seq === 50) return null // 故意与 deriveMessages 分叉：消息里有、exact 说没有
    if (event.type === 'system/message' || event.type === 'user/message') return event.data || null
    if (event.type === 'assistant/message') return (event.data && event.data.message) || null
    return null
  }
  const guardSession = {
    surface: { nodes: [5, 9000, 50, 60] },
    log: guardLog,
    deriveMessages: () => blockMessages,
    deriveEventMessage: guardDerive,
  }
  const gz = readZones(ctx, guardSession)
  check('exact 比 deriveMessages 多判空时丢弃 exact：真实消息回到原文区，不被当 empty',
    gz.aligned === true && gz.info.get(50).kind === 'raw'
      && gz.zones.l0.some((n) => n.seq === 50), JSON.stringify(gz.info.get(50)))

  const ambSession = {
    surface: { nodes: [5, 9000, 50, 60] },
    log: guardLog,
    deriveMessages: () => blockMessages.slice(0, 3),
    deriveEventMessage: (event) => (event && event.seq !== 50 && event.seq !== 60 ? guardDerive(event) : null),
  }
  const az = readZones(ctx, ambSession)
  check('exact 与 deriveMessages 分叉且数量不等、已有块时退回 ambiguous',
    az.ambiguous === true && az.aligned === false, JSON.stringify({ ambiguous: az.ambiguous, aligned: az.aligned }))

  // 同条数错位：exact 把一条带正文的 user/message 说成 null，deriveMessages 恰好漏掉
  // 另一条块消息——null 数（1）等于节点/消息差（1），只比条数的旧守卫会放行，
  // 于是真实原文被记成 empty，随后 impureRange 对 empty 透明会把它一起压掉。
  const realUser = { role: 'user', content: [{ type: 'text', text: '真实用户原文' }] }
  const blockTwo = {
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'c2' },
    content: [{ type: 'text', text: '〔L1｜T2｜ev 10–18〕二' }],
  }
  const misLog = []
  misLog[5] = { seq: 5, type: 'system/message', data: { message: blockMessages[0] } }
  misLog[10] = { seq: 10, type: 'user/message', data: blockMessages[1] }
  misLog[20] = { seq: 20, type: 'user/message', data: realUser }
  misLog[30] = { seq: 30, type: 'user/message', data: blockTwo }
  const misSession = {
    surface: { nodes: [5, 10, 20, 30] },
    log: misLog,
    // 3 条消息（少了 blockTwo），节点 4 个 → 差 1；exact 只在 20 说 null → null 数也是 1。
    deriveMessages: () => [blockMessages[0], blockMessages[1], realUser],
    deriveEventMessage: (event) => {
      if (!event) return null
      if (event.seq === 20) return null // 故意说错：这条是带正文的 user/message
      return event.type === 'system/message' ? event.data.message : event.data
    },
  }
  const mz = readZones(ctx, misSession)
  check('同条数错位时也丢弃 exact：带正文的 user/message 不能当空节点被遮掉',
    mz.aligned === false && mz.ambiguous === true
      && mz.info.get(20).kind === 'raw' && mz.zones.l0.some((n) => n.seq === 20),
    JSON.stringify({ aligned: mz.aligned, ambiguous: mz.ambiguous, kind: mz.info.get(20) }))
}

// 2026-12-21：宿主判空用的是 content.length === 0，并不要求 content 是数组。
// content 为非空字符串时宿主会派生出真消息；exact 这时候说 null 也是分叉，不能放行。
{
  const sysMessage = { role: 'system', content: [{ type: 'text', text: 'sys' }] }
  const stringContent = { role: 'assistant', content: '非空的字符串内容' }
  const nl = []
  nl[5] = { seq: 5, type: 'system/message', data: { message: sysMessage } }
  nl[20] = { seq: 20, type: 'assistant/message', data: { message: stringContent } }
  const ns = {
    surface: { nodes: [5, 20] },
    log: nl,
    deriveMessages: () => [sysMessage],
    deriveEventMessage: (event) => (event && event.seq === 20 ? null : (event && event.data && event.data.message) || null),
  }
  const nz = readZones({ get: () => null }, ns)
  check('非数组 content（length>0）判 null 也算分叉：丢弃 exact，不能当空节点',
    nz.aligned === false && nz.info.get(20).kind === 'raw',
    JSON.stringify({ aligned: nz.aligned, kind: nz.info.get(20) }))
}

// 2026-12-21：退化路径（aligned=false）下 messageFor 对所有节点返回 null 是“量不出来”，
// 不是“空节点 = 0 成本”。若按 0 累加，整段原文会被误判为低于 240 门槛、canCompressZone=false。
{
  const bigText = '字'.repeat(3000)
  const degradedMessages = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: bigText }] },
    { role: 'assistant', content: [{ type: 'text', text: bigText }] },
  ]
  const degradedLog = []
  degradedLog[3] = { seq: 3, type: 'turn/start', data: { turn: 1 } }
  degradedLog[5] = { seq: 5, type: 'system/message', data: { message: degradedMessages[0] } }
  degradedLog[10] = { seq: 10, type: 'user/message', data: degradedMessages[1] }
  degradedLog[20] = { seq: 20, type: 'assistant/message', data: { message: degradedMessages[2] } }
  degradedLog[25] = { seq: 25, type: 'turn/start', data: { turn: 2 } }
  degradedLog[30] = { seq: 30, type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }
  const degradedSession = {
    surface: { nodes: [5, 10, 20, 30] },
    log: degradedLog,
    // 没有 deriveEventMessage：exact 不可用；消息比节点少 1 → 退化路径。
    deriveMessages: () => degradedMessages.slice(),
  }
  const dz = readZones({ get: () => null }, degradedSession)
  check('退化路径 messageFor=null 是量不出来：l0 成本为 Infinity、结构上仍可压（不是 0 成本）',
    dz.aligned === false && dz.ambiguous === false
      && l0CostOf(dz, 0).cost === Infinity
      && canCompressZone(dz, 'l0', 0) === true,
    JSON.stringify({ aligned: dz.aligned, cost: l0CostOf(dz, 0).cost, can: canCompressZone(dz, 'l0', 0) }))
}
// 失败判定必须放在文件末尾：以前它被放在中间，后面那批断言失败也不会让进程非零退出。
// 2026-12-29 用户要求：L1/L2/L3 的最小可压占比（默认 45%，0 关闭），到总长线时按 0。
{
  const block = (text) => ({ seq: 1, text })
  const zonesAt = (text, count = 1) => ({
    zones: {
      l1: Array.from({ length: count }, (_, i) => ({ seq: i + 1, text })),
      l2: [], l3: [],
    },
  })
  const cfgBase = { budget: { l1: 0.1, l2: 0.06, l3: 0.03 }, triggerPct: 0.75 }
  const cfg = { ...cfgBase, minCompressPct: { l1: 45, l2: 45, l3: 45 } }
  // 150 个汉字≈90 token；窗口 2000 × budget.l1 0.1 = 200，45% = 90。
  const at = minCompressState(zonesAt('字'.repeat(150)), 'l1', cfg, null, 2000)
  check('最小可压占比：恰好 45% 时不算低于门槛',
    at.configured === 45 && at.used === 90 && at.cap === 200 && at.pct === 45 && at.blocked === false,
    JSON.stringify(at))
  const below = minCompressState(zonesAt('字'.repeat(148)), 'l1', cfg, null, 2000)
  check('最小可压占比：低于 45% 时 blocked（整层自估已用 ÷ 本层预算上限）',
    below.used === 89 && below.blocked === true, JSON.stringify(below))
  const defaults = { budget: cfgBase.budget }
  check('三层默认最小可压占比都是 45%',
    ['l1', 'l2', 'l3'].every((key) => minCompressState({ zones: { l1: [], l2: [], l3: [] } }, key, defaults, null, 2000).configured === 45))
  const off = minCompressState(zonesAt(''), 'l1', { ...cfg, minCompressPct: { l1: 0, l2: 45, l3: 45 } }, null, 2000)
  check('某层阈值设 0 时该层关闭门槛', off.configured === 0 && off.blocked === false, JSON.stringify(off))
  const noWindow = minCompressState(zonesAt('字'.repeat(150)), 'l1', cfg, null, null)
  check('读不到本层上限时不误判为低于门槛（无法判断）',
    noWindow.evaluable === false && noWindow.blocked === false && noWindow.cap === null, JSON.stringify(noWindow))
  const line = minCompressState(zonesAt('字'.repeat(10)), 'l1', cfg, { ratio: 0.75, used: 750, budget: 1000 }, 1000)
  check('占用达到总长线时最小可压占比按 0 生效（不写回配置）',
    line.configured === 45 && line.effective === 0 && line.atLine === true && line.blocked === false, JSON.stringify(line))
  const offLine = minCompressState(zonesAt('字'.repeat(10)), 'l1', cfg, { used: 749, budget: 1000 }, 1000)
  check('未到总长线时仍按配置门槛；ratio 缺失可由 used/budget 推导',
    offLine.effective === 45 && offLine.atLine === false && offLine.blocked === true, JSON.stringify(offLine))

  // canCompressZone / worthCompressing 共用同一门槛：不传 gate 时保留旧行为。
  const two = zonesAt('字'.repeat(250), 2) // 每块 150、整层 300（含最后一块）
  const bigCap = { ...cfg, budget: { ...cfg.budget, l1: 0.2 }, requireSessionQuery: true }
  const gateUnder = { usage: { ratio: 0.10, used: 100, budget: 10000 }, window: 10000 }
  check('canCompressZone：低于阈值且有 gate 时判不可压；没传 gate 时保留旧判',
    canCompressZone(two, 'l1', 0, bigCap, gateUnder) === false
      && canCompressZone(two, 'l1', 0, bigCap) === true
      && worthCompressing(two, 'l1', 0, bigCap, gateUnder) === false)
  const gateLine = { usage: { ratio: 0.75, used: 7500, budget: 10000 }, window: 10000 }
  check('canCompressZone：同一层在到总长线后放行（阈值按 0）',
    canCompressZone(two, 'l1', 0, bigCap, gateLine) === true)
  const wide = minCompressState(two, 'l1', bigCap, gateUnder.usage, gateUnder.window)
  check('整层已用包含最后一块（不是只算可压段）', wide.used === 300 && wide.blocked === true, JSON.stringify(wide))
}

// 失败判定必须放在文件末尾：以前它被放在中间，后面那批断言失败也不会让进程非零退出。
if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log(`blocks 断言测试全部通过（${total} 项）`)
