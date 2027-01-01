// compress-e2e.test.mjs —— runCompress 端到端单测（假宿主，不碰生产代码）
//
// 跑法：node plugin/test/compress-e2e.test.mjs   （退出码 0 = 全过）
//
// 被测：plugin/lib/compress.js 的 runCompress(ctx, agent, args, config, log)。
// 它走完整条链：查会话 → 格式校验 → 并发检查 → 许可证 → 未闭合事务预检 →
// 读表层算区间 → 整批预演 → 落盘（四条事件）→ 回执。
//
// 假宿主约定（照 plugin/test/prestep.test.mjs 的 fakeCtx / fakeSession 风格）：
//   · session.log 是稀疏数组，log[seq] = event（seq 从 1 起，log[0] 留洞）；
//   · session.surface.nodes 是有序事件号（表层），append 时按 surfaceOp 真维护：
//     'append' → push 新节点；{op:'replace',startSeq,endSeq} → splice 成一个新 seq；
//     无 surfaceOp（compaction/* 事务事件）→ 只进日志，不上表层；
//   · append 返回事件对象（带 .seq，runCompress 用 startEvent.seq）；
//   · deriveEventMessage / deriveMessages 提供逐节点精确投影，readZones 走 exact 路径；
//   · 许可证不绕过：用 license.js 的 issue() 对测试代理真发证（与 index.js 的
//     context_map 工具同一入口），每个用例用独立 agentId 隔离模块级 seen 表。
//
// 覆盖（任务规定的 6 条）：
//   1 成功路径（只压 l0）：四条事件、关键字段、回执数字、表层替换
//   2 整批预演不写任何东西（第一个键本可通过、第二个键在预演被拦）
//   3 收益校验拒绝时 0 事件
//   4 写 start 之后失败要补偿 end（绝不静默）
//   5 未闭合事务预检
//   6 并发第二个 compress 被拒

import { apply, receiptLines, RECEIPT_CONTINUE_LINE, RECEIPT_STOP_LINE } from '../index.js'
import { runCompress } from '../lib/compress.js'
import { minCompressState, parseHeader, readZones, openCompaction } from '../lib/blocks.js'
import { selfUsageOf } from '../lib/map.js'
import { issue } from '../lib/license.js'
import { DEFAULTS } from '../lib/config.js'
import { messageTokens } from '../lib/tokens.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 用例 29 会经真实 apply() 注册的 compress 工具写运行日志；把 DSH_HOME 指到临时目录，
// 不让测试的假 compress-ok / compress-rejected 行混进真机日志（回归修复）。
const testHome = mkdtempSync(join(tmpdir(), 'ec-e2e-home-'))
const savedHome = process.env.DSH_HOME
process.env.DSH_HOME = testHome
process.on('exit', () => {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  try { rmSync(testHome, { recursive: true, force: true }) } catch {}
})

let total = 0
let failed = 0

function check(name, cond, note) {
  total += 1
  if (cond) {
    console.log(`  ok  ${name}`)
  } else {
    failed += 1
    console.log(`FAIL  ${name}`)
    if (note !== undefined) {
      const text = typeof note === 'string' ? note : JSON.stringify(note)
      console.log(`      ${text}`)
    }
  }
}

const show = (v) => JSON.stringify(v)
const deepEq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// 宽字符（CJK 0.6 token/字，tokens.js 的 estimateTokens 口径；W(500) 约 300 token）
const W = (n, ch = '原') => ch.repeat(n)
// 兼容两种消息形态（宿主工厂 / 降级对象）取正文
const textOf = (m) => {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content)) return m.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('')
  return ''
}

/* ------------------------- 假宿主 ------------------------- */

const sysText = (t) => ({ role: 'system', content: [{ type: 'text', text: t }] })
const userText = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
const asstText = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] })
const checkpointBlock = (header, body, compactionId) => ({
  role: 'user',
  source: { kind: 'compact-checkpoint', compactionId },
  content: [{ type: 'text', text: `${header}\n${body}` }],
})
const toolCallMsg = (calls) => ({ role: 'assistant', content: calls })

function fakeSession() {
  const log = [] // log[seq] = event
  const nodes = [] // 表层：有序事件号
  const messages = [] // 与 nodes 一一对应的投影消息
  const appends = [] // 测试观察口：{ type, data, opts, seq }
  let nextSeq = 1

  const msgOf = (event) => {
    if (!event || typeof event !== 'object') return null
    if (event.type === 'user/message') return event.data || null
    if (event.type === 'system/message' || event.type === 'developer/message') {
      const message = event.data || null
      return message && (!Array.isArray(message.content) || message.content.length > 0) ? message : null
    }
    if (event.type === 'assistant/message') {
      const message = (event.data && event.data.message) || null
      return message && (!Array.isArray(message.content) || message.content.length > 0) ? message : null
    }
    if (event.type === 'tool/result') return (event.data && event.data.message) || null
    return null
  }

  const session = {
    log,
    appends,
    get surface() {
      return { nodes: nodes.slice() }
    },
    deriveMessages() {
      // 宿主会跳过派生为空的消息；夹具必须同口径，否则空节点/数量不等路径会假绿。
      return messages.filter(Boolean).slice()
    },
    deriveEventMessage(event) {
      return msgOf(event)
    },
    append(type, data, opts) {
      if (type === 'compaction/summary' && data && data.shadowedRange && Array.isArray(data.shadowedSeqs)) {
        const from = nodes.indexOf(data.shadowedRange.start)
        const to = nodes.indexOf(data.shadowedRange.end)
        if (from < 0 || to < from) {
          throw new Error(`假宿主：compaction/summary.shadowedRange ${data.shadowedRange.start}–${data.shadowedRange.end} 不在表层上`)
        }
        const expected = nodes.slice(from, to + 1)
        if (JSON.stringify(expected) !== JSON.stringify(data.shadowedSeqs)) {
          throw new Error('假宿主：compaction/summary.shadowedSeqs 与表层区间不逐项相等')
        }
      }
      const seq = nextSeq++
      const event = {
        type, data, seq,
        ...(opts && opts.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}),
        ...(opts && Array.isArray(opts.sourceEventSeqs) ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
      }
      log[seq] = event
      appends.push({ type, data, opts, seq })
      if (opts && opts.surfaceOp === 'append') {
        nodes.push(seq)
        messages.push(msgOf(event))
      } else if (opts && opts.surfaceOp && typeof opts.surfaceOp === 'object') {
        const start = nodes.indexOf(opts.surfaceOp.startSeq)
        const end = nodes.indexOf(opts.surfaceOp.endSeq)
        if (start < 0 || end < start) {
          throw new Error(`假宿主：surfaceOp.replace 找不到区间 ${opts.surfaceOp.startSeq}–${opts.surfaceOp.endSeq}`)
        }
        const shadowed = nodes.slice(start, end + 1)
        const sources = new Set(Array.isArray(opts.sourceEventSeqs) ? opts.sourceEventSeqs : [])
        const missing = shadowed.filter((node) => !sources.has(node))
        if (!Array.isArray(opts.sourceEventSeqs) || missing.length) {
          throw new Error(`假宿主：sourceEventSeqs 没有覆盖全部被遮节点（缺 ${missing.join(',')}）`)
        }
        nodes.splice(start, end - start + 1, seq)
        messages.splice(start, end - start + 1, msgOf(event))
      }
      return event
    },
  }

  // 布景工具：turn/start 是纯日志事件；node 同时进日志与表层；logOnly 只进日志。
  session.seed = {
    turnStart(turn) {
      const seq = nextSeq++
      log[seq] = { type: 'turn/start', data: { turn }, seq }
      return seq
    },
    node(type, message) {
      const seq = nextSeq++
      const event = { type, data: message, seq }
      log[seq] = event
      nodes.push(seq)
      messages.push(msgOf(event))
      return seq
    },
    logOnly(type, data) {
      const seq = nextSeq++
      log[seq] = { type, data, seq }
      return seq
    },
  }
  return session
}

function fakeCtx(session) {
  return {
    sessions: { get: () => session },
    // 宿主 token 计量器替身：逐节点 messageTokens（measureRange 消费 .nodes）
    tokenMeter: {
      measure(s) {
        const nodes = s.surface.nodes.map((seq) => {
          const tokens = messageTokens(s.log[seq] ? s.deriveEventMessage(s.log[seq]) : null)
          return { seq, tokens, heuristicTokens: tokens }
        })
        return { totalTokens: nodes.reduce((t, n) => t + n.tokens, 0), nodes }
      },
    },
    sessionProjections: { stateOf: () => null },
    get() {
      return undefined // 无 toolResultPruner、无投影源：走"读表层"的默认路径
    },
  }
}

// 用 license.js 的真实 issue 发证（与 index.js 的 context_map 工具同一入口，不绕过许可证）
function issueLicense(ctx, session, agent, log) {
  issue(agent.id, session, readZones(ctx, session, agent, log))
}

// keepTurns 0：测试布景里"上一轮"就是可压轮（runCompress 本身不校验 keepTurns 下限，
// 那是 config 层夹取的事：keepTurns 由 validateConfig/mergeConfig 夹到 1..50）。
const config = { ...DEFAULTS, keepTurns: 0 }
const agentFor = (id) => ({ id, options: { provider: 'deepseek', model: 'test-model' } })
const makeLogger = () => {
  const lines = []
  return { lines, fn: (event, data) => lines.push({ event, data }) }
}

/* ------------------------- 布景 ------------------------- */

// 布局A：系统头 + 两个原文轮（每轮 user+assistant）。
// 事件形状按宿主约定：user/system 事件的 data 就是消息，assistant 事件包 { message }。
// 表层 = [2,3,4,6,7]，currentTurn = 2；keepTurns 0 时可压区间 = 第 1 轮 = [3,4]。
function rawTwoTurns(lenA) {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', userText(W(lenA)))
  s.seed.node('assistant/message', { message: asstText(W(lenA)) })
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(120)))
  s.seed.node('assistant/message', { message: asstText(W(120)) })
  return s
}

function rawThreeTurns() {
  const s = rawTwoTurns(400)
  s.seed.turnStart(3)
  s.seed.node('user/message', userText(W(120)))
  s.seed.node('assistant/message', { message: asstText(W(120)) })
  return s
}

// 布局B：系统头 + 两块 L1 + 两个原文轮（3 轮）。
// 表层 = [2,3,4,6,7,9,10]，currentTurn = 3；keepTurns 0 时可压原文 = 第 2 轮 = [6,7]。
function blocksPlusRaw() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node(
    'user/message',
    checkpointBlock('〔L1｜T1–T1｜ev 3–3〕第一块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-old-1'),
  )
  s.seed.node(
    'user/message',
    checkpointBlock('〔L1｜T2–T2｜ev 5–5〕第二块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-old-2'),
  )
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(200)))
  s.seed.node('assistant/message', { message: asstText(W(200)) })
  s.seed.turnStart(3)
  s.seed.node('user/message', userText(W(200)))
  s.seed.node('assistant/message', { message: asstText(W(200)) })
  return s
}

// 布局C：L2 两块 + L1 两块 + 当前轮（没有可压原文）。
// 用来单独验最小可压占比：L2 够压、L1 低于门槛时不要求一起压 L1。
function mixedBlocks() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', checkpointBlock('〔L2｜T1–T2｜ev 3–4〕L2 第一块', W(600, '摘'), 'ic-mix-l2-1'))
  s.seed.node('user/message', checkpointBlock('〔L2｜T3–T4｜ev 5–6〕L2 第二块', W(200, '摘'), 'ic-mix-l2-2'))
  s.seed.node('user/message', checkpointBlock('〔L1｜T5–T6｜ev 7–8〕L1 第一块', W(300, '摘'), 'ic-mix-l1-1'))
  s.seed.node('user/message', checkpointBlock('〔L1｜T7–T8｜ev 9–10〕L1 第二块', W(300, '摘'), 'ic-mix-l1-2'))
  s.seed.turnStart(9)
  s.seed.node('user/message', userText('当前轮'))
  return s
}

/* ------------------------- 用例 ------------------------- */

// 用例 1：成功路径（只压 l0）
async function case1() {
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-1')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const args = { l0: { title: '第一阶段的结论', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  const a = session.appends

  check('1a · 恰好写了四条事件且顺序正确',
    a.length === 4 && a.map((x) => x.type).join(',') === 'compaction/start,compaction/summary,user/message,compaction/end',
    show(a.map((x) => x.type)))

  const ids = [
    a[0] && a[0].data && a[0].data.compactionId,
    a[1] && a[1].data && a[1].data.compactionId,
    a[2] && a[2].data && a[2].data.source && a[2].data.source.compactionId,
    a[3] && a[3].data && a[3].data.compactionId,
  ]
  check('1b · 四条事件带同一个 compactionId（ic- 前缀）',
    ids.every((x) => typeof x === 'string' && x.startsWith('ic-')) && ids[0] === ids[1] && ids[1] === ids[2] && ids[2] === ids[3],
    show(ids))

  check('1c · start.turn 等于开放轮（当前轮 2）', !!(a[0] && a[0].data && a[0].data.turn === 2), show(a[0] && a[0].data))

  check('1d · summary.shadowedSeqs 覆盖被遮节点 [3,4]',
    !!(a[1] && a[1].data && deepEq(a[1].data.shadowedSeqs, [3, 4])), show(a[1] && a[1].data))

  check('1e · summary.shadowedRange 首尾等于被遮区间',
    !!(a[1] && a[1].data && a[1].data.shadowedRange && a[1].data.shadowedRange.start === 3 && a[1].data.shadowedRange.end === 4),
    show(a[1] && a[1].data && a[1].data.shadowedRange))

  check('1f · summary 带 provider/model（来自 agent.options）',
    !!(a[1] && a[1].data && a[1].data.provider === 'deepseek' && a[1].data.model === 'test-model'),
    show(a[1] && a[1].data && [a[1].data.provider, a[1].data.model]))

  check('1g · summary.shadowedTokenCount 是宿主口径的正数',
    !!(a[1] && a[1].data && typeof a[1].data.shadowedTokenCount === 'number' && a[1].data.shadowedTokenCount > 0),
    show(a[1] && a[1].data && a[1].data.shadowedTokenCount))

  check('1h · user/message 的 surfaceOp 是 replace 且首尾等于被遮区间',
    !!(a[2] && a[2].opts && a[2].opts.surfaceOp && a[2].opts.surfaceOp.op === 'replace'
      && a[2].opts.surfaceOp.startSeq === 3 && a[2].opts.surfaceOp.endSeq === 4),
    show(a[2] && a[2].opts))

  check('1i · user/message 的 sourceEventSeqs = [start.seq, summary.seq, ...被遮节点]',
    !!(a[2] && a[2].opts && deepEq(a[2].opts.sourceEventSeqs, [a[0].seq, a[1].seq, 3, 4])),
    show(a[2] && a[2].opts && a[2].opts.sourceEventSeqs))

  check('1j · 最后一条是 compaction/end 且没有 error 字段',
    !!(a[3] && a[3].type === 'compaction/end' && a[3].data && !('error' in a[3].data)), show(a[3] && a[3].data))

  check('1k · 回执 ok === true', !!(result && result.ok === true), show(result))

  const r0 = result && result.results && result.results[0]
  check('1l · 回执带 savedTokens / shadowedTokenCount / shadowedCount 数字',
    !!(r0 && typeof r0.savedTokens === 'number' && r0.savedTokens > 0
      && typeof r0.shadowedTokenCount === 'number' && r0.shadowedTokenCount > 0
      && r0.shadowedCount === 2 && r0.key === 'l0'),
    show(r0))

  check('1m · 回执 compactionId 与事件一致', !!(r0 && ids[0] && r0.compactionId === ids[0]), show(r0))

  check('1n · 未达自估 100% 时显式压缩报告零剪枝副作用',
    !!(result && result.prunedChars === 0 && result.pruneUncertain === false), show(result))


  // 默认路径（requireSessionQuery 未关）必须在块尾点名会话搜索工具：
  // 回归修复 的变异 M2b 证明这条此前没人守——工具名一旦被删，CI 全绿。
  const l0Text = textOf(a[2] && a[2].data)
  check('1p · 默认路径的块尾点名 session_event_read（开关关掉才不点名）',
    l0Text.includes('原文还在日志里。') && l0Text.includes('用 session_event_read 按事件号读。'),
    l0Text.slice(-160))
  check('1o · 表层节点数按替换规则变化（5 → 4，被遮 seq 消失，新 seq 顶上）',
    deepEq(session.surface.nodes, [2, a[2].seq, 6, 7]) && !session.surface.nodes.includes(3) && !session.surface.nodes.includes(4),
    show(session.surface.nodes))

  const newMsg = session.log[a[2].seq] ? session.deriveEventMessage(session.log[a[2].seq]) : null
  check('1p2 · 新节点是一条 L1 检查点块（块头 〔L1｜T1｜ev 3–4〕+标题）',
    !!(newMsg && newMsg.role === 'user' && newMsg.source && newMsg.source.kind === 'compact-checkpoint'
      && textOf(newMsg).startsWith('〔L1｜T1｜ev 3–4〕第一阶段的结论')),
    show(newMsg && { role: newMsg.role, source: newMsg.source, head: textOf(newMsg).slice(0, 40) }))

  const zonesAfter = readZones(ctx, session, agent, logger.fn)
  check('1q · 重读表层：新块被归入 l1，原文区只剩第 2 轮 [6,7]',
    zonesAfter.zones.l1.length === 1 && zonesAfter.zones.l1[0].seq === a[2].seq
      && deepEq(zonesAfter.zones.l0.map((n) => n.seq), [6, 7]),
    show({ l1: zonesAfter.zones.l1.map((z) => z.seq), l0: zonesAfter.zones.l0.map((n) => n.seq) }))
}

// 用例 2：整批预演不写任何东西
// 批次 = {l1(本可通过), l0(收益不达标)}。写序按表层位置升序：l1 先、l0 后。
// 若没有"整批预演"这道闸，l1 的四条事件会先落盘；预演必须让整批一个字都不写。
async function case2() {
  const session = blocksPlusRaw()
  const agent = agentFor('e2e-agent-2')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const args = {
    l1: { title: '早期结论', summary: W(100, '摘'), to: '1' },
    l0: { title: '近期原文', summary: W(300, '压'), to: 'T2' }, // 300 token 摘要 > 120 token 原文
  }
  const result = await runCompress(ctx, agent, args, config, logger.fn)

  check('2a · 整批预演失败：ok === false 且 0 事件写入',
    !!(result && result.ok === false && session.appends.length === 0), show(result))

  check('2b · 原因说明是预演拦下整批（未写入分层摘要）',
    typeof (result && result.reason) === 'string' && result.reason.includes('整批预演'),
    result && result.reason)

  check('2c · 失败出在第二个键 l0（第一个键 l1 预演已通过）',
    typeof (result && result.reason) === 'string' && result.reason.includes('l0 压完反而更大'),
    result && result.reason)

  check('2d · 表层未被改动（连 l1 的替换也没有发生）',
    deepEq(session.surface.nodes, [2, 3, 4, 6, 7, 9, 10]), show(session.surface.nodes))
}

// 用例 3：收益校验拒绝时 0 事件
async function case3() {
  const session = rawTwoTurns(200) // 被压原文约 400 token（超过 300 的开销门槛）
  const agent = agentFor('e2e-agent-3')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const args = { l0: { title: '原文', summary: W(300, '压'), to: 'T1' } } // 摘要比原文还长
  const result = await runCompress(ctx, agent, args, config, logger.fn)

  check('3a · 收益校验拒绝：ok === false', !!(result && result.ok === false), show(result))

  check('3b · 一条事件都没写（appends.length === 0）',
    session.appends.length === 0, show(session.appends.map((x) => x.type)))

  check('3c · 原因提到「压完反而更大」并带两侧 token 数',
    typeof (result && result.reason) === 'string' && result.reason.includes('压完反而更大')
      && /被压 \d+ token/.test(result.reason) && /压后 \d+ token/.test(result.reason),
    result && result.reason)

  check('3d · 表层未被改动', deepEq(session.surface.nodes, [2, 3, 4, 6, 7]), show(session.surface.nodes))
}

// 用例 4：写 start 之后失败要补偿 end（绝不静默）
async function case4() {
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-4')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  // 宿主在写第二条（compaction/summary）时坏掉
  const realAppend = session.append
  session.append = (type, data, opts) => {
    if (type === 'compaction/summary') throw new Error('模拟宿主写盘失败：compaction/summary')
    return realAppend(type, data, opts)
  }
  const args = { l0: { title: '第一阶段的结论', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  const a = session.appends

  check('4a · ok === false', !!(result && result.ok === false), show(result))

  check('4b · 事件序列是 start → end（带 error），没有 user/message',
    a.length === 2 && a[0].type === 'compaction/start' && a[1].type === 'compaction/end'
      && !a.some((x) => x.type === 'user/message'),
    show(a.map((x) => x.type)))

  check('4c · 补偿 end 带 error 字段且指向 summary 失败',
    !!(a[1] && a[1].data && typeof a[1].data.error === 'string' && a[1].data.error.includes('compaction/summary')),
    show(a[1] && a[1].data))

  check('4d · 补偿 end 与 start 同 compactionId、同 turn',
    !!(a[1] && a[1].data && a[0].data && a[1].data.compactionId === a[0].data.compactionId && a[1].data.turn === a[0].data.turn),
    show([a[0] && a[0].data, a[1] && a[1].data]))

  check('4e · 表层未被替换', deepEq(session.surface.nodes, [2, 3, 4, 6, 7]), show(session.surface.nodes))

  check('4f · 补偿后日志里没有未闭合事务（openCompaction === null）',
    openCompaction(session) === null, show(openCompaction(session)))

  check('4g · 原因说明写入失败、停在 summary',
    typeof (result && result.reason) === 'string' && result.reason.includes('写入失败') && result.reason.includes('summary'),
    result && result.reason)
}

// 用例 5：未闭合事务预检
async function case5() {
  const session = rawTwoTurns(400)
  // 塞一条没有对应 end 的 compaction/start（上一次压缩写盘中途失败的残迹）
  session.seed.logOnly('compaction/start', { compactionId: 'ic-stuck-1', turn: 2 })
  const agent = agentFor('e2e-agent-5')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const before = session.appends.length
  const args = { l0: { title: '第一阶段的结论', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)

  check('5a · 检测到未闭合事务：ok === false', !!(result && result.ok === false), show(result))

  check('5b · 一条事件都没多写', session.appends.length === before, show(session.appends.map((x) => x.type)))

  check('5c · 原因提到「没闭合」', typeof (result && result.reason) === 'string' && result.reason.includes('没闭合'),
    result && result.reason)

  check('5d · 表层未被改动', deepEq(session.surface.nodes, [2, 3, 4, 6, 7]), show(session.surface.nodes))
}

// 用例 6：并发第二个 compress 被拒
async function case6() {
  const session = fakeSession()
  // 同一条助手消息里两个 compress 调用（siblingCompressCount 的判定形状）
  session.seed.node('assistant/message', { message: toolCallMsg([
    { type: 'tool-call', name: 'compress', id: 'c1', arguments: '{"l0":{"title":"x","summary":"y","to":"T1"}}' },
    { type: 'tool-call', name: 'compress', id: 'c2', arguments: '{"l0":{"title":"x","summary":"y","to":"T1"}}' },
  ]) })
  const agent = agentFor('e2e-agent-6')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  const args = { l0: { title: '第一阶段的结论', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)

  check('6a · 并发第二个 compress 被拒：ok === false 且 0 事件',
    !!(result && result.ok === false && session.appends.length === 0), show(result))

  check('6b · 原因提到同一条消息里不止一个 compress 调用',
    typeof (result && result.reason) === 'string' && result.reason.includes('不止一个 compress'),
    result && result.reason)
}

/* ------------------------- 跑 ------------------------- */

const caseVerdicts = []

async function runCase(label, fn) {
  const before = { total, failed }
  console.log(`\n—— ${label}`)
  let threw = null
  try {
    await fn()
  } catch (e) {
    threw = e
  }
  if (threw) {
    total += 1
    failed += 1
    console.log(`FAIL  ${label} · 用例中途抛异常：${threw && threw.message ? threw.message : threw}`)
    if (threw && threw.stack) {
      console.log('      ' + threw.stack.split('\n').slice(1, 4).join('\n      '))
    }
  }
  if (total === before.total) {
    check(`${label} · 至少产出一条断言`, false, '这个用例一条断言都没跑')
  }
  caseVerdicts.push({ label, pass: failed === before.failed })
}

// 用例 7：原文段自己太小（不足 300 token）时，拒因要说「段太小」，不能骗模型去改摘要。
async function case7() {
  const session = rawTwoTurns(60) // 约 120 token，压成块连开销都盖不住
  const agent = agentFor('e2e-agent-7')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const args = { l0: { title: '原文', summary: W(20, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)

  check('7a · 收益校验拒绝：ok === false', !!(result && result.ok === false), show(result))
  check('7b · 一条事件都没写', session.appends.length === 0, show(session.appends.map((x) => x.type)))
  // 判据是真实地板（productFloor('l0')=153），不是"值不值得叫醒"的 240：
  // 说 240 会把"摘要写太长"错归成"原文太少"，让模型去改 to（回归修复 probe13）。
  check('7c · 原因说「原文太少」并给出地板而不是提醒门槛 240，也不让人去改摘要',
    typeof (result && result.reason) === 'string'
      && result.reason.includes('原文太少') && result.reason.includes('地板')
      && /\d+ token/.test(result.reason) && !result.reason.includes('240')
      && !result.reason.includes('把摘要写短'),
    result && result.reason)
}

// 用例 8：replace 已落地、结束记录补不上 → 回执必须说"块已生效"（applied: true）
async function case8() {
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-8')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const beforeNodes = session.surface.nodes.slice()
  // 结束记录两次都写不进去：主路径那次 + 补偿那次。
  const realAppend = session.append
  session.append = (type, data, opts) => {
    if (type === 'compaction/end') throw new Error('模拟磁盘只读：compaction/end')
    return realAppend(type, data, opts)
  }
  const args = { l0: { title: '第一阶段', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)

  check('8a · ok === false（回执仍报失败）', !!(result && result.ok === false), show(result))
  check('8b · applied === true（块已经在表层生效）', result && result.applied === true, show(result && result.applied))
  check('8c · 表层确实被替换了（不是"整批没写"）', !deepEq(session.surface.nodes, beforeNodes), show(session.surface.nodes))
  check('8d · 原因里明说"已经写进表层生效"并提醒别再压同一段',
    typeof (result && result.reason) === 'string'
      && result.reason.includes('已经写进表层生效')
      && result.reason.includes('不要再压同一段'),
    result && result.reason)
  check('8e · 日志里留下未闭合事务（openCompaction 能看见）',
    !!(openCompaction(session) && openCompaction(session).compactionId), show(openCompaction(session)))
}

// 用例 8b：第一次写 end 失败、补写成功 —— 块已生效，回执也必须带 applied（回归修复）
async function case8b() {
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-8b')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const beforeNodes = session.surface.nodes.slice()
  const realAppend = session.append
  let endCalls = 0
  session.append = (type, data, opts) => {
    if (type === 'compaction/end') {
      endCalls += 1
      if (endCalls === 1) throw new Error('模拟第一次写 end 抖动')
    }
    return realAppend(type, data, opts)
  }
  const args = { l0: { title: '第一阶段', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)

  check('8b-1 · ok === false（这一层算失败）', !!(result && result.ok === false), show(result))
  check('8b-2 · applied === true（替换已落地）', result && result.applied === true, show(result && result.applied))
  check('8b-3 · 表层确实替换了', !deepEq(session.surface.nodes, beforeNodes), show(session.surface.nodes))
  check('8b-4 · 事务已闭合（补写的 end 带 error）',
    openCompaction(session) === null && session.appends.filter((x) => x.type === 'compaction/end').length === 1,
    show(session.appends.map((x) => x.type)))
  check('8b-5 · 原因里说清"已经写进表层生效"',
    typeof (result && result.reason) === 'string' && result.reason.includes('已经写进表层生效'),
    result && result.reason)
}

// 用例 9：外来检查点按原文处理、并且真被 l0 压过一次 —— 块头 ev 范围必须有真数字。
// （回归修复）
async function case9() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', userText(W(200)))
  // 宿主压缩留下的检查点，前面还有原文 → 按 new 语义归 l0（as-raw）。
  s.seed.logOnly('compaction/start', { compactionId: 'ic-raw-1', turn: 1 })
  s.seed.node('user/message', checkpointBlock('', `<compacted-summary>${W(200, '摘')}</compacted-summary>`, 'ic-raw-1'))
  s.seed.logOnly('compaction/summary', { compactionId: 'ic-raw-1' })
  s.seed.logOnly('compaction/end', { compactionId: 'ic-raw-1', turn: 1 })
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(160)))
  s.seed.node('assistant/message', { message: asstText(W(160)) })

  const agent = agentFor('e2e-agent-9')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)

  // 落盘前的判定：这个检查点确实被当成原文。
  const zones = readZones(ctx, s, agent, logger.fn)
  check('9a · 检查点本身归 l0（既不进 L1、也不升 L3）',
    zones.zones.l0.some((n) => n.seq === 5) && zones.zones.l1.length === 0 && zones.zones.l3.length === 0,
    show({ l0: zones.zones.l0.map((n) => n.seq), l1: zones.zones.l1.length, l3: zones.zones.l3.length }))

  const args = { l0: { title: '第一轮', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  check('9b · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const text = replaced ? textOf(replaced.data) : ''
  const header = text.split('\n')[0]
  check('9c · 块头 ev 是真数字区间（不是 undefined）',
    /ev \d+–\d+/.test(header) && !header.includes('undefined'),
    header)
  check('9d · 块头轮次是 T1（as-raw 检查点没有块头，不能让它把轮号弄丢）',
    /〔L1｜T1｜/.test(header),
    header)
}

// 用例 10：许可证闸门的三条负例（回归修复：这一整道闸门此前零负例，
// 把 check() 改成永久放行，304 项断言照样全绿）。
async function case10() {
  // 10a：没看过地图就压 → 拒。
  {
    const session = rawTwoTurns(400)
    const agent = agentFor('e2e-agent-10a')
    const ctx = fakeCtx(session)
    const logger = makeLogger()
    // 故意不 issueLicense
    const args = { l0: { title: '第一阶段的结论', summary: W(120, '压'), to: 'T1' } }
    const result = await runCompress(ctx, agent, args, config, logger.fn)
    check('10a · 没看地图就压 → 拒绝并说清"还没看过地图"，不再提“上一次工具结果”',
      !!(result && result.ok === false) && /还没看过地图/.test(result.reason) &&
        /提醒或拒绝回执里附的地图/.test(result.reason) && !/上一次工具结果/.test(result.reason) &&
        session.appends.length === 0,
      show({ ok: result && result.ok, reason: result && result.reason, appends: session.appends.length }))
  }

  // 10b：地图过期（发证之后块表变过）→ 拒。
  {
    const session = rawTwoTurns(400)
    const agent = agentFor('e2e-agent-10b')
    const ctx = fakeCtx(session)
    const logger = makeLogger()
    issueLicense(ctx, session, agent, logger.fn)
    // 发证之后，表层里多出一块（模拟别的插件/上一次压缩动了块表）
    session.seed.turnStart(3)
    session.seed.node('user/message', checkpointBlock('〔L1｜T1｜ev 3–4〕新块', W(200, '摘'), 'ic-x'))
    const args = { l0: { title: '第一阶段的结论', summary: W(120, '压'), to: 'T1' } }
    const result = await runCompress(ctx, agent, args, config, logger.fn)
    check('10b · 地图过期 → 拒绝并说清"这张地图已经过期"',
      !!(result && result.ok === false) && /过期/.test(result.reason) && session.appends.length === 0,
      show({ ok: result && result.ok, reason: result && result.reason, appends: session.appends.length }))
  }

  // 10c：压成功收证后，再压一次必须重新看地图。
  {
    const session = rawTwoTurns(400)
    const agent = agentFor('e2e-agent-10c')
    const ctx = fakeCtx(session)
    const logger = makeLogger()
    issueLicense(ctx, session, agent, logger.fn)
    const args = { l0: { title: '第一阶段的结论', summary: W(120, '压'), to: 'T1' } }
    const first = await runCompress(ctx, agent, args, config, logger.fn)
    const before = session.appends.length
    const second = await runCompress(ctx, agent, args, config, logger.fn)
    check('10c · 压成功收证后不复用：第二次必须重新看地图',
      !!(first && first.ok) && !!(second && second.ok === false) && /还没看过地图/.test(second.reason)
        && session.appends.length === before,
      show({ first: first && first.ok, second: second && second.reason, appends: [before, session.appends.length] }))
  }
}

// 用例 11：切点跨过缺失的轮（swallowed）→ 块头必须把被吞的轮号算进来并打 `+`。
// 回归修复：以前 frame() 不接 op.swallowed，块里含着 T3 的内容、块头却写「T1–T2」，
// 地图和下一代都按更窄的范围理解，错会一直传下去。
async function case11() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', userText(W(300, '一')))
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(300, '二')))
  s.seed.node('assistant/message', { message: asstText(W(300, '二')) })
  // 轮次记录里第 4 轮丢了（没有 turn/start），它的内容挂在第 3 轮标签下。
  s.seed.turnStart(3)
  s.seed.node('user/message', userText(W(300, '三')))
  s.seed.node('user/message', userText(W(300, '三续')))
  s.seed.turnStart(5)
  s.seed.node('user/message', userText(W(120, '五')))

  const agent = agentFor('e2e-agent-11')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)

  const args = { l0: { title: '前四轮', summary: W(160, '压'), to: 'T3' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  check('11a · 压缩成功（切点落在 T5 之前）', !!(result && result.ok), show(result && result.reason))
  check('11b · 回执写明跨过了 T4',
    !!(result && Array.isArray(result.results[0].swallowed) && result.results[0].swallowed.includes(4)),
    show(result && result.results && result.results[0] && result.results[0].swallowed))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const header = (replaced ? textOf(replaced.data) : '').split('\n')[0]
  check('11c · 块头把被吞的 T4 算进 hi 并且打 +',
    /T\d+–T4\+/.test(header),
    header)
  check('11d · 块头不是只写到 T3', !/T\d+–T3(?!\d)/.test(header), header)
}

// 用例 12：关掉 requireSessionQuery 时，块尾不许再点名 session_event_read（回归修复）。
async function case12() {
  const s = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-12')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const cfg = { ...config, requireSessionQuery: false }
  const args = { l0: { title: '第一阶段', summary: W(120, '压'), to: 'T1' } }
  const result = await runCompress(ctx, agent, args, cfg, logger.fn)
  check('12a · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const text = replaced ? textOf(replaced.data) : ''
  check('12b · 块尾不再出现 session_event_read', !text.includes('session_event_read'), text.slice(-120))
  check('12c · 但事件号还在（仍可按事件号搜）', /事件号 \d+–\d+/.test(text), text.slice(-120))
  // F4：P2 的语义是「工具名可以不提，但得告诉模型原文还在」——少了这句，模型会以为压完就没了。
  check('12d · 开关关掉时仍说清「原文还在」', /原文还在/.test(text), text.slice(-160))
}

// 用例 13：L3 区混「外来检查点（块头没有 ev）+ 我们自己的块」→ 折叠后事件号范围不能漏（回归修复）
async function case13() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.logOnly('compaction/start', { compactionId: 'ic-mix-1', turn: 1 })
  s.seed.node(
    'user/message',
    checkpointBlock('', `<compacted-summary>${W(300, '摘')}</compacted-summary>\n\n〔这块并掉了 2 个字块，它们合计压掉事件号 3–8。原文还在日志里。〕`, 'ic-mix-1'),
  )
  s.seed.logOnly('compaction/summary', { compactionId: 'ic-mix-1' })
  s.seed.logOnly('compaction/end', { compactionId: 'ic-mix-1', turn: 1 })
  // 我们自己写的块也带 compact-checkpoint 这个来源标记（块头能推出层级）
  s.seed.node('user/message', {
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'ic-mix-1' },
    content: [{ type: 'text', text: '〔L3｜T2–T2｜ev 9–12〕第二块\n' + W(200, '块') }],
  })

  const agent = agentFor('e2e-agent-13')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const args = { l3: { title: '三层合并', summary: W(120, '压') } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  check('13a · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const text = replaced ? textOf(replaced.data) : ''
  const header = text.split('\n')[0]
  check('13b · 新块头事件号并上了外来块台账里的 3–8', /ev 3–12/.test(header), header)
  check('13c · 取回线索也说到 3–12', /事件号 3–12/.test(text), text.slice(-200))
}

// 用例 14：级联缺 l0 时的提示要说「可写的 to」，不能把缺轮号包进去（回归修复）
async function case14() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  // 两块 L1，让 l1 区本身可压（否则拒绝理由会是「这一层没得压」，走不到级联提示）
  s.seed.node('user/message', { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔L1｜T1–T1｜ev 3–3〕第一块\n' + W(150, '块') }] })
  s.seed.node('user/message', { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔L1｜T1–T1｜ev 4–4〕第二块\n' + W(150, '块') }] })
  s.seed.node('user/message', userText(W(200)))
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(200)))
  s.seed.node('user/message', userText(W(200)))
  s.seed.node('user/message', userText(W(200)))
  // 缺第 3 轮：只有 1、2、4 的 turn/start
  s.seed.turnStart(4)
  s.seed.node('user/message', userText(W(160)))
  s.seed.node('assistant/message', { message: asstText(W(160)) })

  const agent = agentFor('e2e-agent-14')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const args = { l1: { title: '越级', summary: W(120, '压'), to: '1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  const reason = (result && result.reason) || ''
  check('14a · 被拒（必须同批带 l0）', !!(result && result.ok === false), show(result))
  check('14b · 提示里的可写区间扣掉了缺轮号（不能说能写到 T4）',
    // 缺轮是 T3：l0 的可写上界只能到 T2
    /l0 的 to 可以写 [^；]*T2/.test(reason) && !/l0 的 to 可以写 [^；]*T4/.test(reason),
    reason)
}

// 用例 15：首界标之前的无主原文（回归修复）——块头必须写 T?–2，不能把下界当成 2。
async function case15() {
  const s = fakeSession()
  // 第 1 轮的 turn/start 丢了，内容还在（日志截断 / 老版本导入）。
  s.seed.node('user/message', userText(W(200, '早')))
      s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(200)))
  s.seed.node('assistant/message', { message: asstText(W(200)) })
  s.seed.turnStart(3)
  s.seed.node('user/message', userText(W(160)))
  s.seed.node('assistant/message', { message: asstText(W(160)) })

  const agent = agentFor('e2e-agent-15')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const zones = readZones(ctx, s, agent, logger.fn)
  check('15a · 无主原文被记下来（不是静默消失）', !!zones.orphan && zones.orphan.count === 1, show(zones.orphan))

  const args = { l0: { title: '前两轮', summary: W(120, '压'), to: 'T2' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  check('15b · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const header = replaced ? textOf(replaced.data).split('\n')[0] : ''
  check('15c · 块头写 T?–2（下界未知、上界已知），不是 T2', /〔L1｜T\?–T2｜/.test(header), header)
}


// 用例 16：下界未知的块被**再压一次**时，下界必须继续未知（回归修复）。
async function case16() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  // 两块 L2 摘要：第一块下界未知（无主原文压出来的），第二块正常。
  s.seed.node('user/message', checkpointBlock('〔L2｜T?–T2｜ev 1–4〕第一块', W(600, '摘'), 'ic-g2-1'))
  s.seed.node('user/message', checkpointBlock('〔L2｜T3–T4｜ev 5–8〕第二块', W(160, '摘'), 'ic-g2-2'))
  s.seed.turnStart(5)
  s.seed.node('user/message', userText(W(200)))

  const agent = agentFor('e2e-agent-16')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  // l2 有两块，to=1 只压第一块（最后一块不能压）。
  const result = await runCompress(ctx, agent, { l2: { title: '第一块再压', summary: W(120, '压'), to: '1' } }, config, logger.fn)
  check('16a · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const header = replaced ? textOf(replaced.data).split('\n')[0] : ''
  check('16b · 新一代块头仍是 T?–T2（不谎报成 T2+、也不丢 hi）', /〔L3｜T\?–T2｜/.test(header), header)
  check('16c · 不再带假的 +', !/T2\+/.test(header), header)
}
// 用例 17：块头写过 `ev …+`（事件号上界只是下限），再被吸收一次必须继续带 `+`。
// SPEC 核对员实测过旧 parseHeader 读不回 `ev 9–12+`（返回 [null,null]），
// 于是 `+` 逐代丢失、块头越传越窄——正是 SPEC 禁止的"报得比实际窄"。
async function case17() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node(
    'user/message',
    checkpointBlock('〔L1｜T1–T1｜ev 3–3+〕第一块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-evo-1'),
  )
  s.seed.node(
    'user/message',
    checkpointBlock('〔L1｜T2–T2｜ev 5–5〕第二块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-evo-2'),
  )
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(200)))
  s.seed.node('assistant/message', { message: asstText(W(200)) })

  const agent = agentFor('e2e-agent-17')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  // 先确认能读回来；读不回的话下面整条链就都会窄报。
  const parsed = readZones(ctx, s, agent, logger.fn).zones.l1[0]
  check('17a · 读回首块：events=[3,3] 且 eventsOpen=true',
    JSON.stringify(parsed.events) === '[3,3]' && parsed.eventsOpen === true, show({ events: parsed.events, open: parsed.eventsOpen }))

  const args = { l1: { title: '早期', summary: W(100, '摘'), to: '1' } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  check('17b · 合并两块成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const header = replaced ? textOf(replaced.data).split('\n')[0] : ''
  check('17c · 新块头的事件号仍带 +（3–3+），不因读不回而丢掉', /ev 3–3\+/.test(header), header)
}

// 用例 18：块头没有 ev（外来检查点），正文里消息台账在前、图片台账在末行。
// 台账正则以「压掉了 N 条消息 / 并掉了 N 个字块」为准，图片台账（`压掉了 2 张图片`）
// 不许把事件号范围带偏（回归修复）。
async function case18() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.logOnly('compaction/start', { compactionId: 'ic-two-1', turn: 1 })
  s.seed.node(
    'user/message',
    checkpointBlock(
      '',
      `<compacted-summary>${W(300, '摘')}</compacted-summary>\n\n` +
        '上一块里写过〔这块压掉了 5 条消息（事件号 900–901）〕，那是旧账。\n\n' +
        '〔这块压掉了 40 条消息（事件号 5–8）。原文还在日志里。〕\n\n' +
        '〔这块压掉了 2 张图片（事件号 30、31）。原文还在日志里。〕',
      'ic-two-1',
    ),
  )
  s.seed.logOnly('compaction/summary', { compactionId: 'ic-two-1' })
  s.seed.logOnly('compaction/end', { compactionId: 'ic-two-1', turn: 1 })

  const agent = agentFor('e2e-agent-18')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const args = { l3: { title: '只剩外来块', summary: W(120, '压') } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  check('18a · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const text = replaced ? textOf(replaced.data) : ''
  const header = text.split('\n')[0]
  check('18b · 块头事件号取消息台账 5–8（不是图片台账 30、也不是正文引用的旧台账 900）', /ev 5–8/.test(header) && !/900/.test(header), header)
  check('18c · 取回线索说 5–8，图片台账照旧被接手（30、31 不能丢）', /事件号 5–8/.test(text) && /事件号 30、31/.test(text), (text.match(/事件号 \\d[^〕]{0,30}/g) || []).join(' | '))
}

// 用例 20：keepTurns 拒因的非 null 分支（名额还在，可写的 to 比名额靠前）。
async function case20() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', userText(W(200)))
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(200)))
  s.seed.turnStart(3) // 空轮：只有轮首、没有正文
  s.seed.turnStart(4)
  s.seed.node('user/message', userText(W(200)))
  s.seed.turnStart(5)
  s.seed.node('user/message', userText(W(200)))
  s.seed.turnStart(6)

  const agent = agentFor('e2e-agent-20')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  // currentTurn = 6、keepTurns = 2 → 名额上限 T3；但第 3 轮是空轮，可写的 to 是 T2。
  const cfg = { ...config, keepTurns: 2 }
  const result = await runCompress(ctx, agent, { l0: { title: '越界', summary: W(120, '压'), to: 'T4' } }, cfg, logger.fn)
  check('20a · 越过保护范围的轮号被拒', !!(result && result.ok === false), show(result && result.ok))
  check('20b · 拒因说清「最多压到 T2」（可写的 to，不是名额上限 T3）', /最多压到 T2/.test(String(result && result.reason)), result && result.reason)
  check('20c · 拒因不再劝「把 keepTurns 调小 / 等轮次多了再压」',
    !/把 keepTurns 调小/.test(String(result && result.reason)) && !/等轮次多了再压/.test(String(result && result.reason)),
    result && result.reason)
  // 20c 走的是 turn > cutoff 分支，旧文案本来就不含"调小"；真正要钉的是 cutoff<1 的空区间分支。
  const result2 = await runCompress(ctx, agent, { l0: { title: '越界', summary: W(120, '压'), to: 'T1' } }, { ...config, keepTurns: 9 }, logger.fn)
  check('20d · 可压区间为空时拒因说"当前轮永远不可压"，不再劝调小 keepTurns',
    !!(result2 && result2.ok === false) &&
      /当前轮本身永远不可压/.test(String(result2 && result2.reason)) &&
      !/把 keepTurns 调小/.test(String(result2 && result2.reason)) &&
      !/等轮次多了再压/.test(String(result2 && result2.reason)),
    result2 && result2.reason)
}


// 用例 22：L3 里同时有「事件号读不出的外来检查点」和「我们自己的带 ev 的块」→ 盲区告警与取回提示的先后
// （回归修复）
async function case22() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。' + W(300, '背')))
  s.seed.logOnly('compaction/start', { compactionId: 'ic-f1', turn: 1 })
  s.seed.node('user/message', checkpointBlock('', '<compacted-summary>' + W(400, '宿') + '</compacted-summary>', 'ic-f1'))
  s.seed.logOnly('compaction/summary', { compactionId: 'ic-f1' })
  s.seed.logOnly('compaction/end', { compactionId: 'ic-f1', turn: 1 })
  s.seed.node('user/message', checkpointBlock('〔L3｜T1–T2｜ev 5–8〕旧块', '<compacted-summary>' + W(400, '我') + '</compacted-summary>', 'ic-ours-1'))

  const agent = agentFor('e2e-agent-22')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const args = { l3: { title: '并块', summary: W(120, '压') } }
  const result = await runCompress(ctx, agent, args, config, logger.fn)
  check('22a · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const text = replaced ? textOf(replaced.data) : ''
  check('22b · 块头带上我们那块的事件号', /ev 5–8/.test(text.split('\n')[0]), text.split('\n')[0])
  check('22c · 出现盲区告警', /另有 1 块/.test(text), text.slice(-240))
  check('22d · 盲区告警排在「原文还在」之前', text.indexOf('另有') >= 0 && text.indexOf('另有') < text.indexOf('原文还在'), text.slice(-240))
  return result
}


// 用例 23：整批里第二层写失败、第一层已经落地 —— 回执必须带 applied（否则增长基线不重设）
async function case23() {
  const session = blocksPlusRaw()
  const agent = agentFor('e2e-agent-23')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const beforeNodes = session.surface.nodes.slice()
  const realAppend = session.append
  let n = 0
  session.append = (type, data, opts) => {
    n += 1
    // 前四步属于第一层（l0：start / summary / replace / end），第 5 步开始写第二层
    if (n === 5) throw new Error('模拟磁盘只读：第二层 start')
    return realAppend(type, data, opts)
  }
  const args = { l1: { title: '并块', summary: W(120, '压'), to: '1' }, l0: { title: '阶段', summary: W(120, '压'), to: 'T2' } }
  const result = await runCompress(ctx, agent, args, { ...config, keepTurns: 0 }, logger.fn)
  check('23a · ok === false（第二层没写成）', !!(result && result.ok === false), show(result && result.reason))
  check('23b · partial 里有一层', !!(result && Array.isArray(result.partial) && result.partial.length === 1), show(result && result.partial))
  check('23c · applied === true（第一层真的落地了）', result && result.applied === true, show(result && result.applied))
  check('23d · 表层确实变了', !deepEq(session.surface.nodes, beforeNodes), show(session.surface.nodes))
}

// 用例 21：散文里逐字模仿台账句式（但没写〔〕）不算台账信息（回归修复）。
async function case21() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.logOnly('compaction/start', { compactionId: 'ic-prose-1', turn: 1 })
  const body =
    '<compacted-summary>' +
    W(900, '摘') +
    '\n\n模型在摘要里复述：这块压掉了 3 条消息（事件号 500–600），只是引用。' +
    '</compacted-summary>'
  s.seed.node('user/message', checkpointBlock('', body, 'ic-prose-1'))
  s.seed.logOnly('compaction/summary', { compactionId: 'ic-prose-1' })
  s.seed.logOnly('compaction/end', { compactionId: 'ic-prose-1', turn: 1 })

  const agent = agentFor('e2e-agent-21')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const result = await runCompress(ctx, agent, { l3: { title: '散文', summary: W(120, '压') } }, config, logger.fn)
  check('21a · 压缩成功', !!(result && result.ok), show(result && result.reason))
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const header = replaced ? textOf(replaced.data).split('\n')[0] : ''
  check('21b · 没有〔〕的散文不许污染块头 ev（不出现 500–600）', !/500/.test(header), header)
}

// 用例 19：被吸块事件号全部读不出时，块尾必须明说"没有记录"，不能装没事。
async function case19() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  // 两块外来检查点：正文里既没有我们的事件号台账，也没有块头 ev。
  // 正文给到 500 字（新密度约 300 token），留够改写开销，本用例才能真压成功。
  s.seed.logOnly('compaction/start', { compactionId: 'ic-blind-1', turn: 1 })
  s.seed.node('user/message', checkpointBlock('', `<compacted-summary>${W(500, '摘')}</compacted-summary>`, 'ic-blind-1'))
  s.seed.logOnly('compaction/summary', { compactionId: 'ic-blind-1' })
  s.seed.logOnly('compaction/end', { compactionId: 'ic-blind-1', turn: 1 })
  s.seed.logOnly('compaction/start', { compactionId: 'ic-blind-2', turn: 1 })
  s.seed.node('user/message', checkpointBlock('', `<compacted-summary>${W(500, '摘')}</compacted-summary>`, 'ic-blind-2'))
  s.seed.logOnly('compaction/summary', { compactionId: 'ic-blind-2' })
  s.seed.logOnly('compaction/end', { compactionId: 'ic-blind-2', turn: 1 })

  const agent = agentFor('e2e-agent-19')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  // 让两块都进 L3（第一块前面没有内容 → 升 L3；第二块前面已有 L3 内容 → 按原文处理，
  // 所以这里只堆两块 L3：用两块都"前面没内容"做不到，改为断言块尾口径即可）。
  const result = await runCompress(ctx, agent, { l3: { title: '全是外来块', summary: W(120, '压') } }, config, logger.fn)
  const replaced = s.appends.find((a) => a.type === 'user/message')
  const text = replaced ? textOf(replaced.data) : ''
  check('19a · 压缩成功', !!(result && result.ok), show(result && result.reason))
  check('19b · 块尾明说事件号没有记录（全读不出时说「这 N 块」）', /这 \d+ 块的事件号在块头里都没有记录/.test(text), text.slice(-200))
  check('19c · 交代盲区的那句话要排在「原文还在」之前', text.indexOf('都没有记录') < text.indexOf('原文还在'), text.slice(-200))
}

// 用例 24：l1 首块低于地板（116 < 139）时，归因必须是"原文太少"，不能骗模型去改摘要。
async function case24() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', checkpointBlock('〔L1｜T1–T1｜ev 3–3〕小块', `<compacted-summary>${W(80, '摘')}</compacted-summary>`, 'ic-t-1'))
  s.seed.node('user/message', checkpointBlock('〔L1｜T2–T2｜ev 4–4〕中块', `<compacted-summary>${W(60, '摘')}</compacted-summary>`, 'ic-t-2'))
  s.seed.node('user/message', checkpointBlock('〔L1｜T3–T3｜ev 5–5〕大块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-t-3'))
  s.seed.turnStart(2)
  const agent = agentFor('e2e-agent-24')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const result = await runCompress(ctx, agent, { l1: { title: '小', summary: W(3, '压'), to: '1' } }, config, logger.fn)
  check('24a · 首块低于地板时被拒', !!(result && result.ok === false), show(result))
  check('24b · 归因是「原文太少」而不是「摘要太长」',
    typeof (result && result.reason) === 'string' && result.reason.includes('原文太少')
      && !result.reason.includes('把摘要写短'), result && result.reason)
  check('24c · 三块时给的是可执行建议（换更大区间）', /换一个更大的区间/.test(result.reason), result.reason)
}

// 用例 25：建议必须可执行——l3 没有 to，不能叫它"换个更大的区间"。
async function case25() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', checkpointBlock('〔L3｜T1–T1｜ev 3–3〕小块', `<compacted-summary>${W(80, '摘')}</compacted-summary>`, 'ic-l3-1'))
  s.seed.turnStart(2)
  const agent = agentFor('e2e-agent-25')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const result = await runCompress(ctx, agent, { l3: { title: '小', summary: W(3, '压') } }, config, logger.fn)
  check('25a · l3 低于地板被拒', !!(result && result.ok === false), show(result))
  check('25b · 建议明说 l3 只能整区压、没有更大区间', /l3 只能整区压/.test(result.reason) && !/换一个更大的区间/.test(result.reason), result.reason)
}

// 用例 26：两块层没有"更靠后的块"，建议不能叫模型去写更大的 to。
async function case26() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', checkpointBlock('〔L1｜T1–T1｜ev 3–3〕小块', `<compacted-summary>${W(80, '摘')}</compacted-summary>`, 'ic-b2-1'))
  s.seed.node('user/message', checkpointBlock('〔L1｜T2–T2｜ev 4–4〕大块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-b2-2'))
  s.seed.turnStart(2)
  const agent = agentFor('e2e-agent-26')
  const ctx = fakeCtx(s)
  const logger = makeLogger()
  issueLicense(ctx, s, agent, logger.fn)
  const result = await runCompress(ctx, agent, { l1: { title: '小', summary: W(3, '压'), to: '1' } }, config, logger.fn)
  check('26a · 两块时首块低于地板被拒', !!(result && result.ok === false), show(result))
  check('26b · 建议说"只剩两块、没有更大的区间可换"', /没有更大的区间可换/.test(result.reason), result.reason)
}

// 用例 27：l0 的 to 已经是最后可写轮时，建议只能说"没有更晚的轮次"，不能叫它再往后写。
async function case27() {
  const session = rawTwoTurns(60) // 第 1 轮已结束、第 2 轮正在进行：T1 就是最后可写轮
  const agent = agentFor('e2e-agent-27')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const result = await runCompress(ctx, agent, { l0: { title: '短', summary: W(3, '压'), to: 'T1' } }, config, logger.fn)
  check('27a · 原文太小被拒', !!(result && result.ok === false), show(result))
  check('27b · 建议说"已经最后能写的轮"，不叫它再往后写',
    typeof (result && result.reason) === 'string' && /最后能写的轮/.test(result.reason)
      && !/写到更晚的轮次/.test(result.reason), result && result.reason)
}

console.log('== runCompress 端到端单测（compress-e2e.test.mjs）==')

await runCase('用例1 成功路径（只压 l0）', case1)
await runCase('用例2 整批预演不写任何东西', case2)
await runCase('用例3 收益校验拒绝时 0 事件', case3)
await runCase('用例4 写 start 之后失败要补偿 end', case4)
await runCase('用例5 未闭合事务预检', case5)
await runCase('用例6 并发第二个 compress 被拒', case6)
await runCase('用例7 原文段太小', case7)
await runCase('用例8 replace 已落地但 end 补不上', case8)
await runCase('用例8b 首次写 end 失败、补写成功', case8b)
await runCase('用例9 外来检查点按原文压缩', case9)
await runCase('用例16 下界未知的块再压一次', case16)
await runCase('用例17 ev 的上界只是下限（+）', case17)
await runCase('用例18 两种台账同块时事件号取消息台账', case18)
await runCase('用例19 事件号全读不出时块尾要交代', case19)
await runCase('用例20 keepTurns 拒因的非 null 分支', case20)
await runCase('用例21 无括号散文不算台账', case21)
await runCase('用例22 L3 盲区告警与取回提示的先后', case22)
await runCase('用例23 部分落地的批次要带 applied', case23)
await runCase('用例15 首界标之前的无主原文', case15)
await runCase('用例11 跨缺轮压缩的块头', case11)
await runCase('用例12 关掉会话搜索时的块尾', case12)
await runCase('用例13 L3 混合外来块的事件号不能漏', case13)
await runCase('用例14 级联提示的可写区间', case14)
await runCase('用例24 l1 首块低于地板的归因', case24)
await runCase('用例25 l3 的建议要可执行', case25)
await runCase('用例26 两块层的建议要可执行', case26)

// 用例 28：运行时 keepTurns 的两种值都要真的进区间校验（用户 E 待办）。
// index.js 在达到总长线（triggerPct）时会把 runConfig.keepTurns 设为 0；这里钉住 compress 的结果差异。
async function case28() {
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-28')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const args = { l0: { title: '第一阶段', summary: W(120, '压'), to: 'T1' } }
  const denied = await runCompress(ctx, agent, args, { ...config, keepTurns: 2 }, logger.fn)
  check('28a · keepTurns=2 时 T1 仍在保护范围，拒压', denied.ok === false && /keepTurns=2/.test(denied.reason), show(denied.reason))
  const allowed = await runCompress(ctx, agent, args, { ...config, keepTurns: 0 }, logger.fn)
  check('28b · 同一区间 keepTurns=0 时可压', allowed.ok === true, show(allowed.reason))
}

// 用例 29：index.js 的 compress 工具 wrapper 必须按运行时 keepTurns 传参（用户硬要求）。
// 直接调 runCompress 的用例绕过了 wrapper；这里走 apply() 注册出来的真实工具。
async function toolCtx(session, used) {
  const ctx = fakeCtx(session)
  const registered = []
  const handlers = new Map()
  const prompt = {
    async assemble() {
      return {
        tools: [
          { name: 'compress' },
          { name: 'context_map' },
          { name: 'session_event_read' },
        ],
        sections: [{ name: 'ebbing-context' }],
      }
    },
    section() { return () => {} },
  }
  ctx.tools = {
    resolve() {}, register: (tool) => (registered.push(tool), () => {}),
    get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined),
  }
  ctx.on = (event, handler) => { handlers.set(event, handler); return () => {} }
  ctx.effect = (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} }
  ctx.get = (name) => (name === 'systemPrompt' ? prompt
    : name === 'commands' ? undefined
      : name === 'agentLoop' || name === 'llm' ? {}
        : undefined)
  ctx.agents = { requireInitiator: () => ({ id: 'e2e-tool-29' }), list: () => [{ id: 'e2e-tool-29', session }] }
  const realMeasure = ctx.tokenMeter.measure.bind(ctx.tokenMeter)
  ctx.tokenMeter.measure = (s) => ({ ...realMeasure(s), totalTokens: used })
  session.requestContext = () => ({ contextWindow: 200000 })
  session.requestHeader = () => ({ config: { maxTokens: 0 } })
  apply(ctx, { ...DEFAULTS, keepTurns: 2, triggerPct: 0.75, requireSessionQuery: false, foldCallRecord: false })
  const created = handlers.get('agent/created')
  if (typeof created === 'function') await created({ agent: { id: 'e2e-tool-29' } })
  return registered
}

function canonical(tool, value, label) {
  const schema = tool.output && tool.output.schema
  check(`${label} · 返回值符合 canonical output.schema`,
    value !== null && typeof value === 'object' &&
      typeof value.text === 'string' &&
      schema && schema.properties && Object.keys(value).every((key) => Object.prototype.hasOwnProperty.call(schema.properties, key)),
    show(value))
}

async function case29() {
  const agent = { id: 'e2e-tool-29' }
  const exec = { agent, callId: 'call-29' }

  const above = rawTwoTurns(400)
  const toolsAbove = await toolCtx(above, 160000) // 80% > 75%，运行时应降 0
  const mapAbove = toolsAbove.find((t) => t.name === 'context_map')
  const compressAbove = toolsAbove.find((t) => t.name === 'compress')
  const mapOut = await mapAbove.execute({}, exec)
  canonical(mapAbove, mapOut, '29a1')
  check('29a · 工具 wrapper 的 context_map 可用（发许可证）', typeof mapOut.text === 'string' && /可压位置/.test(mapOut.text), mapOut.text)
  const outAbove = await compressAbove.execute({ l0: { title: '工具 wrapper', summary: W(120, '压'), to: 'T1' } }, exec)
  canonical(compressAbove, outAbove, '29b1')
  check('29b · 达到总长线时 wrapper 按 keepTurns=0 放行 T1', !/没能压缩/.test(outAbove.text), outAbove.text.slice(0, 300))
  // 接线级：plain（没有叫醒状态的用户轮自行压缩）必须落到 CONTINUE。
  // 把 continueLine 改回旧的 `subagent || lineInlineTurn === turn`，这条会红（回归修复）。
  check('29b2 · plain 成功回执末行是 CONTINUE（不是收手句）',
    outAbove.text.trimEnd().endsWith(RECEIPT_CONTINUE_LINE) && !outAbove.text.includes(RECEIPT_STOP_LINE),
    outAbove.text.slice(-160))
  check('29c · 压缩真的落盘（四条事件）', above.appends.length === 4 && above.appends.map((a) => a.type).join(',') === 'compaction/start,compaction/summary,user/message,compaction/end', show(above.appends.map((a) => a.type)))

  const below = rawTwoTurns(400)
  const toolsBelow = await toolCtx(below, 140000) // 70% < 75%，仍保护最近两轮
  const mapBelow = toolsBelow.find((t) => t.name === 'context_map')
  const compressBelow = toolsBelow.find((t) => t.name === 'compress')
  await mapBelow.execute({}, exec)
  const outBelow = await compressBelow.execute({ l0: { title: '工具 wrapper', summary: W(120, '压'), to: 'T1' } }, exec)
  canonical(compressBelow, outBelow, '29d1')
  check('29d · 未到总长线时 wrapper 仍传 keepTurns=2，T1 被拒', /没能压缩/.test(outBelow.text) && /keepTurns=2/.test(outBelow.text), outBelow.text.slice(0, 300))
}
async function case30() {
  const logs = []
  const logFn = (type, data) => logs.push({ type, data })
  const config30 = { ...config, foldCallRecord: false }
  // 真机形态：to 写到整个参数的顶层（单层）。插件应自动挪进 l0，压缩照常成功。
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-30')
  const ctx = fakeCtx(session)
  issueLicense(ctx, session, agent, logFn)
  const result = await runCompress(ctx, agent, { to: 'T1', l0: { title: '顶层 to', summary: W(120, '压') } }, config30, logFn)
  check('30a · 顶层 to（单层）自动上提后压缩成功', !!(result && result.ok === true), show(result))
  check('30b · 四条事件照常落盘', session.appends.length === 4, show(session.appends.map((a) => a.type)))
  check('30c · 日志记下 compress-hoisted-to', logs.some((l) => l.type === 'compress-hoisted-to' && l.data && l.data.key === 'l0'), show(logs.map((l) => l.type)))

  // 多层 + 顶层 to 无法判断属于谁：仍拒，且一个事件都不写。
  const session2 = rawTwoTurns(400)
  const ctx2 = fakeCtx(session2)
  const agent2 = agentFor('e2e-agent-30b')
  issueLicense(ctx2, session2, agent2, logFn)
  const bad = await runCompress(ctx2, agent2, {
    to: 'T1',
    l0: { title: 'a', summary: W(80, '压') },
    l1: { title: 'b', summary: W(80, '压'), to: '1' },
  }, config30, logFn)
  check('30d · 多层 + 顶层 to 仍被拒', !!(bad && bad.ok === false), show(bad))
  check('30e · 被拒时一个事件都不写', session2.appends.length === 0, show(session2.appends.length))
}

async function case31() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  const b1 = s.seed.node(
    'user/message',
    checkpointBlock('〔L1｜T1–T1｜ev 100–100〕第一块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-empty-1'),
  )
  // 空 system 占位：seq 比块头事件号小，且只占节点、不派生消息。若 frame 漏掉 empty 分支，
  // 新块头 ev 会从 100 起，而不是从这个空节点 seq 起——断言必须抓得住。
  const emptySeq = s.seed.node('system/message', { role: 'system', content: [] })
  const b2 = s.seed.node(
    'user/message',
    checkpointBlock('〔L1｜T2–T2｜ev 200–200〕第二块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-empty-2'),
  )
  const b3 = s.seed.node(
    'user/message',
    checkpointBlock('〔L1｜T3–T3｜ev 300–300〕第三块', `<compacted-summary>${W(400, '摘')}</compacted-summary>`, 'ic-empty-3'),
  )
  const before = readZones(fakeCtx(s), s, agentFor('e2e-empty-l1'), () => {})
  check('31a · 夹具确实是 exact 路径：空节点被认出、没有 ambiguous',
    before.aligned === true && before.ambiguous === false && before.info.get(emptySeq).kind === 'empty'
      && before.zones.l1.length === 3, show({ aligned: before.aligned, ambiguous: before.ambiguous, l1: before.zones.l1.length }))

  const agent = agentFor('e2e-empty-l1')
  const ctx = fakeCtx(s)
  issueLicense(ctx, s, agent, () => {})
  const result = await runCompress(
    ctx, agent,
    { l1: { to: '2', title: '含空节点合并', summary: W(80, '压') } },
    { ...config, foldCallRecord: false },
    () => {},
  )
  check('31b · L1 区间中间夹空节点时压缩成功', !!(result && result.ok === true), show(result))
  if (!(result && result.ok === true)) return
  const summary = s.appends.find((x) => x.type === 'compaction/summary')
  const replace = s.appends.find((x) => x.type === 'user/message')
  check('31c · summary.shadowedSeqs 包含空节点 seq，且与表层区间逐项相等',
    !!summary && deepEq(summary.data.shadowedSeqs, [b1, emptySeq, b2]), show(summary && summary.data.shadowedSeqs))
  check('31d · replace 的 sourceEventSeqs 覆盖空节点 seq',
    !!replace && Array.isArray(replace.opts && replace.opts.sourceEventSeqs)
      && replace.opts.sourceEventSeqs.includes(emptySeq), show(replace && replace.opts && replace.opts.sourceEventSeqs))
  const text = replace && replace.data && replace.data.content && replace.data.content[0] && replace.data.content[0].text
  const meta = parseHeader(text || '').meta
  check('31e · 新块头 ev 从空节点 seq 起（不是被吸收块的 100），并保留被吸收块上界 200',
    !!meta && Array.isArray(meta.events) && meta.events[0] === emptySeq && meta.events[1] === 200,
    show(meta && meta.events))
  check('31f · 块尾仍只数 2 个字块、事件号只取被吸收块头 100–200；回执 shadowedCount=2',
    typeof text === 'string' && /并掉了 2 个字块/.test(text) && /事件号 100–200/.test(text)
      && result.results[0] && result.results[0].shadowedCount === 2,
    text && text.slice(-300))
  const after = readZones(ctx, s, agent, () => {})
  check('31g · 空节点随 L1 替换消失，L1 只剩第三块、新 L2 块出现，无空节点',
    after.zones.l1.length === 1 && after.zones.l1[0].seq === b3
      && after.zones.l2.length === 1
      && ![...after.info.values()].some((x) => x && x.kind === 'empty'),
    show({ l1: after.zones.l1.map((x) => x.seq), l2: after.zones.l2.map((x) => x.seq) }))

  // 夹具自检：下面两条宿主校验若被删掉，必须有人变红（独立会话，不污染 31 的会话）。
  const sBadSource = fakeSession()
  const badSourceA = sBadSource.seed.node('user/message', userText('a'))
  const badSourceB = sBadSource.seed.node('user/message', userText('b'))
  let sourceErr = null
  try {
    sBadSource.append('user/message', userText('x'), {
      surfaceOp: { op: 'replace', startSeq: badSourceA, endSeq: badSourceB },
      sourceEventSeqs: [badSourceA],
    })
  } catch (error) { sourceErr = error }
  check('31h · 夹具会拒绝 sourceEventSeqs 漏掉被遮节点',
    !!sourceErr && /sourceEventSeqs/.test(String(sourceErr.message)), String(sourceErr && sourceErr.message))

  const sBadSummary = fakeSession()
  const badSummaryA = sBadSummary.seed.node('user/message', userText('a'))
  const badSummaryB = sBadSummary.seed.node('user/message', userText('b'))
  let summaryErr = null
  try {
    sBadSummary.append('compaction/summary', {
      shadowedRange: { start: badSummaryA, end: badSummaryB },
      shadowedSeqs: [badSummaryA],
    })
  } catch (error) { summaryErr = error }
  check('31i · 夹具会拒绝 shadowedSeqs 与表层区间不一致',
    !!summaryErr && /shadowedSeqs/.test(String(summaryErr.message)), String(summaryErr && summaryErr.message))

  // L0 区间中间夹空节点：块头 ev 含空节点 seq，块尾条数/端点与回执 shadowedCount 都剔空。
  const s0 = fakeSession()
  s0.seed.turnStart(1)
  s0.seed.node('system/message', sysText('你是助手。'))
  const u1 = s0.seed.node('user/message', userText(W(300, '原')))
  const emptyL0 = s0.seed.node('system/message', { role: 'system', content: [] })
  const a1 = s0.seed.node('assistant/message', { message: asstText(W(300, '答')) })
  s0.seed.turnStart(2)
  s0.seed.node('user/message', userText(W(120, '现')))
  s0.seed.node('assistant/message', { message: asstText(W(120, '答')) })
  const agent0 = agentFor('e2e-empty-l0')
  const ctx0 = fakeCtx(s0)
  issueLicense(ctx0, s0, agent0, () => {})
  const result0 = await runCompress(
    ctx0, agent0,
    { l0: { to: 'T1', title: '含空原文', summary: W(60, '压') } },
    { ...config, foldCallRecord: false },
    () => {},
  )
  check('31j · L0 区间中间夹空节点时压缩成功', !!(result0 && result0.ok === true), show(result0))
  if (result0 && result0.ok === true) {
    const replace0 = s0.appends.find((x) => x.type === 'user/message')
    const text0 = replace0 && replace0.data && replace0.data.content && replace0.data.content[0] && replace0.data.content[0].text
    const meta0 = parseHeader(text0 || '').meta
    check('31k · L0 块头 ev 含空节点 seq（从原文首事件到原文尾事件）',
      !!meta0 && Array.isArray(meta0.events) && meta0.events[0] === u1 && meta0.events[1] === a1,
      show(meta0 && meta0.events))
    check('31l · L0 块尾只数 2 条消息、端点跳过空节点',
      typeof text0 === 'string'
        && new RegExp(`这块压掉了 2 条消息（事件号 ${u1}–${a1}）`).test(text0),
      text0 && text0.slice(-300))
    check('31m · L0 回执 shadowedCount=2（不含空节点）',
      result0.results[0] && result0.results[0].shadowedCount === 2, show(result0.results[0]))
    const after0 = readZones(ctx0, s0, agent0, () => {})
    check('31n · 空节点随 L0 替换消失',
      ![...after0.info.values()].some((x) => x && x.kind === 'empty')
        && after0.zones.l0.every((n) => n.seq !== emptyL0),
      show(after0.zones.l0.map((n) => n.seq)))
  }
}
// 宿主影子价协议：compaction/summary.shadowedTokenCount 是固定估算价 heuristicTokens 的和，
// 不是路由价 tokens（图片/文件的路由声明价可能不同）。宿主 projections 会直接按这个字段扣账。
async function case32() {
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-shadow-price')
  const ctx = fakeCtx(session)
  const baseMeasure = ctx.tokenMeter.measure.bind(ctx.tokenMeter)
  ctx.tokenMeter.measure = (s) => {
    const m = baseMeasure(s)
    return { ...m, nodes: m.nodes.map((n) => ({ ...n, heuristicTokens: n.tokens + 100 + n.seq })) }
  }
  const expected = baseMeasure(session).nodes
    .filter((n) => n.seq === 3 || n.seq === 4)
    .reduce((sum, n) => sum + n.tokens + 100 + n.seq, 0)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const result = await runCompress(
    ctx, agent,
    { l0: { title: '影子价', summary: W(120, '压'), to: 'T1' } },
    config, logger.fn,
  )
  const summary = session.appends.find((x) => x.type === 'compaction/summary')
  check('32a · shadowedTokenCount 用 heuristicTokens 的和，不用路由价 tokens',
    !!(result && result.ok === true && summary && summary.data.shadowedTokenCount === expected),
    show({ got: summary && summary.data.shadowedTokenCount, expected, tokens: baseMeasure(session).nodes.map((n) => [n.seq, n.tokens]) }))
  const receipt = result && result.results && result.results[0]
  check('32b · 回执的 shadowedTokenCount 与写入宿主事件的值一致（不串账）',
    !!(receipt && receipt.shadowedTokenCount === expected),
    show(receipt && receipt.shadowedTokenCount))
}
await runCase('用例32 宿主影子价用 heuristicTokens', case32)

// l0 块尾取回区间用原文事件号（raw.originSeq），不是原位替换副本的新 seq；
// 否则模型照块尾 session_event_read 会把本轮还没压掉的事件一起读进来。
async function case33() {
  const session = fakeSession()
  session.seed.turnStart(1)
  session.seed.node('system/message', sysText('你是助手。'))
  const userSeq = session.seed.node('user/message', userText(W(350, '旧')))
  session.seed.node('assistant/message', {
    message: toolCallMsg([{ type: 'tool-call', name: 'lookup', id: 'c1', arguments: '{}' }]),
  })
  const oldResult = session.seed.node('tool/result', {
    message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: W(450, '果') }] },
  })
  session.seed.turnStart(2)
  session.seed.node('user/message', userText(W(100, '新')))
  session.seed.node('assistant/message', { message: asstText(W(100, '答')) })
  session.append('tool/result', {
    message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: W(200, '果') }] },
  }, {
    surfaceOp: { op: 'replace', startSeq: oldResult, endSeq: oldResult },
    sourceEventSeqs: [oldResult],
  })
  const replacement = session.appends[session.appends.length - 1].seq
  const agent = agentFor('e2e-pruned-origin')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const result = await runCompress(
    ctx, agent,
    { l0: { to: 'T1', title: '剪枝原文号', summary: W(80, '压') } },
    config, logger.fn,
  )
  const replacementAppend = session.appends.filter((x) => x.type === 'user/message').at(-1)
  const text = textOf(replacementAppend && replacementAppend.data)
  check('33a · l0 块尾事件号区间用原文 seq（不是原位替换的新 seq）',
    !!(result && result.ok === true && text.includes(`事件号 ${userSeq}–${oldResult}`)),
    show({ ok: result && result.ok, expected: `${userSeq}–${oldResult}`, tail: text.slice(-260) }))
  check('33b · 块尾区间不包含被原位替换副本的新 seq',
    !text.includes(`事件号 ${userSeq}–${replacement}`),
    `replacement=${replacement} tail=${text.slice(-160)}`)
  const meta = parseHeader(text || '').meta
  check('33c · 块头 ev 也用原文事件号（不是副本 seq / raw.seq）',
    !!meta && Array.isArray(meta.events) && meta.events[0] === userSeq && meta.events[1] === oldResult,
    show({ events: meta && meta.events, expected: [userSeq, oldResult], header: text.split('\n')[0] }))
}
await runCase('用例33 l0 块尾取回区间用原文事件号', case33)

// 折叠注把 compress 的 call 与 result 两个事件换成一条 user/message（sourceEventSeqs=[call,result]）。
// 再压 l0 时，块头 ev 与块尾取回范围都必须覆盖两个原文号；B1 之前只取 sourceEventSeqs[0] 漏了 result。
async function case35() {
  const session = fakeSession()
  session.seed.turnStart(1)
  session.seed.node('system/message', sysText('你是助手。'))
  const userSeq = session.seed.node('user/message', userText(W(350, '旧')))
  const callSeq = session.seed.node('assistant/message', {
    message: toolCallMsg([{ type: 'tool-call', name: 'compress', id: 'c1', arguments: '{}' }]),
  })
  const resultSeq = session.seed.node('tool/result', {
    message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: W(400, '果') }] },
  })
  session.append(
    'user/message',
    userText('〔压缩调用记录已折叠〕（插件写的消息，不是你自己的话，也不是用户说的）\n〔Ebbing Context 插件注入〕\n你刚刚做过一次分层压缩，已经成功：\n压缩完成；继续当前任务。'),
    { surfaceOp: { op: 'replace', startSeq: callSeq, endSeq: resultSeq }, sourceEventSeqs: [callSeq, resultSeq] },
  )
  const foldSeq = session.appends[session.appends.length - 1].seq
  session.seed.turnStart(2)
  session.seed.node('user/message', userText(W(100, '新')))
  session.seed.node('assistant/message', { message: asstText(W(100, '答')) })
  const agent = agentFor('e2e-fold-origin-range')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  const before = readZones(ctx, session, agent, logger.fn)
  const foldNode = before.zones.l0.find((n) => n.seq === foldSeq)
  check('35a · 折叠注的两个原文事件号都进 origin 范围',
    !!foldNode && foldNode.originSeq === callSeq && foldNode.originEndSeq === resultSeq,
    show({ foldNode, callSeq, resultSeq }))
  issueLicense(ctx, session, agent, logger.fn)
  const result = await runCompress(
    ctx, agent,
    { l0: { to: 'T1', title: '折叠原文范围', summary: W(60, '压') } },
    config, logger.fn,
  )
  const replacementAppend = session.appends.filter((x) => x.type === 'user/message').at(-1)
  const text = textOf(replacementAppend && replacementAppend.data)
  const meta = parseHeader(text || '').meta
  check('35b · 块头 ev 覆盖被折叠的 tool/result 原文事件号',
    !!(result && result.ok === true && meta && meta.events[0] === userSeq && meta.events[1] === resultSeq),
    show({ ok: result && result.ok, meta: meta && meta.events, expected: [userSeq, resultSeq], header: text.split('\n')[0] }))
  check('35c · 块尾取回区间同样覆盖 result（不漏号）',
    !!(text.includes(`事件号 ${userSeq}–${resultSeq}`)),
    show({ expected: `${userSeq}–${resultSeq}`, tail: text.slice(-260) }))
}
await runCase('用例35 折叠注再压 l0 的 ev 覆盖 call+result', case35)

// 标记补出来的轮号只用于地图显示；compaction/start.turn 必须仍等于日志里真正开着的轮。
async function case34() {
  const session = fakeSession()
  session.seed.turnStart(1)
  session.seed.node('system/message', sysText('你是助手。'))
  session.seed.node('user/message', userText(W(350, '旧')))
  session.seed.node('assistant/message', { message: asstText(W(350, '旧答')) })
  session.seed.turnStart(2)
  session.seed.node('user/message', userText(W(100, '新')))
  session.seed.node('assistant/message', { message: asstText(W(100, '答')) })
  session.seed.node('user/message', {
    role: 'user',
    source: { kind: 'ebbing-context-marker' },
    content: [{ type: 'text', text: '〔轮次标记〕本轮 T4' }],
  })
  session.seed.node('user/message', userText(W(100, '后')))
  const agent = agentFor('e2e-open-turn-owner')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const before = readZones(ctx, session, agent, logger.fn)
  check('34a · 标记补出的 currentTurn=4，但真实开放轮仍是 2',
    before.currentTurn === 4 && before.openTurn === 2,
    show({ currentTurn: before.currentTurn, openTurn: before.openTurn }))
  const result = await runCompress(
    ctx, agent,
    { l0: { to: 'T1', title: '真实开放轮', summary: W(80, '压') } },
    config, logger.fn,
  )
  const start = session.appends.find((x) => x.type === 'compaction/start')
  check('34b · compaction/start.turn 用真实开放轮（不是标记补出的 4）',
    !!(result && result.ok === true && start && start.data.turn === 2),
    show({ ok: result && result.ok, start: start && start.data }))
}
await runCase('用例34 compaction/start.turn 取真实开放轮', case34)

await runCase('用例30 顶层 to 自动上提', case30)
await runCase('用例31 L1 区间中的空节点', case31)
await runCase('用例29 compress 工具 wrapper 的运行时 keepTurns', case29)
await runCase('用例27 l0 最后一轮的建议', case27)
await runCase('用例28 keepTurns 运行时值进入 compress 区间校验', case28)
await runCase('用例10 许可证闸门负例', case10)

// 用例36：最小可压占比是硬门槛（低于时不能直接压该层）；同一门槛也参与级联——
// L1 低于门槛时不算“还能压”，L2 可以单独压；门槛关掉后 L2 又会被级联要求带上 L1。
async function case36() {
  const gateUnder = { usage: { ratio: 0.2, used: 2000, budget: 10000 }, window: 10000 }
  const session = mixedBlocks()
  const agent = agentFor('e2e-agent-36a')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const zones = readZones(ctx, session, agent, logger.fn)
  const l1State = minCompressState(zones, 'l1', config, gateUnder.usage, gateUnder.window)
  const l2State = minCompressState(zones, 'l2', config, gateUnder.usage, gateUnder.window)
  check('36a · 夹具里 L1 低于门槛、L2 达到门槛',
    l1State.blocked === true && l2State.blocked === false, show({ l1: l1State, l2: l2State }))
  const alone = await runCompress(
    ctx, agent, { l2: { title: '只压 L2', summary: W(80, '压'), to: '1' } }, config, logger.fn, gateUnder,
  )
  check('36b · L1 低于门槛不算“还能压”时，L2 可单独压', !!(alone && alone.ok), show(alone && alone.reason))

  const session2 = mixedBlocks()
  const agent2 = agentFor('e2e-agent-36b')
  const ctx2 = fakeCtx(session2)
  issueLicense(ctx2, session2, agent2, logger.fn)
  const before = session2.appends.length
  const denied = await runCompress(
    ctx2, agent2, { l1: { title: '压 L1', summary: W(80, '压'), to: '1' } }, config, logger.fn, gateUnder,
  )
  check('36c · 明确请求低于门槛的 L1 被拒，且不写任何事件',
    denied && denied.ok === false && /低于最小可压占比/.test(String(denied.reason)) && session2.appends.length === before,
    show({ reason: denied && denied.reason, appends: session2.appends.length - before }))

  const session3 = mixedBlocks()
  const agent3 = agentFor('e2e-agent-36c')
  const ctx3 = fakeCtx(session3)
  issueLicense(ctx3, session3, agent3, logger.fn)
  const controlled = await runCompress(
    ctx3, agent3, { l2: { title: '对照', summary: W(80, '压'), to: '1' } },
    { ...config, minCompressPct: { l1: 0, l2: 0, l3: 0 } }, logger.fn, gateUnder,
  )
  check('36d · 对照：关掉门槛后同一调用因缺 L1 被级联拒绝',
    controlled && controlled.ok === false && /必须同时压/.test(String(controlled.reason)) && /l1/.test(String(controlled.reason)),
    show(controlled && controlled.reason))

  const session4 = mixedBlocks()
  const agent4 = agentFor('e2e-agent-36e')
  const ctx4 = fakeCtx(session4)
  issueLicense(ctx4, session4, agent4, logger.fn)
  const decimalDenied = await runCompress(
    ctx4, agent4, { l1: { title: '压 L1', summary: W(80, '压'), to: '1' } },
    { ...config, minCompressPct: { l1: 45.55, l2: 0, l3: 0 } }, logger.fn, gateUnder,
  )
  check('36e · 门槛拒因使用配置原值，与地图同口径（不四舍五入成 45.6）',
    decimalDenied && decimalDenied.ok === false
      && /低于最小可压占比 45\.55%/.test(String(decimalDenied.reason))
      && !/45\.6/.test(String(decimalDenied.reason)),
    show(decimalDenied && decimalDenied.reason))
}
await runCase('用例36 最小可压占比与级联', case36)

// 用例37：原文层 L0 不受最小可压占比门槛影响。
async function case37() {
  const session = rawTwoTurns(400)
  const agent = agentFor('e2e-agent-37')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const gate = { usage: { ratio: 0.2, used: 2000, budget: 10000 }, window: 10000 }
  const cfg = { ...config, minCompressPct: { l1: 100, l2: 100, l3: 100 } }
  const result = await runCompress(
    ctx, agent, { l0: { title: '原文', summary: W(120, '压'), to: 'T1' } }, cfg, logger.fn, gate,
  )
  check('37a · 阈值全设 100 时 l0 仍可压（L0 不受门槛影响）', !!(result && result.ok), show(result && result.reason))
}
await runCase('用例37 最小可压占比不影响 L0', case37)

// 用例38：自估未到实际输入上限 100% 时显式压缩不调用宿主工具结果剪枝；门槛拒绝不改上下文，
// 通过门槛后也直接按原区间预演与压缩。
async function case38() {
  const gateUnder = { usage: { ratio: 0.2, used: 2000, budget: 10000 }, window: 10000 }
  const args = { l1: { title: '压 L1', summary: W(80, '压'), to: '1' } }

  const session = mixedBlocks()
  const agent = agentFor('e2e-agent-38a')
  const ctx = fakeCtx(session)
  const logger = makeLogger()
  issueLicense(ctx, session, agent, logger.fn)
  const pruneCalls = []
  const pruner = {
    pruneSession: (s) => {
      pruneCalls.push(s)
      return { pruned: [], charsRemoved: 0 }
    },
  }
  const baseGet = ctx.get.bind(ctx)
  ctx.get = (name) => (name === 'toolResultPruner' ? pruner : baseGet(name))
  const before = session.appends.length
  const denied = await runCompress(ctx, agent, args, config, logger.fn, gateUnder)
  check('38a · 门槛拒绝发生时，pruneSession 一次都没被调用',
    denied && denied.ok === false && /低于最小可压占比/.test(String(denied.reason)) && pruneCalls.length === 0,
    show({ reason: denied && denied.reason, pruneCalls: pruneCalls.length }))
  check('38b · 门槛拒绝不写任何事件', session.appends.length === before,
    show(session.appends.length - before))

  const session2 = pruningScopeSession([W(150, '材')]).s
  const agent2 = agentFor('e2e-agent-38b')
  const ctx2 = fakeCtx(session2)
  issueLicense(ctx2, session2, agent2, logger.fn)
  const pruneCalls2 = []
  const pruner2 = {
    pruneSession: (s) => {
      pruneCalls2.push(s)
      return { pruned: [], charsRemoved: 0 }
    },
  }
  const baseGet2 = ctx2.get.bind(ctx2)
  ctx2.get = (name) => (name === 'toolResultPruner' ? pruner2 : baseGet2(name))
  const allowed = await runCompress(
    ctx2, agent2,
    { l0: { title: '压 T1', summary: W(80, '压'), to: 'T1' } },
    { ...config, minCompressPct: { l1: 0, l2: 0, l3: 0 } }, logger.fn, gateUnder,
  )
  check('38c · 通过门槛后也不调用剪枝器并正常压缩',
    allowed && allowed.ok === true && pruneCalls2.length === 0,
    show({ ok: allowed && allowed.ok, reason: allowed && allowed.reason, pruneCalls: pruneCalls2.length }))
}
await runCase('用例38 自估未满 100% 不先剪工具结果', case38)

// 用例39：结构拒因优先于门槛。退化表层（ambiguous）和空层请求由 ambiguous / buildOp
// 说话，而不是先报“本层低于门槛”。
async function case39() {
  const gateUnder = { usage: { ratio: 0.2, used: 2000, budget: 10000 }, window: 10000 }
  const logger = makeLogger()

  const emptySession = rawTwoTurns(400)
  const emptyAgent = agentFor('e2e-agent-39a')
  const emptyCtx = fakeCtx(emptySession)
  issueLicense(emptyCtx, emptySession, emptyAgent, logger.fn)
  const empty = await runCompress(
    emptyCtx, emptyAgent, { l1: { title: '空层', summary: W(80, '压'), to: '1' } },
    config, logger.fn, gateUnder,
  )
  check('39a · 空层请求保留 buildOp 的准确拒因，不被门槛预检遮住',
    empty && empty.ok === false
      && /l1 区(?:是空的|现在只有 0 块)/.test(String(empty.reason))
      && !/低于最小可压占比/.test(String(empty.reason)),
    show(empty && empty.reason))

  const ambSession = fakeSession()
  ambSession.seed.turnStart(1)
  ambSession.seed.node('system/message', sysText('你是助手。'))
  ambSession.seed.node('user/message', checkpointBlock('〔L1｜T1–T1｜ev 3–3〕L1 第一块', W(300, '摘'), 'ic-amb-1'))
  ambSession.seed.node('system/message', { role: 'system', content: [] })
  ambSession.seed.node('user/message', checkpointBlock('〔L1｜T2–T2｜ev 5–5〕L1 第二块', W(300, '摘'), 'ic-amb-2'))
  ambSession.deriveEventMessage = () => { throw new Error('模拟宿主逐节点投影不可用') }
  const ambAgent = agentFor('e2e-agent-39b')
  const ambCtx = fakeCtx(ambSession)
  issueLicense(ambCtx, ambSession, ambAgent, logger.fn)
  const ambiguous = await runCompress(
    ambCtx, ambAgent, { l1: { title: '退化表层', summary: W(80, '压'), to: '1' } },
    config, logger.fn, gateUnder,
  )
  check('39b · 退化表层（ambiguous）保留准确拒因，不被门槛预检遮住',
    ambiguous && ambiguous.ok === false
      && /这一版不敢压：表层里有空步骤/.test(String(ambiguous.reason))
      && !/低于最小可压占比/.test(String(ambiguous.reason)),
    show(ambiguous && ambiguous.reason))
}
await runCase('用例39 保留退化表层与空层的准确拒因', case39)

// 用例40：非空层请求了结构上不合法的 to（越界 / 最后一块）时，仍先给 buildOp 的
// 准确拒因，不能被后面的门槛预检抢先（回归修复 四轮 Nit 2）。
async function case40() {
  const gateUnder = { usage: { ratio: 0.2, used: 2000, budget: 10000 }, window: 10000 }
  const logger = makeLogger()
  const cases = [
    ['40a', 'e2e-agent-40a', 'to 越界', '3', /取不到第 3 块/],
    ['40b', 'e2e-agent-40b', '最后一块', '2', /最后一块不能压，最多写到 1/],
  ]
  for (const [id, agentId, label, to, pattern] of cases) {
    const session = mixedBlocks()
    const agent = agentFor(agentId)
    const ctx = fakeCtx(session)
    issueLicense(ctx, session, agent, logger.fn)
    const denied = await runCompress(
      ctx, agent, { l1: { title: '结构错', summary: W(80, '压'), to } },
      config, logger.fn, gateUnder,
    )
    check(`${id} · ${label}先报区间拒因，不被门槛预检遮住`,
      denied && denied.ok === false
        && pattern.test(String(denied.reason))
        && !/低于最小可压占比/.test(String(denied.reason)),
      show(denied && denied.reason))
  }
}
await runCase('用例40 结构性区间拒因优先于门槛', case40)

// 用例 41：真实 apply() 的 PTC 直接注入下，地图与压缩不能被“读回不可用”挡住。
async function ptcApplyHarness(session) {
  const ctx = fakeCtx(session)
  const handlers = new Map()
  const registered = new Map()
  const agentSections = new Map()
  const runCode = { name: 'run_code' }
  const readDef = { name: 'session_event_read' }
  let restricted = false
  let liveAgents = []
  const baseRoot = {
    include() { return () => {} },
    register() { return () => {} },
    get(name) { return name === 'run_code' ? runCode : undefined },
    getAll() { return [runCode] },
  }

  const registrations = {
    get(name) {
      if (name === 'session_event_read') return readDef
      return restricted ? undefined : registered.get(name)
    },
    getAll() {
      return [runCode, ...(restricted ? [] : [...registered.values()]), readDef]
    },
  }
  const prompt = {
    async assemble({ scope }) {
      return {
        tools: ctx.tools.getAll(scope),
        sections: [
          { name: 'ebbing-context', text: '' },
          { name: 'tools:ptc-only', text: agentSections.get('tools:ptc-only')?.text || 'PTC_ONLY' },
        ],
      }
    },
    section() { return () => {} },
  }
  const tools = {
    register(tool) {
      if (!tool || typeof tool.name !== 'string') return () => {}
      registered.set(tool.name, tool)
      return () => {
        if (registered.get(tool.name) === tool) registered.delete(tool.name)
      }
    },
    getAll(scope) {
      return baseRoot.getAll(scope)
    },
    get(name, scope) {
      return baseRoot.get(name, scope)
    },
    selectBaseRoot() { return baseRoot },
    getRegistration(name) {
      if (name === 'session_event_read') return readDef
      return restricted ? undefined : registered.get(name)
    },
    restrict() {
      restricted = true
      return () => { restricted = false }
    },
    setRoot(next) {
      const undoInclude = next.include?.(registrations)
      return () => {
        undoInclude?.()
      }
    },
  }
  ctx.tools = tools
  ctx.on = (event, handler) => { handlers.set(event, handler); return () => {} }
  ctx.effect = (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} }
  ctx.get = (name) => (name === 'systemPrompt' ? prompt
    : name === 'commands' ? undefined
      : name === 'agentLoop' || name === 'llm' ? {}
        : undefined)
  const agentPrompt = {
    section(section) {
      agentSections.set(section.name, section)
      return () => {
        if (agentSections.get(section.name) === section) agentSections.delete(section.name)
      }
    },
  }
  const agent = {
    id: 'e2e-ptc-41',
    options: { provider: 'deepseek', model: 'test-model' },
    ctx: {
      tools: {
        setRoot: tools.setRoot,
        selectBaseRoot: tools.selectBaseRoot,
        restrict: tools.restrict,
        getRegistration: tools.getRegistration,
        getAll: tools.getAll,
        get: tools.get,
      },
      systemPrompt: agentPrompt,
    },
  }
  ctx.agents = { requireInitiator: () => agent, list: () => liveAgents }
  apply(ctx, {
    ...DEFAULTS,
    keepTurns: 0,
    triggerPct: 0.75,
    requireSessionQuery: true,
    foldCallRecord: false,
  })
  liveAgents = [agent]
  const created = handlers.get('agent/created')
  if (typeof created === 'function') await created({ agent })
  return { handlers, agent, ctx, root: () => baseRoot, restricted: () => restricted, registered }
}

async function case41() {
  const session = fakeSession()
  session.seed.turnStart(1)
  session.seed.node('system/message', sysText('你是助手。'))
  session.seed.node('user/message', userText(W(400)))
  session.seed.node('assistant/message', { message: asstText(W(400)) })
  session.seed.turnStart(2)
  session.seed.node('user/message', userText(W(120)))
  session.seed.node('assistant/message', { message: asstText(W(120)) })
  session.seed.turnStart(3)
  session.seed.node('user/message', userText(W(120)))
  session.seed.node('assistant/message', { message: asstText(W(120)) })
  const h = await ptcApplyHarness(session)
  const root = h.root()
  const rootNames = () => root.getAll(h.agent).map((tool) => tool.name)
  check('41a · 真实 apply 的 PTC 直接注入存在且直接工具齐全',
    !!root && (() => {
      const names = rootNames().sort().join(',')
      return names === 'compress,context_map,run_code'
    })(),
    root && rootNames())
  const mapTool = h.registered.get('context_map')
  const compressTool = h.registered.get('compress')
  const exec = { agent: h.agent, callId: 'ptc-call-41' }
  const mapOut = await mapTool.execute({}, exec)
  check('41b · PTC 直接注入下 context_map 可用，不被 tools.get 的读回误判挡住',
    !!mapOut && /可压位置/.test(mapOut.text) && !/会话读回/.test(mapOut.text),
    mapOut && mapOut.text.slice(0, 260))
  const compressOut = await compressTool.execute({
    l0: { title: 'PTC 工具', summary: W(120, '压'), to: 'T1' },
  }, exec)
  check('41c · PTC 直接注入下 compress 成功（地图已发证、四事件落盘）',
    !!compressOut && !/没能压缩/.test(compressOut.text) && session.appends.length === 4,
    { text: compressOut && compressOut.text.slice(0, 260), appends: session.appends.map((a) => a.type) })
}
await runCase('用例41 PTC 直接注入下真实工具执行', case41)

async function case42() {
  const session = rawThreeTurns()
  const h = await ptcApplyHarness(session)
  const old = h.agent
  const fresh = { ...old, ctx: { ...old.ctx } }
  const names = (agent) => h.root().getAll(agent).map((tool) => tool.name)
  await h.handlers.get('agent/created')({ agent: fresh })
  check('42a · 同 id 新完整对象创建后由新对象接管直接工具与 restriction',
    names(fresh).filter((name) => name === 'compress' || name === 'context_map').length === 2
      && h.restricted() === true,
    { fresh: names(fresh), restricted: h.restricted() })
  await h.registered.get('context_map').execute({}, { agent: fresh, callId: 'ptc-call-42-map' })
  await h.handlers.get('agent/disposed')({ agent: old })
  check('42b · 旧对象迟到销毁不清掉新对象的直接工具与 restriction',
    names(fresh).includes('compress') && names(fresh).includes('context_map')
      && names(old).every((name) => name !== 'compress' && name !== 'context_map')
      && h.restricted() === true,
    { fresh: names(fresh), old: names(old), restricted: h.restricted() })
  const compressOut = await h.registered.get('compress').execute({
    l0: { title: '迟到销毁后的压缩', summary: W(120, '压'), to: 'T1' },
  }, { agent: fresh, callId: 'ptc-call-42-compress' })
  check('42c · 旧对象迟到销毁不清掉同 id 新对象的许可证',
    !!compressOut && !/还没看过地图|先调用 context_map|没能压缩/.test(String(compressOut.text))
      && session.appends.length === 4,
    { text: compressOut && compressOut.text.slice(0, 220), appends: session.appends.map((a) => a.type) })
}
await runCase('用例42 同 id 新对象的迟到旧销毁隔离', case42)

// 用例47：真实 compress 工具在自估未到 100% 时不查询也不调用剪枝服务，回执不出现
// “顺带剪短”或“剪枝中途失败”这类副作用。
async function case47() {
  const session = pruningScopeSession([W(150, '材')]).s
  const h = await ptcApplyHarness(session)
  let pruneCalls = 0
  const lookups = []
  const pruner = {
    config: { thresholdChars: 100 },
    measureContent: () => 0,
    pruneSession: () => { pruneCalls += 1; return { pruned: [], charsRemoved: 17 } },
  }
  const baseGet = h.ctx.get.bind(h.ctx)
  h.ctx.get = (name) => {
    if (name === 'toolResultPruner' || name === 'agentPresets') lookups.push(name)
    if (name === 'toolResultPruner') return pruner
    return baseGet(name)
  }
  await h.registered.get('context_map').execute({}, { agent: h.agent, callId: 'ptc-call-47-map' })
  const compressOut = await h.registered.get('compress').execute({
    l0: { title: '缓存优先的成功回执', summary: W(120, '压'), to: 'T1' },
  }, { agent: h.agent, callId: 'ptc-call-47-compress' })
  check('47 · 真实 compress 工具不调用剪枝器，成功回执没有剪枝副作用说明',
    !!compressOut && !/没能压缩/.test(String(compressOut.text))
      && !/剪短|剪枝中途失败|顺带把超大/.test(String(compressOut.text))
      && pruneCalls === 0 && lookups.length === 0
      && session.appends.length === 4,
    { text: compressOut && compressOut.text.slice(0, 300), pruneCalls, lookups, appends: session.appends.map((a) => a.type) })
}
await runCase('用例47 真实工具在 100% 前不接线剪枝', case47)

// 用例48：自估未到 100% 时显式压缩不查询、不调用宿主工具结果剪枝器。
// 预检拒绝不改动历史；原本会先被剪短再因净收益被拒的长摘要，现在按原区间一次通过。
function pruningScopeSession(currentTexts = [W(150, '材')]) {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', userText(W(200, '旧一')))
  s.seed.node('assistant/message', { message: toolCallMsg([
    { name: 'run_code', type: 'tool-call', id: 'call-old-1', arguments: '{}' },
  ]) })
  const oldOne = s.seed.node('tool/result', {
    message: {
      role: 'tool',
      source: { callId: 'call-old-1' },
      toolCallId: 'call-old-1',
      content: [{ type: 'text', text: W(150, '材') }],
    },
  })
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(180, '旧二')))
  s.seed.node('assistant/message', { message: toolCallMsg([
    { name: 'run_code', type: 'tool-call', id: 'call-old-2', arguments: '{}' },
  ]) })
  const oldTwo = s.seed.node('tool/result', {
    message: {
      role: 'tool',
      source: { callId: 'call-old-2' },
      toolCallId: 'call-old-2',
      content: [{ type: 'text', text: W(150, '材') }],
    },
  })
  s.seed.turnStart(3)
  s.seed.node('user/message', userText('当前轮'))
  s.seed.node('assistant/message', { message: toolCallMsg([
    { name: 'run_code', type: 'tool-call', id: 'call-current', arguments: '{}' },
  ]) })
  const currents = currentTexts.map((text) => s.seed.node('tool/result', {
    message: {
      role: 'tool',
      source: { callId: 'call-current' },
      toolCallId: 'call-current',
      content: [{ type: 'text', text }],
    },
  }))
  return { s, oldOne, oldTwo, currents }
}

function cacheFirstLargeFixture() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', userText(W(200, '旧一')))
  s.seed.node('assistant/message', { message: toolCallMsg([
    { name: 'run_code', type: 'tool-call', id: 'call-big', arguments: '{}' },
  ]) })
  s.seed.node('tool/result', {
    message: {
      role: 'tool',
      source: { callId: 'call-big' },
      toolCallId: 'call-big',
      content: [{ type: 'text', text: W(21894, '材') }],
    },
  })
  s.seed.turnStart(2)
  s.seed.node('user/message', userText('二'))
  s.seed.node('assistant/message', { message: asstText('二') })
  s.seed.turnStart(3)
  s.seed.node('user/message', userText('当前轮'))
  return s
}

function gainRejectFixture() {
  const s = fakeSession()
  s.seed.turnStart(1)
  s.seed.node('system/message', sysText('你是助手。'))
  s.seed.node('user/message', userText(W(200)))
  s.seed.node('assistant/message', { message: toolCallMsg([
    { type: 'tool-call', name: 'lookup', id: 'c-old', arguments: '{}' },
  ]) })
  s.seed.node('tool/result', {
    message: { role: 'tool', toolCallId: 'c-old', source: { callId: 'c-old' }, content: [{ type: 'text', text: W(200, '果') }] },
  })
  s.seed.turnStart(2)
  s.seed.node('user/message', userText(W(60, '短')))
  s.seed.node('assistant/message', { message: asstText(W(60, '短')) })
  s.seed.turnStart(3)
  s.seed.node('user/message', userText('当前轮'))
  return s
}

async function case48() {
  const run = async (id, session, args, cfg = config) => {
    const agent = agentFor(id)
    const ctx = fakeCtx(session)
    const calls = []
    const lookups = []
    const pruner = {
      config: { thresholdChars: 100 },
      measureContent: () => 0,
      pruneSession: (s) => {
        calls.push(s)
        return { pruned: [], charsRemoved: 176 }
      },
    }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'toolResultPruner' || name === 'agentPresets') lookups.push(name)
      if (name === 'toolResultPruner') return pruner
      return baseGet(name)
    }
    const logger = makeLogger()
    issueLicense(ctx, session, agent, logger.fn)
    const beforeNodes = session.surface.nodes.slice()
    const beforeMessages = session.deriveMessages().map(textOf)
    const result = await runCompress(ctx, agent, args, cfg, logger.fn)
    return { result, calls, lookups, session, beforeNodes, beforeMessages }
  }

  const rejected = await run(
    'e2e-agent-48a', gainRejectFixture(),
    { l0: { title: '短段', summary: W(300, '压'), to: 'T2' } },
    { ...config, pruneFirst: true },
  )
  check('48a · 预演被拒时不调用剪枝器、不写事件，历史逐节点不变',
    rejected.result && rejected.result.ok === false
      && /整批预演没通过/.test(String(rejected.result.reason))
      && /本次没有写入分层摘要，也没有改动会话记录/.test(String(rejected.result.reason))
      && !/剪短|剪枝/.test(String(rejected.result.reason))
      && rejected.calls.length === 0 && rejected.lookups.length === 0
      && rejected.session.appends.length === 0
      && show(rejected.session.surface.nodes) === show(rejected.beforeNodes)
      && show(rejected.session.deriveMessages().map(textOf)) === show(rejected.beforeMessages),
    show({ calls: rejected.calls.length, lookups: rejected.lookups, reason: rejected.result && rejected.result.reason, appends: rejected.session.appends.length }))

  const passed = await run(
    'e2e-agent-48b', cacheFirstLargeFixture(),
    { l0: { title: '长摘要一次通过', summary: W(7500, '摘'), to: 'T1' } },
    { ...config, pruneFirst: true },
  )
  check('48b · 原本会被先剪后拒的长摘要，开旧 pruneFirst 也按原区间一次通过',
    passed.result && passed.result.ok === true
      && passed.calls.length === 0 && passed.lookups.length === 0
      && passed.session.appends.length === 4
      && passed.session.appends.every((a) => a.type !== 'compaction/prune')
      && passed.result.prunedChars === 0 && passed.result.pruneUncertain === false,
    show({ ok: passed.result && passed.result.ok, reason: passed.result && passed.result.reason, calls: passed.calls.length, lookups: passed.lookups, appends: passed.session.appends.map((a) => a.type) }))

  const off = await run(
    'e2e-agent-48c', cacheFirstLargeFixture(),
    { l0: { title: '旧开关关闭也不剪', summary: W(400, '摘'), to: 'T1' } },
    { ...config, pruneFirst: false },
  )
  check('48c · pruneFirst=false 同样不查询剪枝服务并正常压缩',
    off.result && off.result.ok === true && off.calls.length === 0 && off.lookups.length === 0
      && off.result.prunedChars === 0 && off.result.pruneUncertain === false,
    show({ ok: off.result && off.result.ok, calls: off.calls.length, lookups: off.lookups }))
}
await runCase('用例48 自估未满 100% 的 cache-first 路径', case48)

// 用例49：pruneFirst 默认开启，但门槛是本插件自估总占用达到实际输入上限 100%；
// 只看这个门槛，不看宿主 usage.ratio。达到后才剪本次显式区间里的旧工具结果。
async function case49() {
  const run = async (id, session, args, gate, cfg = config, throwPrune = false) => {
    const agent = agentFor(id)
    const ctx = fakeCtx(session)
    const calls = []
    const lookups = []
    const pruner = {
      config: { thresholdChars: 100 },
      measureContent: () => 0,
      pruneSession: (s) => {
        calls.push(s)
        if (throwPrune) throw new Error('模拟剪枝中途拒绝')
        return { pruned: [], charsRemoved: 42 }
      },
    }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'toolResultPruner' || name === 'agentPresets') lookups.push(name)
      if (name === 'toolResultPruner') return pruner
      return baseGet(name)
    }
    const logger = makeLogger()
    issueLicense(ctx, session, agent, logger.fn)
    const result = await runCompress(ctx, agent, args, cfg, logger.fn, gate)
    return { result, calls, lookups, session }
  }

  const selfFull = { usage: { ratio: 0.2, used: 20, budget: 100 }, window: 100 }
  const hostNearlyFull = { usage: { ratio: 0.99, used: 9900000, budget: 10000000 }, window: 10000000 }
  const args = { l0: { title: '压 T1', summary: W(120, '压'), to: 'T1' } }

  const one = pruningScopeSession()
  const pruned = await run('e2e-agent-49a', one.s, args, selfFull)
  check('49a · 默认开启；宿主 ratio 只有 0.2 但自估达到 100% 时剪本次 T1 区间，当前轮与 T2 不进视图',
    pruned.result && pruned.result.ok === true && pruned.calls.length === 1
      && show(pruned.calls[0].surface.nodes) === show([one.oldOne])
      && !pruned.calls[0].surface.nodes.includes(one.oldTwo)
      && !pruned.calls[0].surface.nodes.includes(one.currents[0])
      && pruned.result.prunedChars === 42 && pruned.result.pruneUncertain === false,
    show({
      ok: pruned.result && pruned.result.ok,
      reason: pruned.result && pruned.result.reason,
      calls: pruned.calls.length,
      seen: pruned.calls[0] && pruned.calls[0].surface.nodes,
      expected: [one.oldOne, one.oldTwo, one.currents[0]],
    }))

  const low = await run('e2e-agent-49b', pruningScopeSession().s, args, hostNearlyFull)
  check('49b · 宿主 ratio 到 0.99 但自估未满 100%：不查询、不调用剪枝器',
    low.result && low.result.ok === true && low.calls.length === 0 && low.lookups.length === 0
      && low.result.prunedChars === 0 && low.result.pruneUncertain === false,
    show({ ok: low.result && low.result.ok, calls: low.calls.length, lookups: low.lookups }))

  const off = await run('e2e-agent-49c', pruningScopeSession().s, args, selfFull, { ...config, pruneFirst: false })
  check('49c · 自估达到 100% 但 pruneFirst=false：关闭这条主动剪枝',
    off.result && off.result.ok === true && off.calls.length === 0 && off.lookups.length === 0,
    show({ ok: off.result && off.result.ok, calls: off.calls.length, lookups: off.lookups }))

  const deniedSession = pruningScopeSession().s
  const denied = await run('e2e-agent-49d', deniedSession,
    { l1: { title: '空层', summary: W(80, '压'), to: '1' } }, selfFull)
  check('49d · 自估达到 100% 但结构预检拒绝：不先剪、不写事件',
    denied.result && denied.result.ok === false
      && /l1 区现在只有 0 块/.test(String(denied.result.reason))
      && denied.calls.length === 0 && denied.lookups.length === 0
      && deniedSession.appends.length === 0,
    show({ reason: denied.result && denied.result.reason, calls: denied.calls.length, appends: deniedSession.appends.length }))

  const thrown = await run('e2e-agent-49e', pruningScopeSession().s, args, selfFull, config, true)
  const thrownLines = thrown.result && thrown.result.ok
    ? receiptLines(thrown.result.results, { pruneUncertain: thrown.result.pruneUncertain === true })
    : []
  check('49e · 自估 100% 下剪枝中途抛错：压缩可继续，但回执保留“可能已剪短”',
    thrown.result && thrown.result.ok === true && thrown.calls.length === 1
      && thrown.result.prunedChars === 0 && thrown.result.pruneUncertain === true
      && thrownLines.some((line) => /剪枝中途失败，可能已有旧工具结果被剪短/.test(line)),
    show({ ok: thrown.result && thrown.result.ok, calls: thrown.calls.length, prunedChars: thrown.result && thrown.result.prunedChars, uncertain: thrown.result && thrown.result.pruneUncertain, lines: thrownLines }))

  const rejected = await run('e2e-agent-49f', gainRejectFixture(),
    { l0: { title: '短段', summary: W(300, '压'), to: 'T2' } }, selfFull)
  check('49f · 自估 100% 先剪后预演仍拒：回执说明已剪短，不再说没有改动会话记录',
    rejected.result && rejected.result.ok === false && rejected.calls.length === 1
      && /整批预演没通过/.test(String(rejected.result.reason))
      && /本次没有写入分层摘要；已把旧工具结果剪短 42 个字符/.test(String(rejected.result.reason))
      && !/也没有改动会话记录/.test(String(rejected.result.reason)),
    show({ calls: rejected.calls.length, reason: rejected.result && rejected.result.reason }))

  // 49g–49i：按未舍入的自估值做三点边界，预算分别比自估大 1、相等、小 1。
  // 只改 `>=` 为 `>` 时，等号这一点必须变红。
  for (const delta of [-1, 0, 1]) {
    const s = pruningScopeSession().s
    const agent = agentFor(`e2e-agent-49-eq-${delta}`)
    const ctx = fakeCtx(s)
    const calls = []
    const lookups = []
    const pruner = {
      config: { thresholdChars: 100 },
      measureContent: () => 0,
      pruneSession: () => { calls.push(true); return { pruned: [], charsRemoved: 0 } },
    }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'toolResultPruner' || name === 'agentPresets') lookups.push(name)
      if (name === 'toolResultPruner') return pruner
      return baseGet(name)
    }
    const logger = makeLogger()
    const selfUsed = selfUsageOf(readZones(ctx, s, agent, () => {}))
    const limit = selfUsed - delta
    issueLicense(ctx, s, agent, logger.fn)
    const result = await runCompress(ctx, agent,
      { l0: { title: '等号边界', summary: W(120, '压'), to: 'T1' } },
      config, logger.fn, { window: limit, usage: { ratio: 0.2, budget: limit } })
    const shouldPrune = delta >= 0
    const label = delta < 0 ? '自估比上限小 1' : delta === 0 ? '自估恰好等于上限' : '自估比上限大 1'
    check(`49${delta === -1 ? 'g' : delta === 0 ? 'h' : 'i'} · ${label}：${shouldPrune ? '查询并剪枝' : '不查询不剪枝'}`,
      result && result.ok === true
        && calls.length === (shouldPrune ? 1 : 0)
        && (lookups.length > 0) === shouldPrune
        && result.prunedChars === 0 && result.pruneUncertain === false,
      show({ delta, selfUsed, limit, calls: calls.length, lookups, ok: result && result.ok, reason: result && result.reason }))
  }
}
await runCase('用例49 默认剪枝只在自估 100% 时触发', case49)

console.log('\n—— 用例小结 ——')
for (const c of caseVerdicts) {
  console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.label}`)
}
console.log(`\n共 ${total} 项断言，失败 ${failed} 项。`)
if (failed > 0) process.exit(1)
