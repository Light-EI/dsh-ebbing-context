// 胶水层冒烟：把 apply() 挂到假 ctx 上，真跑一次 agent/pre-step。
// 纯函数测试测不到这一层——"引用了外层作用域的变量却没接收成参数"这类错误，
// 只有真跑一遍才会现形（ee1fb7e 就是这么漏过去的）。
// 跑法：node plugin/test/prestep.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, inject, describeResults, foldPending, receiptLines, resetGrowthBaseline, sceneContinues, sceneOfFlags, RECEIPT_CONTINUE_LINE, RECEIPT_STOP_LINE, RECEIPT_WAKE_TOP_LINE, REMINDER_HEADER } from '../index.js'
import { readGrowth, writeGrowth } from '../lib/state.js'
import { DEFAULTS as REAL_DEFAULTS } from '../lib/config.js'
import { FOLD_NOTE_HEAD, FOLD_NOTE_MARK } from '../lib/callfold.js'
import { attachLegacyRequestFailure } from '../lib/host/request-error.js'
import { attachFinishRequestFailure } from '../lib/host/request-finish.js'
import { promptAudience } from '../lib/host/routing.js'

// 测试主线直接使用真实默认（含三层 45% 门槛）；只有专门隔离增长额度/回灌等力学、
// 夹具层很小而会被门槛拦下的旧用例，才在各自配置里显式使用 LEGACY_THRESHOLDS_OFF。
const DEFAULTS = { ...REAL_DEFAULTS }
const LEGACY_THRESHOLDS_OFF = { minCompressPct: { l1: 0, l2: 0, l3: 0 } }

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

// 假会话：nodes 与 deriveMessages 一一对齐；append 带 surfaceOp 时按真实 splice 语义替换。
function fakeSession(nodes, messages) {
  let seq = 9000
  const session = {
    appends: [],
    get surface() {
      return { nodes: nodes.slice() }
    },
    deriveMessages() {
      return messages.slice()
    },
    append(type, data, opts) {
      session.appends.push({ type, data, opts })
      if (opts && opts.surfaceOp && typeof opts.surfaceOp === 'object') {
        const start = nodes.indexOf(opts.surfaceOp.startSeq)
        const end = nodes.indexOf(opts.surfaceOp.endSeq)
        const removed = end - start + 1
        nodes.splice(start, removed, seq++)
        messages.splice(start, removed, { role: 'user', content: data.content, source: data.source })
      }
      // 真实宿主的 append 返回**事件对象**（带 seq），不是数字：假桩返回数字会掩盖 sourceEventSeqs 之类的假设。
      const out = seq - 1
      return { type, seq: out, data, time: Date.now() }
    },
  }
  return session
}

const callMessage = (ids) => ({  role: 'assistant',
  content: ids.map(([name, id]) => ({ type: 'tool-call', name, id, arguments: '{"x":1}' })),
})
const resultMessage = (id) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: '成功' }] })

// 会话里现在有两类插件写的节点：提醒（#1）与轮次标记（#2）。
// 断言"没写提醒"时必须按 kind 过滤，否则会被每轮都写的轮次标记绊倒。
const NOTICE_KIND = 'cordis-host-runner'
const MARKER_KIND = 'ebbing-context-marker'
const onlyKind = (session, kind) =>
  session.appends.filter((a) => a.data && a.data.source && a.data.source.kind === kind)

// 假 ctx：只实现插件真正用到的接口，够跑起来就行。
function fakeCtx(session, options = {}) {
  const tools = []
  const commands = []
  const handlers = new Map()
  const warmOnStep = options.warm !== false
  const warmCreated = async (agent) => {
    const created = handlers.get('agent/created')
    if (typeof created === 'function' && agent) await created({ agent })
  }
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
  const services = { configEditor: options.configEditor }
  const pendingInjects = []
  const ctx = {
    tools,
    commands,
    handlers,
    session,
    toolsApi: { register: null },
    inject(names, cb) {
      const run = () => {
        const scope = { ...ctx }
        for (const name of names) scope[name] = services[name]
        cb(scope)
      }
      if (names.every((name) => services[name] !== undefined)) run()
      else pendingInjects.push({ names, run })
    },
    provide(name, value) {
      services[name] = value
      let again = true
      while (again) {
        again = false
        for (let i = 0; i < pendingInjects.length; i++) {
          if (pendingInjects[i].names.every((name) => services[name] !== undefined)) {
            pendingInjects.splice(i, 1)[0].run()
            again = true
            break
          }
        }
      }
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'commands') return { register: (cmd) => (commands.push(cmd), () => {}) }
      if (name === 'systemPrompt') return prompt
      if (name === 'agentLoop' || name === 'llm') return {}
      return undefined
    },
    on(event, handler) {
      if (warmOnStep && event === 'agent/pre-step') {
        handlers.set(event, async (payload, next) => {
          await warmCreated(payload && payload.agent)
          return handler(payload, next)
        })
      } else if (warmOnStep && event === 'agent/turn-stopping') {
        handlers.set(event, async (payload) => {
          await warmCreated(payload && payload.agent)
          return handler(payload)
        })
      } else if (warmOnStep && (event === 'agent/request-finish' || event === 'agent/request-error')) {
        handlers.set(event, async (payload, next) => {
          await warmCreated(payload && payload.agent)
          return handler(payload, next)
        })
      } else {
        handlers.set(event, handler)
      }
      return () => {}
    },
    sessions: { get: () => session },
    agents: {
      requireInitiator: () => ({ id: 'a1' }),
      list: () => [{ id: 'a1', session }],
    },
    sessionProjections: { stateOf: () => null },
    registerTools: null,
    toolRegister: (tool) => {
      tools.push(tool)
      return () => {}
    },
  }
  return ctx
}

await check('/context-status 第一行报告表层读到什么（正向信号）', async () => {
  const session = blockSession(2, 100)
  const ctx = fakeCtx(session)
  ctx.session = session
  ctx.tools = { resolve() {}, register: () => () => {} }
  apply(ctx, { ...DEFAULTS })
  await ctx.handlers.get('agent/created')({ agent: { id: 'a1' } })
  const cmd = ctx.commands[0]
  const res = cmd.handler({ agent: { id: 'a1' } })
  assert.equal(res.kind, 'success')
  assert.match(res.text.split('\n')[0], /^表层读取：正常（2 个节点 \/ 2 条消息）$/)
  assert.ok(res.text.includes('L1'), '地图正文仍要跟着出现')
})

await check('/context-status 顶部报告 Host 组合不完整（agent-loop/llm 缺失）', async () => {
  const session = blockSession(2, 100)
  const ctx = fakeCtx(session)
  ctx.session = session
  ctx.tools = { resolve() {}, register: () => () => {} }
  const inner = ctx.get
  ctx.get = (name) => (name === 'agentLoop' || name === 'llm' ? undefined : inner(name))
  apply(ctx, { ...DEFAULTS })
  await warmAgent(ctx)
  const res = ctx.commands[0].handler({ agent: { id: 'a1' } })
  assert.match(res.text.split('\n')[0], /Host 组合不完整/)
  assert.match(res.text, /agentLoop、llm/)
})

await check('冷 cache 补探期间取消：不得给已取消的轮补写轮次标记', async () => {
  const session = blockSession(2, 100)
  const ctx = fakeCtx(session, { warm: false })
  ctx.session = session
  ctx.tools = { resolve() {}, register: () => () => {} }
  apply(ctx, { ...DEFAULTS })
  const agent = { id: 'a1' }
  const aborter = new AbortController()
  aborter.abort()
  let nextCalled = 0
  await ctx.handlers.get('agent/pre-step')({ agent, turn: 1, step: 1, signal: aborter.signal }, () => { nextCalled += 1 })
  assert.equal(nextCalled, 1, '取消后仍要放行，不阻断宿主')
  assert.equal(onlyKind(session, MARKER_KIND).length, 0, '取消后不得写轮次标记')
})

await check('apply() 能挂上：两个工具 + 一条命令', async () => {
  const registered = []
  const ctx = fakeCtx(null)
  // tools 是服务对象而不是数组：换成只记录注册的注册器
  ctx.tools = { resolve() {}, register: (tool) => (registered.push(tool), () => {}) }
  apply(ctx, {})
  assert.deepEqual(inject, ['tools', 'sessions', 'tokenMeter', 'agents', 'systemPrompt'], 'systemPrompt 必须是硬注入，缺了不能 fail-open')
  assert.deepEqual(registered.map((t) => t.name).sort(), ['compress', 'context_map'])
  // 0.3.0-rc.1 的 ToolDefinition 仍要求 canonical `output`，execute 返回该 output 的值。
  // 这两个字段缺一个，宿主会在注册期/执行期直接拒绝；这里钉住形状，避免“测试绿但装不上”。
  for (const tool of registered) {
    assert.ok(tool.output && tool.output.schema, `${tool.name} 缺 output.schema`)
    assert.equal(typeof tool.output.render, 'function', `${tool.name} 缺 output.render`)
    assert.equal(typeof tool.execute, 'function', `${tool.name} 缺 execute`)
  }
  const mapDesc = registered.find((t) => t.name === 'context_map').description
  assert.match(mapDesc, /所有 compress 成功回执只带逐层结果与一行占用，不附地图/, 'context_map 描述要跟所有成功回执新行为')
  assert.match(mapDesc, /只有回执里的场景句说本轮结束时才收手/, '不能把普通压缩说成本轮已经结束')
  assert.doesNotMatch(mapDesc, /除轮末叫醒压缩轮以外的成功回执/, '旧描述不能残留')
  const compressDesc = registered.find((t) => t.name === 'compress').description
  assert.match(compressDesc, /原文事件仍在会话日志里/, '/compact 文案不能再说原文取不回')
  assert.doesNotMatch(compressDesc, /再也取不回/, '旧恐吓文案不能残留')
  assert.equal(ctx.commands.length, 1)
  assert.equal(ctx.commands[0].name, 'context-status')
  assert.equal(typeof ctx.handlers.get('agent/pre-step'), 'function')
})

// 真机（OpenAI 兼容线）会因为嵌套对象里的 `required: true` 整轮失败：
// `Invalid schema for function 'compress': true is not of type "array"`。
// 这里按宿主自己的 raw-schema 边界逐条核（dsh-tools 的 assertSupportedJsonSchema）：
// ① required 必须是字符串数组；② 数组里的名字必须在 properties 里声明过；
// ③ additionalProperties 出现时必须是布尔；④ 只许出现受支持的少数关键字。
const SCHEMA_KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
function schemaViolations(root, path) {
  const bad = []
  const walk = (node, at) => {
    if (!node || typeof node !== 'object') { bad.push(`${at} 不是对象`); return }
    for (const key of Object.keys(node)) if (!SCHEMA_KEYWORDS.has(key)) bad.push(`${at}.${key} 不是受支持的关键字`)
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.some((x) => typeof x !== 'string')) bad.push(`${at}.required 不是字符串数组`)
      else for (const name of node.required) if (!node.properties || !(name in node.properties)) bad.push(`${at}.required 里的 ${name} 没在 properties 里`)
    }
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') bad.push(`${at}.additionalProperties 不是布尔`)
    for (const [key, value] of Object.entries(node.properties || {})) walk(value, `${at}.properties.${key}`)
  }
  walk(root, path)
  return bad
}

await check('compress 的参数树符合宿主 raw-schema 边界（嵌套层用 required 数组）', async () => {
  const registered = []
  const ctx = fakeCtx(null)
  ctx.tools = { resolve() {}, register: (tool) => (registered.push(tool), () => {}) }
  apply(ctx, {})
  const compress = registered.find((t) => t.name === 'compress')
  assert.deepEqual(schemaViolations(compress.parameters, 'parameters'), [])

  const blocks = compress.parameters.properties
  assert.deepEqual(Object.keys(blocks).sort(), ['l0', 'l1', 'l2', 'l3'])
  assert.deepEqual([...blocks.l3.required].sort(), ['summary', 'title'])
  assert.deepEqual([...blocks.l0.required].sort(), ['summary', 'title', 'to'])
})

await check('pre-step 空跑：不抛异常，且一定调用 next()', async () => {
  const session = fakeSession([10], [{ role: 'user', content: [{ type: 'text', text: '你好' }] }])
  const ctx = fakeCtx(session)
  ctx.tools = { resolve() {}, register: () => () => {} }
  apply(ctx, {})
  const handler = ctx.handlers.get('agent/pre-step')
  let nexted = false
  await handler({ agent: { id: 'a1' }, turn: 3, step: 1 }, () => {
    nexted = true
  })
  assert.equal(nexted, true)
})

// —— 提醒的投递时机（用户要求：固定在本轮收尾、用户下一句话之前）——

function usageSession(used) {
  const session = fakeSession([10], [{ role: 'user', content: [{ type: 'text', text: '你好' }] }])
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 1000 })
  session.used = used
  return session
}

// 到线测试需要一个「真压得动」的会话：三个 L1 块（zoneRangeCost 取前两块，成本才够地板），L1 区上限调到 0.5（块合计不越区），
// 窗口 4000、used 3600 = 90% 到线。2026-11-14 起到线统一当步内联，不再分可压/不可压。
const LINE_CONFIG = { ...DEFAULTS, reservedTokens: 0, budget: { ...DEFAULTS.budget, l1: 0.5 } }

function lineSession(used = 3600) {
  const session = blockSession(3, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = used
  return session
}

function capturePrompt(captured) {
  return {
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
    section(section) {
      captured.push(section.text)
      return () => {}
    },
  }
}

async function promptAndCompressFor(config) {
  const session = usageSession(120)
  const ctx = usageCtx(session)
  const captured = []
  const registered = []
  ctx.tools = {
    resolve() {},
    register: (tool) => (registered.push(tool), () => {}),
    get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined),
  }
  ctx.get = (name) => (name === 'systemPrompt' ? capturePrompt(captured) : name === 'commands' ? { register: () => () => {} } : undefined)
  apply(ctx, config)
  await warmAgent(ctx)
  const prompt = captured.map((t) => (typeof t === 'function' ? t({ agent: { id: 'a1' } }) : t)).join('')
  const compress = registered.find((tool) => tool.name === 'compress')
  return { prompt, description: compress ? compress.description : '' }
}

async function warmAgent(ctx, id = 'a1') {
  const listener = ctx.handlers.get('agent/created')
  if (typeof listener === 'function') await listener({ agent: { id } })
}

function usageCtx(session, options = {}) {
  const ctx = fakeCtx(session, options)
  // 会话搜索必须装着：提醒现在走同一道闸门（回归修复），没装就不叫醒。
  ctx.tools = { resolve() {}, register: () => () => {}, get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  ctx.tokenMeter = { measure: () => ({ totalTokens: session.used }) }
  return ctx
}

const STEP = (turn, step = 1, extra = {}) => ({ agent: wakeAgent(), turn, step, signal: new AbortController().signal, ...extra })

// 被叫醒的那个 agent：followup 只是把消息排进 inbox 的 next-turn，宿主在本轮结束后自己开新一轮。
function wakeAgent() {
  const agent = {
    id: 'a1',
    followups: [],
    replaced: [],
    inbox: {
      // 宿主每轮只认领一条 next-turn（agent-loop 的 claim 是 mutate(..., 0, 1, ...)），
      // 所以这里模拟真实的 pending 列表：默认空。
      nextTurn: [],
      replace(messageId, message) {
        const at = agent.inbox.nextTurn.findIndex((m) => m.id === messageId)
        if (at < 0) return false
        agent.inbox.nextTurn[at] = message
        agent.replaced.push({ messageId, message })
        return true
      },
    },
    followup(message) {
      agent.followups.push(message)
      agent.inbox.nextTurn.push(message)
    },
  }
  return agent
}

// 会真的跟着 append/replace 更新表层的假会话：溢出压缩/内联旧地图校正的回归需要
// “旧节点真的从表层消失、提醒节点真的还在”这一层，旧的固定数组 fakeSession 做不到。
function evolvingSession(blockCount = 3, chars = 150) {
  let nextSeq = 1
  const log = []
  const nodes = []
  const derive = (event) => {
    if (!event) return null
    if (event.type === 'user/message' || event.type === 'system/message' || event.type === 'developer/message') return event.data || null
    if (event.type === 'assistant/message') return (event.data && event.data.message) || null
    if (event.type === 'tool/result') return (event.data && event.data.message) || null
    return null
  }
  const session = {
    appends: [],
    log,
    used: 0,
    seq: 0,
    get surface() { return { nodes: nodes.slice() } },
    deriveMessages() {
      return nodes.map((seq) => derive(log[seq])).filter(Boolean)
    },
    deriveEventMessage(event) { return derive(event) },
    append(type, data, opts) {
      const seq = nextSeq++
      const event = { type, data, seq }
      log[seq] = event
      session.appends.push({ type, data, opts, seq })
      if (opts && opts.surfaceOp === 'append') nodes.push(seq)
      else if (opts && opts.surfaceOp && opts.surfaceOp.op === 'replace') {
        const at = nodes.indexOf(opts.surfaceOp.startSeq)
        const to = nodes.indexOf(opts.surfaceOp.endSeq)
        if (at < 0 || to < at) throw new Error('evolvingSession: replace range not on surface')
        nodes.splice(at, to - at + 1, seq)
      }
      session.seq = seq
      return event
    },
    requestContext: () => ({ contextWindow: 4000 }),
    requestHeader: () => ({ config: { maxTokens: 0 } }),
  }
  for (let i = 0; i < blockCount; i += 1) {
    const head = `〔L1｜T${i * 2 + 1}–T${i * 2 + 2}｜ev ${10 + i}–${20 + i}〕第 ${i + 1} 块`
    const msg = {
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: head + '\n' + '摘'.repeat(chars) }],
    }
    session.append('user/message', msg, { surfaceOp: 'append' })
  }
  return session
}

// 模拟宿主 overflow 恢复的压缩事务：把表层区间换成一条宿主 compact-checkpoint。
function hostReplace(session, startSeq, endSeq, turn) {
  const live = session.surface.nodes
  const at = live.indexOf(startSeq)
  const to = live.indexOf(endSeq)
  if (at < 0 || to < at) throw new Error('hostReplace: range not on surface')
  const shadowed = live.slice(at, to + 1)
  const compactionId = 'host-cmp-' + session.seq
  const start = session.append('compaction/start', { compactionId, turn })
  const summary = session.append('compaction/summary', {
    compactionId,
    summary: [{ type: 'text', text: '宿主溢出恢复摘要 '.repeat(200) }],
    shadowedRange: { start: startSeq, end: endSeq },
    shadowedSeqs: shadowed,
    shadowedTokenCount: shadowed.length * 100,
    provider: 'p',
    model: 'm',
  })
  session.append('user/message', {
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId },
    content: [{ type: 'text', text: '宿主溢出恢复留下的检查点' }],
  }, {
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: [start.seq, summary.seq, ...shadowed],
  })
  session.append('compaction/end', { compactionId, turn })
}

// 没有 followup 的形状（拿不到活 agent 时）：提醒退化成尾部追加。
const plainAgent = { id: 'a1' }

// 宿主在下一轮第 1 步认领 next-turn 提醒。autoTurn 只在真正认领时写，
// 所以凡是要验叫醒轮场景的测试，都必须把 followup 排出去的那条消息放进 claims。
const claimWake = (turn, agent, extra = {}) => STEP(turn, 1, { agent, messages: [agent.followups.at(-1)], ...extra })

await check('到线：pre-step 当步直接写内联提醒，不叫醒', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  const inline = onlyKind(session, NOTICE_KIND)
  assert.equal(inline.length, 1, '到线要当步写提醒')
  assert.equal(step.agent.followups.length, 0, '到线不再 followup')
  assert.equal(onlyKind(session, MARKER_KIND).length, 1, '先写轮次标记')
})

await check('冷 cache 首步只热 cache：不写标记/到线提醒，下一步才正常写', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session, { warm: false })
  apply(ctx, LINE_CONFIG)
  const first = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(first, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '冷 cache 本步工具未装配，不能写可执行提醒')
  assert.equal(onlyKind(session, MARKER_KIND).length, 0, '冷 cache 本步不写标记')
  assert.equal(first.agent.followups.length, 0, '冷 cache 不叫醒')

  const second = STEP(3, 2)
  await ctx.handlers.get('agent/pre-step')(second, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '下一步 warm 后补发到线提醒')
})

await check('到线即使没有可压位置：也发同一条轮内提醒，每次越线只发一次', async () => {
  const session = usageSession(900)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  // 第 3 轮第 1 步：没有可压层也发到线提醒（用户 2026-11-14 裁定，不再有“压不动紧急提示”）。
  const s3 = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(s3, () => {})
  const inline = onlyKind(session, NOTICE_KIND)
  assert.equal(inline.length, 1, '到线要写轮内提醒')
  assert.equal(s3.agent.followups.length, 0, '到线不叫醒模型开新轮')
  const text = String(inline[0].data.content[0].text)
  assert.match(text, /现在可以压/, '到线提醒要说明可以压')
  assert.doesNotMatch(text, /紧急提示/, '不再有紧急提示分支')
  assert.doesNotMatch(text, /不要继续扩大这一轮/, '不再要求停止扩大')
  // 同一轮第 2 步：还停在线上面，不重复写。
  await ctx.handlers.get('agent/pre-step')(STEP(3, 2, { agent: s3.agent }), () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '同一次越线只提示一次')
  // 轮末也不该产生 pending / 叫醒（inline 走的是表层，不是 followup）。
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: s3.signal }, () => {})
  assert.equal(s3.agent.followups.length, 0, 'inline 不产生 pending，轮末不该叫醒')
  // 掉回线下再越线：这是新的一次越线，要再提示一次。
  session.used = 400
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 1, { agent: s3.agent }), () => {})
  session.used = 900
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(6, 1, { agent: s3.agent }), () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 2, '掉回线下再越线要重新提示')
})

await check('step 1：先写轮次标记再写到线提醒，提醒不会被算进上一轮', async () => {
  const session = usageSession(900)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1), () => {})
  const marks = onlyKind(session, MARKER_KIND)
  const notices = onlyKind(session, NOTICE_KIND)
  assert.equal(marks.length, 1, 'step 1 要补本轮标记')
  assert.match(String(marks[0].data.content[0].text), /本轮 T1/)
  assert.equal(notices.length, 1, '到线要写轮内提醒')
  assert.equal(session.appends[0].data.source.kind, MARKER_KIND, '标记必须先写：否则锚点把提示算进上一轮')
  assert.equal(session.appends[1].data.source.kind, NOTICE_KIND, '到线提醒写在标记之后')
})

await check('notice.enabled=false：常规提醒与到线轮内提醒都停用', async () => {
  const session = usageSession(900)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, enabled: false } })
  const step = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '关掉提醒开关就不能写提醒')
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 0, '关掉开关也不该留 pending 到轮末叫醒')
})

await check('到线不再 followup：当步写内联提醒，提醒带完整地图', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 0, '到线不再叫醒模型开新轮')
  const inline = onlyKind(session, NOTICE_KIND)
  assert.equal(inline.length, 1, '到线提醒写在表层')
  const noticeText = String(inline[0].data.content[0].text)
  assert.match(noticeText, /上下文已用 90%/)
  assert.match(noticeText, /压缩须知/, '提醒里必须带完整地图（须知段）')
  assert.doesNotMatch(noticeText, /能压（to 照抄，别自己数）/, '提醒不能用紧凑版顶替完整地图')
  assert.equal(noticeText.split('\n')[0], REMINDER_HEADER, '提醒首行只保留一条「自动提醒 · 插件注入」身份标记')
  assert.doesNotMatch(noticeText, /不是用户说的话/, '不再刻意强调不是用户；身份标记已经足够')
  assert.ok(!noticeText.includes(FOLD_NOTE_MARK), '提醒正文里不再另起哨兵')
  assert.equal(inline[0].data.source.kind, 'cordis-host-runner', '提醒的 source.kind 必须是宿主登记过的')
  assert.match(noticeText, /请在一次压缩中完成，不要分多次压缩/, '提醒要明确说"一次压缩完成"')
  assert.match(noticeText, /把要压的层一起给全（深浅同批，区间自己权衡/, '级联句要区分"层给全"与"区间大小"')
  assert.match(noticeText, /不要因为这次提醒结束本轮/, '到线提醒不能要求结束本轮')
  assert.match(noticeText, /继续当前任务/, '到线提醒要求压完继续当前任务')
  assert.doesNotMatch(noticeText, /压缩专用轮/, '到线轮不是压缩专用轮，不能打收手标记')
  assert.doesNotMatch(noticeText, /轮末叫醒的压缩专用轮/, '到线轮的地图不能印叫醒须知')
})

await check('拿不到活 agent（没有 followup）：退化成尾部追加', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const step = STEP(3, 1, { agent: plainAgent })
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  const noticed = onlyKind(session, NOTICE_KIND)
  assert.equal(noticed.length, 1)
  assert.equal(noticed[0].opts.surfaceOp, 'append')
})

await check('followup 不可用：尾部追加按 plain 渲染，不写压缩专用轮标记', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const s1 = STEP(5, 1, { agent: plainAgent })
  await ctx.handlers.get('agent/pre-step')(s1, () => {})
  session.used = 300
  session.seq += 1
  const s2 = STEP(5, 2, { agent: plainAgent })
  await ctx.handlers.get('agent/pre-step')(s2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: s2.signal }, () => {})
  const noticed = onlyKind(session, NOTICE_KIND)
  assert.equal(noticed.length, 1, '退化路径只追加一条')
  assert.equal(noticed[0].opts.surfaceOp, 'append')
  const text = String(noticed[0].data.content[0].text)
  assert.doesNotMatch(text, /压缩专用轮/, '追加不是新开一轮，不能写压缩专用轮标记')
  assert.doesNotMatch(text, /压完就结束本轮/, '追加不能要求结束本轮')
  assert.match(text, /按原计划继续/, '追加按 plain 继续')
  assert.match(text, /压完继续当前任务/, '地图也是 plain 须知')
})

await check('followup 抛错：也走尾部追加，且按 plain 渲染', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  let tried = 0
  const badAgent = {
    id: 'a1',
    inbox: { nextTurn: [] },
    followup() {
      tried += 1
      throw new Error('followup unavailable')
    },
  }
  const s1 = STEP(5, 1, { agent: badAgent })
  await ctx.handlers.get('agent/pre-step')(s1, () => {})
  session.used = 300
  session.seq += 1
  const s2 = STEP(5, 2, { agent: badAgent })
  await ctx.handlers.get('agent/pre-step')(s2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: s2.signal }, () => {})
  assert.equal(tried, 1, '先试过 followup')
  const noticed = onlyKind(session, NOTICE_KIND)
  assert.equal(noticed.length, 1, 'followup 抛错后仍要追加一条')
  assert.equal(noticed[0].opts.surfaceOp, 'append')
  const text = String(noticed[0].data.content[0].text)
  assert.doesNotMatch(text, /压缩专用轮/, 'followup 抛错后不能保留 wake 标记')
  assert.doesNotMatch(text, /压完就结束本轮/, 'followup 抛错后不能要求结束本轮')
  assert.match(text, /按原计划继续/, 'followup 抛错后按 plain 继续')
  assert.match(text, /压完继续当前任务/, '地图按 plain')
})

// ── 轮次标记：模型靠它把「压掉 T1–T15」和表层里那一段对上号 ──────────────
await check('轮次标记：收尾写「下一轮 T{N+1}」，而且不会重复写', async () => {
  const session = usageSession(100) // 远低于线，不该有提醒，只剩标记
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal, agent: step.agent }, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal, agent: step.agent }, () => {})
  const marks = onlyKind(session, MARKER_KIND)
  // 第一条是轮首兜底写的「本轮 T3」，第二条是收尾写的「下一轮 T4」；重复收尾不再加。
  assert.equal(marks.length, 2, '轮首兜底 + 收尾各一条，重复收尾不再加')
  const text = String(marks[1].data.content[0].text)
  assert.match(text, /〔轮次标记〕/)
  assert.match(text, /下一轮 T4/)
  assert.equal(marks[1].opts.surfaceOp, 'append')
})

await check('轮次标记：轮首兜底补「本轮 T{N}」，同一轮只补一次，下一步不重复', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  // 上一轮异常收场 → 没有「下一轮」那条，轮首必须自己补
  const step1 = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(step1, () => {})
  const first = onlyKind(session, MARKER_KIND)
  assert.equal(first.length, 1)
  assert.match(String(first[0].data.content[0].text), /本轮 T3/)
  assert.match(String(first[0].data.content[0].text), /这一轮的内容就在这条标记之后/)
  // 同轮第 2 步：已经有了，不再写
  await ctx.handlers.get('agent/pre-step')(STEP(3, 2), () => {})
  assert.equal(onlyKind(session, MARKER_KIND).length, 1, '同一步里不该重复补标记')
})

await check('轮次标记：上一轮收尾已经写好「下一轮」，下一轮轮首不再补', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal, agent: step.agent }, () => {})
  const before = onlyKind(session, MARKER_KIND).length
  await ctx.handlers.get('agent/pre-step')(STEP(4, 1), () => {})
  assert.equal(onlyKind(session, MARKER_KIND).length, before, '已有「下一轮 T4」就不该再补一条「本轮 T4」')
})

await check('空表层（首轮、宿主还没写系统头）→ 任何节点都不许写，避免抢占表层头位', async () => {
  // 0.1.15 真机事故：首轮 pre-step 跑在宿主 append system/message 之前，
  // 此时写「本轮 T1」会成为表层第一个节点；运行期没事，关闭重开后宿主重放校验
  // 要求首节点是 system/message，整份日志被判 corrupt（SessionFormatError）。
  const session = fakeSession([], [])
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 1000 })
  session.used = 100
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const step = STEP(1, 1)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  // 收尾也一样：这一轮连请求都没发出去时表层仍是空的
  await ctx.handlers.get('agent/turn-stopping')({ turn: 1, signal: step.signal, agent: step.agent }, () => {})
  assert.equal(onlyKind(session, MARKER_KIND).length, 0, '空表层上一条标记都不许写')
  assert.equal(session.appends.length, 0, '空表层上任何 append 都不许发生')
})

await check('到线内联不产生 pending：下一轮同一次越线不重复发', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const s3 = STEP(3)
  await ctx.handlers.get('agent/pre-step')(s3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: s3.signal }, () => {})
  assert.equal(s3.agent.followups.length, 0, '到线不 followup')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '当步写一条')
  const s4 = STEP(4, 1, { agent: s3.agent })
  await ctx.handlers.get('agent/pre-step')(s4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: s4.signal }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '同一次越线不重复发')
})

await check('到线只在越线时报一次：掉回线下再越线才会再报（不在线上反复催）', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, { ...LINE_CONFIG, notice: { ...DEFAULTS.notice, growthTokens: 0 } })
  const s3 = STEP(3)
  await ctx.handlers.get('agent/pre-step')(s3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: s3.signal }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '越线时报一条内联')
  assert.equal(s3.agent.followups.length, 0, '到线不 followup')
  // 一直停在线上面：用户开口了、又过了一轮，也不该再报（设计约束）
  const s4 = STEP(4, 1, { agent: s3.agent, messages: [{ role: 'user', content: [], source: { kind: 'user' } }] })
  await ctx.handlers.get('agent/pre-step')(s4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: s4.signal }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '在线上面不该每轮重复报')
  // 掉回线下（压缩后），再越线一次 → 重新亮灯
  session.used = 400
  session.seq += 1
  const s5 = STEP(5, 1, { agent: s3.agent })
  await ctx.handlers.get('agent/pre-step')(s5, () => {})
  session.used = 3600
  session.seq += 1
  const s6 = STEP(6, 1, { agent: s3.agent })
  await ctx.handlers.get('agent/pre-step')(s6, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 6, signal: s6.signal }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 2, '掉回线下再越线，要重新报一次')
})

await check('普通用户轮越线：用户第 1 步的提问不算插话，地图仍按 root-line', async () => {
  const session = lineSession(400)
  const ctx = usageCtx(session)
  apply(ctx, { ...LINE_CONFIG, notice: { ...DEFAULTS.notice, growthTokens: 0 } })
  // 先跑完一轮，让增长状态存在（noteUserSpoke 只在状态已存在时看消息）。
  const s2 = STEP(2, 1)
  await ctx.handlers.get('agent/pre-step')(s2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: s2.signal }, () => {})
  // 真实路径：第 1 步就带着用户自己的提问（不是叫醒轮，也不是插话），且此时越线。
  session.used = 3600
  session.seq += 1
  const step = STEP(3, 1, {
    messages: [{ role: 'user', content: [{ type: 'text', text: '帮我看看这个' }], source: { kind: 'user' } }],
  })
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  const text = String(onlyKind(session, NOTICE_KIND)[0].data.content[0].text)
  assert.match(text, /这一轮是轮内到线提醒/, '普通用户轮的到线须知必须还是 root-line')
  assert.doesNotMatch(text, /这一轮是轮末叫醒的压缩专用轮/, '不能因为用户提问就当成叫醒轮')
})

await check('子代理：轮内到线也在当步内联，不 followup', async () => {
  const session = lineSession(200)
  session.id = 'sub-1'
  session.header = { version: 4, id: 'sub-1', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-1' }) }
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  agent.id = 'sub-1'
  agent.session = session
  const s1 = STEP(1, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(s1, () => {})
  session.used = 3600
  session.seq += 1
  const s2 = STEP(1, 2, { agent })
  await ctx.handlers.get('agent/pre-step')(s2, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '子代理轮内到线也要写提醒')
  assert.equal(agent.followups.length, 0, '子代理到线不 followup')
  assert.match(String(onlyKind(session, NOTICE_KIND)[0].data.content[0].text), /父会话/, '子代理文案要说明父会话')
})

await check('子代理：增长/区超限只在 step1 内联，step>1 不追加', async () => {
  const session = layeredSession(['L1', 'L1'], 260, 100)
  session.id = 'sub-2'
  session.header = { version: 4, id: 'sub-2', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-2' }) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99, budget: { ...DEFAULTS.budget, l1: 0.5 }, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  agent.id = 'sub-2'
  agent.session = session
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
  session.used = 200
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, 'step1 有可压层时应该内联')
  assert.doesNotMatch(String(onlyKind(session, NOTICE_KIND)[0].data.content[0].text), /任务在这条提醒之后|这是本轮开头/, '不再声明任务与提醒的先后关系')
  await ctx.handlers.get('agent/pre-step')(STEP(1, 2, { agent }), () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, 'step>1 不追加增长提醒')
  assert.equal(agent.followups.length, 0, '子代理不 followup')
})

await check('同轮先登记增长、后越线内联：旧 pending 要撤掉，轮末不再 followup', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const signal = new AbortController().signal
  await ctx.handlers.get('agent/pre-step')(STEP(5, 1, { agent, signal }), () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent, signal }), () => {})
  session.used = 3600
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 3, { agent, signal }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '到线内联一条')
  assert.equal(agent.followups.length, 0, '同轮旧的增长 pending 不能再到轮末 followup')
})

await check('根会话被增长叫醒的轮里跨到线：到线仍要内联提醒', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  assert.equal(agent.followups.length, 1, '增长提醒先 followup')
  const noticesBefore = onlyKind(session, NOTICE_KIND).length
  // 下一轮是叫醒轮；占用跨到线，不能被 autoTurn 早退吞掉。
  session.used = 3600
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(claimWake(6, agent), () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, noticesBefore + 1, '叫醒轮内跨到线仍要内联提醒')
  assert.equal(agent.followups.length, 1, '到线不额外 followup')
  // 混合轮：这一轮是叫醒轮，补发的到线提醒也必须按“压缩专用轮”给，不能出现“继续当前任务”。
  const mixed = String(onlyKind(session, NOTICE_KIND).at(-1).data.content[0].text)
  assert.match(mixed, /〔这一轮是压缩专用轮：压完就结束本轮〕/, '叫醒轮里补发的提醒也要打标记')
  assert.match(mixed, /轮末叫醒的压缩专用轮：本轮只压一次，压完就收手/, '混合轮的地图要印叫醒须知')
  assert.doesNotMatch(mixed, /压完继续当前任务/, '混合轮不能出现“继续当前任务”')
  assert.doesNotMatch(mixed, /不要因为这次提醒结束本轮/, '混合轮不能出现“不要结束本轮”')
  assert.doesNotMatch(mixed, /这一轮是轮内到线提醒/, '混合轮不能印到线须知')
})

await check('投递前替换旧哨兵提醒：升级后旧提醒仍被认成自己的，不排队两条', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const stale = { id: 'stale-sentinel', role: 'user', createdAt: Date.now(), content: [{ type: 'text', text: FOLD_NOTE_MARK + '旧提醒' }], source: { kind: NOTICE_KIND } }
  agent.inbox.nextTurn.push(stale)
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  assert.equal(agent.replaced.length, 1, '必须原地替换旧提醒，而不是再塞一条')
  assert.equal(agent.followups.length, 0, '替换后不再 followup')
  assert.equal(agent.inbox.nextTurn.length, 1, '队列里仍只有一条提醒')
  assert.match(String(agent.inbox.nextTurn[0].content[0].text), /Ebbing Context 自动提醒 · 插件注入/, '旧提醒被替换成本轮新提醒')
})

await check('轮末叫醒提醒：首行压缩专用轮标记、正文与地图都收手', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  assert.equal(agent.followups.length, 1, '增长要叫醒')
  const wakeText = String(agent.followups[0].content[0].text)
  assert.match(wakeText, /〔这一轮是压缩专用轮：压完就结束本轮〕/, '叫醒提醒首行要有压缩专用轮标记')
  assert.match(wakeText, /轮末叫醒的压缩专用轮：本轮只压一次，压完就收手/, '地图只印叫醒须知')
  assert.match(wakeText, /压完就结束本轮，只回一两句/, '收尾段要明确结束本轮')
  assert.match(wakeText, /如果这一轮用户又发来新消息，以用户的新消息为准/, '用户插话优先于收手')
  assert.doesNotMatch(wakeText, /压完继续当前任务/, '叫醒轮不能出现“继续当前任务”')
  assert.doesNotMatch(wakeText, /按原计划继续/, '叫醒轮不能让人按原计划继续')
  assert.doesNotMatch(wakeText, /这一轮是轮内到线提醒/, '叫醒轮不能印到线须知')
})

await check('root-wake 成功压缩：首行先结束、尾行再收手，且不带完整地图/可压位置', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  assert.equal(agent.followups.length, 1, '先被叫醒')
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(claimWake(6, agent), () => {})
  const mapTool = registered.find((t) => t.name === 'context_map')
  await mapTool.execute({}, { agent, callId: 'wake-receipt-map' })
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({ l1: { title: 'A', summary: '并块', to: '2' } }, { agent, callId: 'wake-receipt-call' })
  const text = String(res.text)
  const lines = text.split('\n')
  assert.equal(lines[0], RECEIPT_WAKE_TOP_LINE, '首行必须是结束句')
  assert.match(text, /l1 成功：A/)
  assert.match(text, /上下文 /, '要给一行占用概况')
  assert.equal(lines[lines.length - 1], RECEIPT_STOP_LINE, '尾行必须是收手句')
  assert.doesNotMatch(text, /可压位置|压缩须知|块（序号/, 'root-wake 成功回执不能带完整地图')
})

await check('叫醒轮里 /context-status 与 context_map 都按 wake 给须知（接线级）', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  const registered = []
  ctx.tools = { resolve() {}, register: (tool) => (registered.push(tool), () => {}), get: () => ({}) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  assert.equal(agent.followups.length, 1, '先被叫醒')
  // 叫醒轮第 1 步：currentSteps = {turn:6}，autoTurn=6，两个只读入口都必须拿到 root-wake。
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(claimWake(6, agent), () => {})
  const cmd = ctx.commands[0]
  const cmdText = cmd.handler({ agent }).text
  assert.match(cmdText, /轮末叫醒的压缩专用轮：本轮只压一次，压完就收手/, '/context-status 要按 wake')
  assert.doesNotMatch(cmdText, /这一轮是轮内到线提醒/, '/context-status 不能印到线须知')
  const mapTool = registered.find((t) => t.name === 'context_map')
  const mapOut = await mapTool.execute({}, { agent })
  assert.match(mapOut.text, /轮末叫醒的压缩专用轮：本轮只压一次，压完就收手/, 'context_map 要按 wake')
  assert.doesNotMatch(mapOut.text, /这一轮是轮内到线提醒/, 'context_map 不能印到线须知')
})

await check('叫醒轮里用户插话：执行位退回 plain（提醒里的优先级句兜底）', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(claimWake(6, agent), () => {})
  // 宿主认领 next-turn 后队列就空了；mock 不会自己清，手工模拟一下。
  agent.inbox.nextTurn.length = 0
  // 用户在叫醒轮第 2 步插话：宿主把插话排到下一步认领，noteUserSpoke 必须记下 spokeTurn。
  // 同时把用量抬高，让这一轮真的攒下一条增长提醒——轮末也只允许退化追加，不能再叫醒一次。
  session.used = 400
  session.seq += 1
  const s2 = STEP(6, 2, {
    agent,
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '先回答我这个新问题' }] }],
  })
  await ctx.handlers.get('agent/pre-step')(s2, () => {})
  const cmdText = ctx.commands[0].handler({ agent }).text
  assert.match(cmdText, /压完继续当前任务/, '用户开口后按 plain 继续')
  assert.doesNotMatch(cmdText, /轮末叫醒的压缩专用轮/, '用户开口后不能再印收手须知')
  await ctx.handlers.get('agent/turn-stopping')({ turn: 6, signal: s2.signal, agent }, () => {})
  assert.equal(agent.followups.length, 1, '被叫醒的轮只叫醒一次：用户插话不能让轮末再叫醒一次')
  // 下一轮（turn7）轮号不同：叫醒闸门自然打开，再长到门槛就该重新叫醒。
  session.used = 500
  session.seq += 1
  const s7 = STEP(7, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(s7, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 7, signal: s7.signal, agent }, () => {})
  assert.equal(agent.followups.length, 2, '叫醒轮之后的下一轮仍能再叫醒')
})

await check('叫醒轮里宿主注入/子代理返回/工具返回不算用户插话，只有用户 kind 才算', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(claimWake(6, agent), () => {})
  agent.inbox.nextTurn.length = 0
  // 反向白名单：user / user-question-reply / schedule / im 算用户开口（im 见下一个用例）；
  // latest-reminder 是 0.3.0 chat preset 的 user-role 来源，但不是人的指令，不能降 plain；
  // 宿主注入、子代理返回、工具/助手来源、以及未来未知 kind 也都不降 plain。
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(6, 2, {
    agent,
    messages: [
      { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '宿主注入的上下文' }] },
      { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '宿主压缩检查点' }] },
      { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '技能目录更新' }] },
      { source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: '子代理完成' }] },
      { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child-1' }, content: [{ type: 'text', text: '子代理发来的任务消息' }] },
      { source: { kind: 'subagent-settled', form: 'notice', summary: '后台子代理完成', stopReason: 'completed', senderSessionId: 'child-2' }, content: [{ type: 'text', text: '子代理完成（alpha.1 形状）' }] },
      { source: { kind: 'time-context' }, content: [{ type: 'text', text: '时间采样' }] },
      { source: { kind: 'latest-reminder' }, content: [{ type: 'text', text: '<system-reminder>2026-12-13,周六,Web,zh</system-reminder>' }] },
      { source: { kind: 'tool' }, content: [{ type: 'text', text: '工具结果' }] },
      { source: { kind: 'model' }, content: [{ type: 'text', text: '模型切换' }] },
      { source: { kind: 'future-host-injection' }, content: [{ type: 'text', text: '未来宿主的未知注入' }] },
    ],
  }), () => {})
  assert.match(ctx.commands[0].handler({ agent }).text, /轮末叫醒的压缩专用轮/, '宿主注入/子代理返回/未知 kind 都不降 plain')
  // 真用户消息（user-question-reply 是用户回答，算开口）：降 plain。
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(6, 3, {
    agent,
    messages: [{ source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: '先回答我' }] }],
  }), () => {})
  assert.match(ctx.commands[0].handler({ agent }).text, /压完继续当前任务/, '真用户消息降 plain')
})

await check('叫醒轮里官方 IM 真人来源 im 也算用户插话（source.kind=im）', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(claimWake(6, agent), () => {})
  agent.inbox.nextTurn.length = 0
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(6, 2, {
    agent,
    messages: [{ source: { kind: 'im', form: 'relay' }, content: [{ type: 'text', text: '从 IM 发来的真人消息' }] }],
  }), () => {})
  const text = ctx.commands[0].handler({ agent }).text
  assert.match(text, /压完继续当前任务/, '官方 IM 来源的真人消息应降 plain')
  assert.doesNotMatch(text, /轮末叫醒的压缩专用轮/, '不能让模型继续按压缩专用轮收手')
})

await check('叫醒提醒被取消/排队未认领：普通轮不按叫醒轮，认领后才按 wake', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  assert.equal(agent.followups.length, 1, '先叫醒一次')
  // 取消：宿主清空 inbox，下一轮没有我们的提醒可认领。
  agent.inbox.nextTurn.length = 0
  session.seq += 1
  const s6 = STEP(6, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(s6, () => {})
  let cmdText = ctx.commands[0].handler({ agent }).text
  assert.match(cmdText, /压完继续当前任务/, '提醒被取消：本轮按普通轮继续')
  assert.doesNotMatch(cmdText, /轮末叫醒的压缩专用轮/, '没认领到提醒就不能按叫醒轮渲染')
  // 排队：提醒还在 next-turn，但本轮没轮到它（宿主每轮只认领一条）。
  agent.inbox.nextTurn.push(agent.followups[0])
  session.seq += 1
  const s7 = STEP(7, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(s7, () => {})
  cmdText = ctx.commands[0].handler({ agent }).text
  assert.match(cmdText, /压完继续当前任务/, '提醒还在排队：本轮仍按普通轮')
  assert.doesNotMatch(cmdText, /轮末叫醒的压缩专用轮/, '排队未认领也不能按叫醒轮渲染')
  // 下一轮真正认领到提醒：这时才按叫醒轮。
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(claimWake(8, agent), () => {})
  cmdText = ctx.commands[0].handler({ agent }).text
  assert.match(cmdText, /轮末叫醒的压缩专用轮/, '认领到提醒后才是叫醒轮')
})

await check('叫醒轮收尾后 /context-status 按 plain（不拿上一轮状态冒充本轮）', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  const t1 = STEP(5, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t1.signal }, () => {})
  session.seq += 1
  const s6 = claimWake(6, agent)
  await ctx.handlers.get('agent/pre-step')(s6, () => {})
  // 收尾载荷带 agent 时清 currentSteps；此后命令不再把上一轮当"当前轮"。
  await ctx.handlers.get('agent/turn-stopping')({ turn: 6, signal: s6.signal, agent }, () => {})
  const cmdText = ctx.commands[0].handler({ agent }).text
  assert.match(cmdText, /压完继续当前任务/, '收尾后按 plain 继续')
  assert.doesNotMatch(cmdText, /轮末叫醒的压缩专用轮/, '收尾后不能再印收手须知')
})

await check('场景判定：叫醒优先于到线、plain 兜底、子代理只分轮首/到线', async () => {
  assert.equal(sceneOfFlags({ turn: 6, autoTurn: 6, lineInlineTurn: 6 }), 'root-wake', '叫醒与到线同轮按叫醒')
  assert.equal(sceneOfFlags({ turn: 6, autoTurn: 6, spokeTurn: 6 }), 'plain', '用户本轮插过话：执行场景按 plain')
  assert.equal(sceneOfFlags({ turn: 6, autoTurn: 6, spokeTurn: 5 }), 'root-wake', '别的轮插话不影响本轮叫醒')
  assert.equal(sceneOfFlags({ turn: 6, autoTurn: 6, lineInlineTurn: 6, spokeTurn: 6 }), 'plain', '插话优先于叫醒+到线混合')
  assert.equal(sceneOfFlags({ turn: 3, lineInlineTurn: 3 }), 'root-line', '普通到线轮不受影响')
  assert.equal(sceneOfFlags({ turn: 7, autoTurn: 6, lineInlineTurn: 7 }), 'root-line')
  assert.equal(sceneOfFlags({ turn: 8, autoTurn: 6, lineInlineTurn: 7 }), 'plain')
  assert.equal(sceneOfFlags({ turn: null, autoTurn: null, lineInlineTurn: null }), 'plain', '没有轮号时不能把 null===null 判成到线')
  assert.equal(sceneOfFlags({ subagent: true, turn: 3, lineInlineTurn: 3 }), 'sub-line')
  assert.equal(sceneOfFlags({ subagent: true, turn: 4, lineInlineTurn: 3 }), 'sub-start')
  assert.equal(sceneContinues('root-wake'), false, '叫醒轮收手')
  for (const scene of ['root-line', 'sub-line', 'sub-start', 'plain']) {
    assert.equal(sceneContinues(scene), true, `${scene} 要继续任务`)
  }
})

await check('子代理：理由到 step2 才首次成立，也不能在 step2 内联', async () => {
  const session = blockSession(5, 150)
  session.requestContext = () => ({ contextWindow: 4000 })
  session.used = 200
  session.id = 'sub-3'
  session.header = { version: 4, id: 'sub-3', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-3' }) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99, keepTurns: 1, budget: { ...DEFAULTS.budget, l1: 0.5 }, notice: { ...DEFAULTS.notice, growthTokens: 50 } })
  const agent = wakeAgent()
  agent.id = 'sub-3'
  agent.session = session
  await ctx.handlers.get('agent/pre-step')(STEP(5, 1, { agent }), () => {})
  session.used = 300
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 2, { agent }), () => {})
  session.used = 400
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(STEP(5, 3, { agent }), () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, 'step>1 理由首次成立也不许内联')
  assert.equal(agent.followups.length, 0, '子代理不 followup')
})

await check('子代理工具闸门：step>1 且未到线时拒绝 compress', async () => {
  const session = usageSession(100)
  session.id = 'sub-gate'
  session.header = { version: 4, id: 'sub-gate', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-gate' }) }
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99 })
  const agent = wakeAgent()
  agent.id = 'sub-gate'
  agent.session = session
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
  await ctx.handlers.get('agent/pre-step')(STEP(1, 2, { agent }), () => {})
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({}, { agent, callId: 'gate-call' })
  assert.match(String(res.text), /只允许在每轮第 1 步/)
  assert.doesNotMatch(String(res.text), /压缩须知/, '策略拒绝不带地图')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, 'tool 拒绝不该写提醒')
})

await check('子代理工具闸门：到线 step>1 允许一次 override', async () => {
  const session = lineSession(3600)
  session.id = 'sub-gate-line'
  session.header = { version: 4, id: 'sub-gate-line', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-gate-line' }) }
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75 })
  const agent = wakeAgent()
  agent.id = 'sub-gate-line'
  agent.session = session
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
  await ctx.handlers.get('agent/pre-step')(STEP(1, 2, { agent }), () => {})
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({}, { agent, callId: 'gate-line-call' })
  assert.doesNotMatch(String(res.text), /只允许在每轮第 1 步/, '到线应放行一次')
  const res2 = await tool.execute({}, { agent, callId: 'gate-line-call-2' })
  assert.match(String(res2.text), /已经用过豁免/, '同一 turn 第二次到线压缩必须拒绝')
})

await check('到线内联触发成功压缩：回执要求继续任务（不是收手）', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  const step = STEP(3, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  const mapTool = registered.find((t) => t.name === 'context_map')
  await mapTool.execute({}, { agent, callId: 'receipt-map-call' })
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({
    l1: { title: 'A', summary: '并块', to: '2' },
  }, { agent, callId: 'receipt-continue-call' })
  assert.match(String(res.text), /压缩完成；继续当前任务/, '到线内联的成功回执必须要求继续任务')
  assert.match(String(res.text), /本轮不要再压第二次/)
  assert.match(String(res.text), /上下文 /, '到线成功回执只给一行占用')
  assert.doesNotMatch(String(res.text), /可压位置|压缩须知|块（序号/, '到线成功回执不能带完整地图')
})

await check('子代理成功压缩：回执必须继续任务，不能收手', async () => {
  const session = lineSession(3600)
  session.id = 'sub-receipt'
  session.header = { version: 4, id: 'sub-receipt', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-receipt' }) }
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  agent.id = 'sub-receipt'
  agent.session = session
  await ctx.handlers.get('agent/pre-step')(STEP(3, 1, { agent }), () => {})
  const mapTool = registered.find((t) => t.name === 'context_map')
  await mapTool.execute({}, { agent, callId: 'sub-receipt-map-call' })
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({
    l1: { title: 'A', summary: '并块', to: '2' },
  }, { agent, callId: 'sub-receipt-call' })
  assert.match(String(res.text), /压缩完成；继续当前任务/, '子代理成功回执必须要求继续任务')
  assert.match(String(res.text), /最后给结论/)
  assert.match(String(res.text), /本轮不要再压第二次/, '子代理每轮也只压一次；这句不能从共享回执里丢')
  assert.match(String(res.text), /上下文 /, '子代理成功回执只给一行占用')
  assert.doesNotMatch(String(res.text), /可压位置|压缩须知|块（序号/, '子代理成功回执不能带完整地图')
})

await check('闸门只拦子代理：根会话 step>1 压缩放行', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99 })
  const agent = wakeAgent()
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
  await ctx.handlers.get('agent/pre-step')(STEP(1, 2, { agent }), () => {})
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({}, { agent, callId: 'root-step2-call' })
  assert.doesNotMatch(String(res.text), /只允许在每轮第 1 步/, 'root 不受子代理闸门')
})

await check('notice.enabled=false：子代理闸门也放行', async () => {
  const session = usageSession(100)
  session.id = 'sub-notice-off'
  session.header = { version: 4, id: 'sub-notice-off', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-notice-off' }) }
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, enabled: false } })
  const agent = wakeAgent()
  agent.id = 'sub-notice-off'
  agent.session = session
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
  await ctx.handlers.get('agent/pre-step')(STEP(1, 2, { agent }), () => {})
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({}, { agent, callId: 'notice-off-call' })
  assert.doesNotMatch(String(res.text), /只允许在每轮第 1 步/, '关闭提醒时不拦压缩')
})

await check('子代理工具闸门：notifySubagents=false 时放行', async () => {
  const session = usageSession(100)
  session.id = 'sub-quiet'
  session.header = { version: 4, id: 'sub-quiet', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-quiet' }) }
  const registered = []
  ctx.tools = { resolve() {}, register: (t) => (registered.push(t), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, notifySubagents: false } })
  const agent = wakeAgent()
  agent.id = 'sub-quiet'
  agent.session = session
  await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
  await ctx.handlers.get('agent/pre-step')(STEP(1, 2, { agent }), () => {})
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({}, { agent, callId: 'gate-quiet-call' })
  assert.doesNotMatch(String(res.text), /只允许在每轮第 1 步/, 'quiet 子代理放行')
})

await check('到线内联不碰 inbox：已有旧提醒也照常写表层', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  const stale = { id: 'stale-1', role: 'user', createdAt: Date.now(), content: [{ type: 'text', text: FOLD_NOTE_MARK + '旧提醒' }], source: { kind: 'cordis-host-runner' } }
  agent.inbox.nextTurn.push(stale)
  const s3 = STEP(3, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(s3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: s3.signal }, () => {})
  assert.equal(agent.followups.length, 0, '到线不 followup')
  assert.equal(agent.replaced.length, 0, '到线不走 inbox replace')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '到线写表层')
})

await check('同一条到线提醒只发一次：第二次 turn-stopping 不再发', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal, agent: step.agent }, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal, agent: step.agent }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1)
})

await check('后面一步算出掉回线下：已经写出的内联提醒不撤回，也不补叫醒', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const signal = new AbortController().signal
  const agent = wakeAgent()
  await ctx.handlers.get('agent/pre-step')({ agent, turn: 3, step: 1, signal }, () => {})
  // 模型在这一轮里压掉了一层，占用掉回线下；seq 变化让读数缓存失效
  session.used = 200
  session.seq = 2
  await ctx.handlers.get('agent/pre-step')({ agent, turn: 3, step: 2, signal }, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal }, () => {})
  assert.equal(agent.followups.length, 0)
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '内联提醒已经写出，不撤回')
})

await check('上一轮以异常收场（turn-stopping 没来）：内联提醒已落地，不补发第二条', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  await ctx.handlers.get('agent/pre-step')({ agent, turn: 3, step: 1, signal: new AbortController().signal }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1)
  // 没有 turn-stopping，直接进下一轮第一步
  await ctx.handlers.get('agent/pre-step')({ agent, turn: 4, step: 1, signal: new AbortController().signal }, () => {})
  assert.equal(agent.followups.length, 0, '不因异常补发')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '同一越线不重复')
})

// A1：到线内联提醒写下的旧地图，在宿主 overflow 压缩替换表层后必须被校正，
// 不能让下一轮继续照旧轮号/旧块号压缩。
await check('A1：到线内联提醒后宿主压缩，下一 pre-step 在旧提醒仍留表层时补过期校正（只补一次）', async () => {
  const session = evolvingSession(3, 150)
  const initialNodes = session.surface.nodes
  session.used = 3900
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  await ctx.handlers.get('agent/pre-step')(STEP(3, 1, { agent }), () => {})
  const notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 1, '先有到线内联提醒')
  const noticeSeq = notices[0].seq
  assert.ok(session.surface.nodes.includes(noticeSeq), '提醒节点已在表层')
  // 用量小降（3900→3800，约 2.6%，<5%）不触发过期校正：避免 tokenMeter 抖动静默加一条噪声。
  session.used = 3800
  await ctx.handlers.get('agent/pre-step')(STEP(3, 2, { agent }), () => {})
  assert.equal(onlyKind(session, 'ebbing-context-notice').length, 0, '不到 5% 的用量小降不触发过期校正')
  hostReplace(session, initialNodes[0], initialNodes[initialNodes.length - 1], 3)
  assert.ok(session.surface.nodes.includes(noticeSeq), '宿主压缩没有吞掉当前这一步的提醒节点')
  session.used = 3600
  await ctx.handlers.get('agent/pre-step')(STEP(3, 3, { agent }), () => {})
  const corrections = onlyKind(session, 'ebbing-context-notice')
  assert.equal(corrections.length, 1, '旧提醒的表层变化要补一条过期校正')
  assert.match(String(corrections[0].data.content[0].text), /已经过期/, '校正要说清旧地图已过期')
  assert.match(String(corrections[0].data.content[0].text), /context_map/, '校正要指向重新取当前地图')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 2, '仍越线且 lineOn 已复位：同一 pre-step 补发一张新地图')
  await ctx.handlers.get('agent/pre-step')(STEP(3, 4, { agent }), () => {})
  assert.equal(onlyKind(session, 'ebbing-context-notice').length, 1, '同一张旧提醒只校正一次')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 2, '新地图发出后 lineOn 置位，不在线上重复催')
})

await check('A1：旧到线提醒节点已被一并压走时只清追踪，不再凭空补一条过期校正', async () => {
  const session = evolvingSession(3, 150)
  const initialNodes = session.surface.nodes
  session.used = 3600
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  await ctx.handlers.get('agent/pre-step')(STEP(3, 1, { agent }), () => {})
  const noticeSeq = onlyKind(session, NOTICE_KIND)[0].seq
  hostReplace(session, initialNodes[0], noticeSeq, 3)
  assert.ok(!session.surface.nodes.includes(noticeSeq), '压缩范围包含提醒节点')
  session.used = 800
  await ctx.handlers.get('agent/pre-step')(STEP(3, 2, { agent }), () => {})
  assert.equal(onlyKind(session, 'ebbing-context-notice').length, 0, '旧提醒已不在表层，无需校正')
})

// A1：增长 pending 在 pre-step 登记；若同一步随后被宿主 overflow 压缩，turn-stopping
// 不能拿压缩前的 usage/zone 快照再叫醒。控制组（不压缩）仍应正常 followup，证明夹具里确实有 pending。
await check('A1：增长 pending 遇到宿主溢出压缩后 turn-stopping 不复用旧快照叫醒（控制组正常叫醒）', async () => {
  const cfg = { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 }, budget: { ...DEFAULTS.budget, l1: 0.5 } }
  const setup = async () => {
    const session = evolvingSession(3, 150)
    const initialNodes = session.surface.nodes
    session.used = 3000
    const ctx = usageCtx(session)
    apply(ctx, cfg)
    const agent = wakeAgent()
    const signal = new AbortController().signal
    await ctx.handlers.get('agent/pre-step')({ ...STEP(3, 1, { agent }), signal }, () => {})
    // 真实宿主在两次 pre-step 之间会写 step/start 等事件，session.seq 前移让用量缓存失效。
    session.append('step/start', { turn: 3, step: 1 })
    session.used = 3600
    await ctx.handlers.get('agent/pre-step')({ ...STEP(3, 2, { agent }), signal }, () => {})
    return { session, initialNodes, ctx, agent, signal }
  }
  const control = await setup()
  await control.ctx.handlers.get('agent/turn-stopping')({ agent: control.agent, turn: 3, signal: control.signal }, () => {})
  assert.equal(control.agent.followups.length, 1, '控制组：未压缩时增长 pending 应叫醒一次')

  const overflow = await setup()
  hostReplace(overflow.session, overflow.initialNodes[0], overflow.initialNodes[overflow.initialNodes.length - 1], 3)
  overflow.session.used = 1200
  await overflow.ctx.handlers.get('agent/turn-stopping')({ agent: overflow.agent, turn: 3, signal: overflow.signal }, () => {})
  assert.equal(overflow.agent.followups.length, 0, '宿主压缩已让旧快照作废：turn-stopping 不得再拿旧读数叫醒')
})

// A1 回归：pre-step 先读 stepZones，随后 foldPending 才把我们自己的 call+result 折叠掉。
// 若折叠后不刷新快照，同一 pre-step 新登记的 pending 会在 turn-stopping 被节点检查误判成
// “宿主压缩过”而丢掉。这个用例走真实 context_map/compress 工具与真实 foldPending 折叠入口。
await check('A1 回归：真实压缩后同一步折叠 + 增长 pending，stepZones 刷新后正常叫醒', async () => {
  const session = evolvingSession(5, 150)
  session.used = 200
  const ctx = usageCtx(session)
  const registered = []
  ctx.tools = { ...ctx.tools, register: (tool) => { registered.push(tool); return () => {} } }
  const cfg = {
    ...DEFAULTS,
    ...LEGACY_THRESHOLDS_OFF,
    reservedTokens: 0,
    triggerPct: 0.99,
    notice: { ...DEFAULTS.notice, growthTokens: 100 },
    budget: { ...DEFAULTS.budget, l1: 0.5 },
  }
  apply(ctx, cfg)
  const agent = wakeAgent()
  const signal = new AbortController().signal
  await ctx.handlers.get('agent/pre-step')({ ...STEP(3, 1, { agent }), signal }, () => {})
  const mapTool = registered.find((t) => t.name === 'context_map')
  const compressTool = registered.find((t) => t.name === 'compress')
  await mapTool.execute({}, { agent, callId: 'fold-map' })
  const callSeq = session.append('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'tool-call', name: 'compress', id: 'fold-c1', arguments: '{}' }] },
  }, { surfaceOp: 'append' }).seq
  const res = await compressTool.execute(
    { l1: { title: '折叠并发提醒', summary: '并块', to: '2' } },
    { agent, callId: 'fold-c1' },
  )
  assert.doesNotMatch(String(res && res.text), /没能压缩/, String(res && res.text).slice(0, 200))
  const resultSeq = session.append('tool/result', {
    message: { role: 'tool', toolCallId: 'fold-c1', isError: false, content: [{ type: 'text', text: '压缩完成' }] },
  }, { surfaceOp: 'append' }).seq
  session.used = 400
  await ctx.handlers.get('agent/pre-step')({ ...STEP(3, 2, { agent }), signal }, () => {})
  assert.ok(!session.surface.nodes.includes(callSeq) && !session.surface.nodes.includes(resultSeq),
    'pre-step 里的真实 foldPending 应已把 call+result 折成短注')
  await ctx.handlers.get('agent/turn-stopping')({ agent, turn: 3, signal }, () => {})
  assert.equal(agent.followups.length, 1, '折叠后新登记的 pending 不应被误判为旧快照丢弃')
})

await check('foldPending 真跑一次：折叠成功、写了日志、不抛（ee1fb7e 的回归）', async () => {
  const session = fakeSession([10, 11], [callMessage([['compress', 'c1']]), resultMessage('c1')])
  const ctx = { sessions: { get: () => session } }
  const queues = new Map([['a1', new Map([['c1', { lines: ['l0 成功：标题（12 条 -> 省 800 token）'], tries: 0 }]])]])
  const logs = []
  const log = (event, data) => logs.push({ event, data })
  foldPending(ctx, { ...DEFAULTS, foldCallRecord: true }, queues, { agent: { id: 'a1' } }, log)
  assert.equal(session.appends.length, 1)
  assert.equal(session.appends[0].type, 'user/message')
  assert.equal(String(session.appends[0].data.content[0].text).startsWith(FOLD_NOTE_HEAD), true)
  assert.deepEqual(logs.map((l) => l.event), ['fold-call-record'])
  assert.equal(queues.get('a1').size, 0)
})

// B12.1：真实 foldPending 入口必须把 ctx 传进 foldCallRecordEx，才有相邻的 compaction/prune 影子价。
// 旧测试直接调 foldCallRecordEx 传 ctx，删掉入口第 4 实参会假绿。
await check('foldPending 真实入口带 tokenMeter：先写相邻 compaction/prune 再 replace', async () => {
  const session = foldSession([10, 11], {
    10: { type: 'assistant/message', data: { message: callMessage([['compress', 'c1']]) } },
    11: { type: 'tool/result', data: { message: resultMessage('c1') } },
  })
  const ctx = {
    sessions: { get: () => session },
    tokenMeter: {
      measure: (s) => ({
        nodes: s.surface.nodes.map((seq) => ({ seq, tokens: seq === 10 ? 111 : 222, heuristicTokens: seq === 10 ? 100 : 200 })),
      }),
    },
  }
  const queues = new Map([['a1', new Map([['c1', { lines: ['l0 成功：标题（12 条 -> 省 800 token）'], tries: 0 }]])]])
  foldPending(ctx, { ...DEFAULTS, foldCallRecord: true }, queues, { agent: { id: 'a1' } }, () => {})
  assert.deepEqual(session.appends.map((x) => x.type), ['compaction/prune', 'user/message'])
  assert.deepEqual(session.appends[0].data, {
    shadowedRange: { start: 10, end: 11 },
    shadowedSeqs: [10, 11],
    shadowedTokenCount: 300,
  })
})

await check('foldPending 出错也不抛：记一条失败日志、留住这一次待折、并把失败摆进状态', async () => {
  const session = {
    get surface() {
      throw new Error('表层读不了')
    },
    deriveMessages() {
      return []
    },
    append() {
      throw new Error('不该写')
    },
  }
  const ctx = { sessions: { get: () => session } }
  const queues = new Map([['a1', new Map([['c1', { lines: ['x'], tries: 0 }]])]])
  const logs = []
  const log = (event) => logs.push(event)
  const queue = queues.get('a1')
  foldPending(ctx, { ...DEFAULTS, foldCallRecord: true }, queues, { agent: { id: 'a1' } }, log)
  assert.deepEqual(logs, ['fold-call-record-failed'])
  // 第一次失败不丢：下一次 pre-step 尾部可能还没被顶走，那时还能折。
  assert.equal(queue.size, 1)
  assert.match(queue.lastError.error, /表层读不了/)
  // 连着第二次失败才放弃，并且失败原因留在状态里给人看。
  foldPending(ctx, { ...DEFAULTS, foldCallRecord: true }, queues, { agent: { id: 'a1' } }, log)
  assert.equal(queue.size, 0)
  assert.match(queue.lastError.error, /表层读不了/)
  assert.equal(queue.failures, 2)
})

// 精确路径的假会话：log 按事件号放，deriveEventMessage 负责还原消息。
// 只有这种形态才走 locateCall（能认出"同一条消息里几个调用""这一对后面还有没有节点"）。
function foldSession(nodes, events) {
  const log = []
  for (const [k, v] of Object.entries(events)) log[Number(k)] = v
  const appends = []
  return {
    appends,
    log,
    get surface() {
      return { nodes: nodes.slice() }
    },
    deriveMessages() {
      return []
    },
    deriveEventMessage(ev) {
      return ev && ev.data ? ev.data.message : null
    },
    append(type, data, opts) {
      appends.push({ type, data, opts })
    },
  }
}

await check('foldPending：这一对已经进过请求（后面还有节点）→ 不折、丢掉陈旧项、记「跳过」不是「失败」', async () => {
  const session = foldSession([10, 11, 12], {
    10: { type: 'assistant/message', data: { message: callMessage([['compress', 'c1']]) } },
    11: { type: 'tool/result', data: { message: resultMessage('c1') } },
    12: { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } } },
  })
  const ctx = { sessions: { get: () => session } }
  const queues = new Map([['a1', new Map([['c1', { lines: ['x'] }]])]])
  const queue = queues.get('a1')
  const logs = []
  foldPending(ctx, { ...DEFAULTS, foldCallRecord: true }, queues, { agent: { id: 'a1' } }, (e) => logs.push(e))
  assert.equal(session.appends.length, 0)
  assert.equal(queue.size, 0)
  assert.ok(!queue.lastError)
  assert.match(queue.lastSkip.error, /前缀缓存/)
  assert.deepEqual(logs, ['fold-call-record-skipped'])
})

await check('foldPending：开关关掉时不清陈旧的待折项会留成定时炸弹 → 直接清空、不写表层', async () => {
  const session = foldSession([10, 11], {
    10: { type: 'assistant/message', data: { message: callMessage([['compress', 'c1']]) } },
    11: { type: 'tool/result', data: { message: resultMessage('c1') } },
  })
  const ctx = { sessions: { get: () => session } }
  const queues = new Map([['a1', new Map([['c1', { lines: ['x'] }]])]])
  foldPending(ctx, { ...DEFAULTS, foldCallRecord: false }, queues, { agent: { id: 'a1' } }, () => {})
  assert.equal(session.appends.length, 0)
  assert.equal(queues.get('a1').size, 0)
})

await check('foldPending：并行调用 → 记跳过（不是失败），表层不动', async () => {
  const session = foldSession([10, 11], {
    10: {
      type: 'assistant/message',
      data: { message: callMessage([['compress', 'c1'], ['context_map', 'c2']]) },
    },
    11: { type: 'tool/result', data: { message: resultMessage('c1') } },
  })
  const ctx = { sessions: { get: () => session } }
  const queues = new Map([['a1', new Map([['c1', { lines: ['x'] }]])]])
  const queue = queues.get('a1')
  const logs = []
  foldPending(ctx, { ...DEFAULTS, foldCallRecord: true }, queues, { agent: { id: 'a1' } }, (e) => logs.push(e))
  assert.equal(session.appends.length, 0)
  assert.equal(queue.size, 0)
  assert.ok(!queue.lastError)
  assert.match(queue.lastSkip.error, /挤在同一条消息/)
  assert.deepEqual(logs, ['fold-call-record-skipped'])
})

// 设计裁定：EC 不在 pre-step 主动剪工具返回；显式 compress 只在自估占用达到
// 实际输入上限 100% 时才调用宿主工具结果剪枝。宿主自己的压力剪枝与溢出恢复仍由宿主决定。
// 这条钉住“又有人把它挂回每步”。
function hugeToolResultSession(text) {
  const event = { type: 'tool/result', data: { message: { content: [{ type: 'text', text }] } } }
  // 真会话的 log 是稀疏数组（下标就是事件号），测试照这个形状来。
  const log = []
  log[1] = { type: 'user/message', data: {} }
  log[2] = event
  return { surface: { nodes: [1, 2] }, log }
}

await check('pre-step 不主动剪枝：超大工具返回原样留着', async () => {
  const session = hugeToolResultSession('x'.repeat(5000))
  const ctx = fakeCtx(session)
  ctx.tools = { resolve() {}, register: () => () => {} }
  const pruneCalls = []
  const realGet = ctx.get
  ctx.get = (name) => {
    if (name === 'toolResultPruner') {
      return { config: { thresholdChars: 100 }, pruneSession: (s) => { pruneCalls.push(s); return { pruned: [], charsRemoved: 0 } } }
    }
    return realGet(name)
  }
  apply(ctx, {})
  const handler = ctx.handlers.get('agent/pre-step')
  await handler({ agent: { id: 'a1' }, turn: 3, step: 1 }, () => {})
  assert.equal(pruneCalls.length, 0, 'pre-step 一次都不该叫 pruner')
})

// 真机故障回归（2026-10-30，用户反馈）：模型已经答完，界面报
// 「本轮运行失败 next is not a function」。
// 原因：宿主用 `dispatch.serial(...)` 派发 agent/turn-stopping，监听器只收到荷载，
// 没有 next 参数；我们却写了 `return next()`，于是收尾阶段抛 TypeError，整轮以失败结束。
// 这条断言按真实派发方式只传一个参数调用，任何"又去调 next()"的改动都会立刻炸。
await check('turn-stopping 按 serial 派发只传一个参数：不抛异常，也不依赖 next', async () => {
  const session = fakeSession([10], [{ role: 'user', content: [{ type: 'text', text: '你好' }] }])
  const ctx = fakeCtx(session)
  ctx.tools = { resolve() {}, register: () => () => {} }
  apply(ctx, {})
  const handler = ctx.handlers.get('agent/turn-stopping')
  assert.equal(typeof handler, 'function', 'turn-stopping 必须挂上')
  // 参数个数也要对：serial 监听器只收 payload。写成 (payload, next) 时 length 是 2，
  // 这里直接拦下——比等到真机收尾崩一次便宜得多。
  assert.equal(handler.length, 1, 'serial 监听器只能收 payload（写成 (payload, next) 会崩）')
  // 只传 payload —— 与宿主 dispatch.serial 的调用形状一致
  await handler({ agent: { id: 'a1' }, turn: 3, signal: { aborted: false } })
})

// —— 提醒别在"根本压不动"的时候把人叫醒（用户要求 第 1、2 条）——
//
// 一条提醒的实际代价是：叫醒模型开一整轮（请求 + 可能的失败调用 + 提醒正文永久进历史）。
// 所以只有当"这层真的压得动"时才值得开口；区只剩最后一块、或纯增长触发但一层都压不了时，
// 叫醒了也只能撞一次拒绝——这正是把用户逼去 /compact 的那条路。

function blockSession(count, chars) {
  const messages = []
  const nodes = []
  for (let i = 0; i < count; i += 1) {
    const head = `〔L1｜T${i * 2 + 1}–T${i * 2 + 2}｜ev ${10 + i}–${20 + i}〕第 ${i + 1} 块`
    messages.push({
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: head + '\n' + '摘'.repeat(Math.max(1, Math.ceil(chars))) }],
    })
    nodes.push(100 + i)
  }
  const session = fakeSession(nodes, messages)
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 1000 })
  session.used = 300
  return session
}

await check('区超限但那一层只剩最后一块（压不动）：不发提醒', async () => {
  const session = blockSession(1, 300) // 300 token > 0.1 × 1000 的区上限，但只有 1 块 → 压不动
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 0, '压不动的层不该叫醒模型')
})

await check('区超限且那一层压得动（≥2 块）：照常提醒', async () => {
  const session = blockSession(2, 300)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 1)
  assert.match(String(step.agent.followups[0].content[0].text), /L1 区已超设计容量/)
})

await check('纯增长触发但一层都压不了：不发提醒', async () => {
  const session = usageSession(500)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 } })
  const first = STEP(1)
  await ctx.handlers.get('agent/pre-step')(first, () => {})
  // 第一步只把基线定下来；第二步用量涨过 growthTokens，但表层没有任何可压的东西。
  session.used = 700
  session.seq += 1
  const second = STEP(2, 1, { agent: first.agent })
  await ctx.handlers.get('agent/pre-step')(second, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: second.signal }, () => {})
  assert.equal(second.agent.followups.length, 0, '没有可压的东西时，增长触发不该叫醒模型')
})

await check('到线提醒明确写了「允许不压」与「压完继续任务」', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  const inline = onlyKind(session, NOTICE_KIND)
  assert.equal(inline.length, 1)
  const text = String(inline[0].data.content[0].text)
  assert.match(text, /压不压由你判断/, '必须明确允许本轮不采取压缩行动')
  assert.match(text, /压完继续当前任务/, '到线提醒要求压完继续任务')
  assert.match(text, /不要因为这次提醒结束本轮/, '不能要求结束本轮')
  assert.doesNotMatch(text, /压完只回一两句/, '不再要求只交回执')
})

// 多层的假会话：能按层造块，也能在测试中途再加一块（用来验证"压得动了"之后的行为变化）。
function layeredSession(layers, chars, used = 300) {
  const messages = []
  const nodes = []
  let seq = 100
  const push = (layer) => {
    const head = `〔${layer}｜T${nodes.length * 2 + 1}–T${nodes.length * 2 + 2}｜ev ${10 + nodes.length}–${20 + nodes.length}〕第 ${nodes.length + 1} 块`
    messages.push({
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: head + '\n' + '摘'.repeat(Math.max(1, Math.ceil(chars))) }],
    })
    nodes.push(seq++)
  }
  for (const layer of layers) push(layer)
  const session = fakeSession(nodes, messages)
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 1000 })
  session.used = used
  session.pushBlock = push
  // 模拟"压缩成功"：表层少一块。用来验证同一轮里占用掉下来之后不再拿旧快照说话。
  session.dropBlock = () => {
    messages.pop()
    nodes.pop()
  }
  return session
}

await check('区超限的判据：更浅的层压不动时，这一层不报', async () => {
  const { zoneNoticeAllowed } = await import('../index.js')
  const over = { l1: true, l2: true, l3: true }
  assert.equal(zoneNoticeAllowed('l2', over, { l0: true, l1: false, l2: true, l3: true }, { l0: false }), false, 'L1 压不动 → L2 不报')
  assert.equal(zoneNoticeAllowed('l2', over, { l0: true, l1: true, l2: true, l3: true }, { l0: false }), true, '全都能压 → 报')
  assert.equal(zoneNoticeAllowed('l3', over, { l0: true, l1: true, l2: false, l3: true }, { l0: false }), false, 'L2 压不动 → L3 不报')
  // 环境原因不算拖累：轮次大纲坏了、l0 判不出可压区间，但 l1/l2 根本不需要轮号（设计约束）。
  assert.equal(zoneNoticeAllowed('l2', over, { l0: false, l1: true, l2: true, l3: true }, { l0: true }), true, 'l0 只是环境原因压不动 → L2 照报')
  assert.equal(zoneNoticeAllowed('l2', over, null, null), true, '拿不到可压状态时不拦')
})

// 缺轮是"定不了边界"的环境原因，不是"没内容可压"：它必须让 l0 记为环境受阻，
// 否则深层（l1/l2）超限的提醒会被一起拖黑，永远不发（隔离实验抓到的连坐）。
await check('缺轮归环境原因：l0 记为环境受阻，深层提醒照发', async () => {
  const { envBlockedOf, zoneNoticeAllowed } = await import('../index.js')
  const blocked = envBlockedOf({ outlineFault: null, turnStarts: [{ turn: 1, seq: 9 }], turnNotes: [{ turn: 3, reason: 'missing' }] })
  assert.equal(blocked.l0, true, '缺轮 → l0 环境受阻')
  assert.equal(zoneNoticeAllowed('l1', { l1: true, l2: true, l3: true }, { l0: false, l1: true, l2: true, l3: true }, blocked), true, 'l0 环境受阻 → L1 照报')
  // 反过来：内容原因（只剩被保住的轮）仍要拖住深层。
  const content = envBlockedOf({ outlineFault: null, turnStarts: [{ turn: 1, seq: 9 }], turnNotes: [] })
  assert.equal(content.l0, false)
  assert.equal(zoneNoticeAllowed('l1', { l1: true, l2: true, l3: true }, { l0: false, l1: true, l2: true, l3: true }, content), false, '内容原因压不动 → 拖住 L1')
})

await check('区超限：轮次大纲坏了、l0 判不出来，但 L2 压得动 → 照报（不把它一起拖黑）', async () => {
  const session = layeredSession(['L1', 'L1', 'L2', 'L2'], 300)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 1, 'l0 的不可压是环境原因，不该连坐 l2')
})

await check('区超限：L2 满了但 L1 只剩一块（压不动）→ 不叫醒', async () => {
  const session = layeredSession(['L1', 'L2', 'L2'], 300)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 0, '浅层有内容却压不动时，深层的超限提醒没有意义')
})

await check('区超限：浅层为空时深层也不报（这种表层本身不该出现，出现了就别叫醒）', async () => {
  // 块只能由下一层压出来，而每层最后一块永不压 → "L2 有块、L1 却是空的"根本不可能。
  // 真出现了说明表层被外部改过，这时任何提醒都只会换来一次拒绝（设计约束）。
  const session = layeredSession(['L2', 'L2'], 300)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 0)
})

await check('最小可压占比与区超限：L2 超容量、L1 未达门槛时按“浅层压不动”不叫醒（用户确认保持）', async () => {
  const build = () => {
    const messages = []
    const nodes = []
    let seq = 100
    const push = (layer, chars) => {
      const head = `〔${layer}｜T${nodes.length * 2 + 1}–T${nodes.length * 2 + 2}｜ev ${10 + nodes.length}–${20 + nodes.length}〕第 ${nodes.length + 1} 块`
      messages.push({
        role: 'user',
        source: { kind: 'compact-checkpoint' },
        content: [{ type: 'text', text: head + '\n' + '摘'.repeat(chars) }],
      })
      nodes.push(seq++)
    }
    push('L1', 300)
    push('L1', 300)
    push('L2', 800)
    push('L2', 800)
    const session = fakeSession(nodes, messages)
    session.seq = 1
    session.requestContext = () => ({ contextWindow: 10000 })
    session.used = 2000
    return session
  }
  const run = async (cfg) => {
    const session = build()
    const ctx = usageCtx(session)
    apply(ctx, cfg)
    const step = STEP(3)
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
    return step
  }
  const withThreshold = await run({ ...REAL_DEFAULTS, reservedTokens: 0 })
  assert.equal(withThreshold.agent.followups.length, 0, 'L1 低于 45% 门槛时 L2 的区超限提醒不叫醒')
  const off = await run({ ...REAL_DEFAULTS, reservedTokens: 0, minCompressPct: { l1: 0, l2: 0, l3: 0 } })
  assert.equal(off.agent.followups.length, 1, '对照：关掉门槛后同一夹具发 L2 区超限提醒')
  assert.match(String(off.agent.followups[0].content[0].text), /L2 区已超设计容量/, '对照提醒明确指出 L2')
})

await check('增长触发没东西可压：门槛砍到一半、基线前移，压得动时按半个门槛再报', async () => {
  // 块要够大才过成本闸门（地板 139 token；260 字≈156 token）。
  // 窗口放大让区预算不干扰本用例。
  const session = layeredSession(['L1'], 260, 500)
  session.requestContext = () => ({ contextWindow: 100000 })
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 } })
  const t1 = STEP(1)
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 700
  session.seq += 1
  const t2 = STEP(2, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal, agent: t1.agent }, () => {})
  t2.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 0, '一层都压不动：不叫醒')
  // 现在压得动了：再长 60（只有原门槛 100 的 60%，靠的是被砍半后的 50）
  session.pushBlock('L1')
  session.used = 760
  session.seq += 1
  const t3 = STEP(3, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal, agent: t1.agent }, () => {})
  t3.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 1, '砍半之后，再长半个门槛就该报')
  // 模型这次仍然没压：下一轮收尾结算，门槛按原额的 40% 重设（默认值），基线前移到当前。
  session.used = 770
  session.seq += 1
  const t4 = STEP(4, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: t4.signal, agent: t1.agent }, () => {})
  t4.agent.inbox.nextTurn = []
  // 只长 39（不到原额 100 的 40%）→ 不该再叫醒。
  session.used = 809
  session.seq += 1
  const t5 = STEP(5, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t5, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t5.signal, agent: t1.agent }, () => {})
  t5.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 1, '结算后门槛是原额的 40%：只长 39 不该再叫醒')
  // 再长 1（凑够 40）→ 重新触发。
  session.used = 810
  session.seq += 1
  const t6 = STEP(6, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t6, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 6, signal: t6.signal, agent: t1.agent }, () => {})
  t6.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 2, '不压之后按 40% 重设门槛：再长 40 就该重新报')
})

await check('增长到量一直压不动：每次只等半个门槛，跨轮继续（不会一次就饿死）', async () => {
  const session = layeredSession(['L1'], 260, 500)
  // 块要够大才过成本闸门（地板 139 token；260 字≈156 token）；窗口放大让区预算不干扰本用例。
  session.requestContext = () => ({ contextWindow: 100000 })
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 } })
  const t1 = STEP(1)
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  // 第一次到量：压不动 → 基线前移到 700、门槛砍到 50
  session.used = 700
  session.seq += 1
  const t2 = STEP(2, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal, agent: t1.agent }, () => {})
  t2.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 0, '压不动：不叫醒')
  // 再长 49：不到半个门槛，不判
  session.used = 749
  session.seq += 1
  const t3 = STEP(3, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal, agent: t1.agent }, () => {})
  t3.agent.inbox.nextTurn = []
  // 再长 1（凑够半个门槛）：仍然压不动 → 继续前移、继续等
  session.used = 750
  session.seq += 1
  const t4 = STEP(4, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: t4.signal, agent: t1.agent }, () => {})
  t4.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 0, '一直压不动就一直不叫醒，但门槛一直在等')
  // 现在压得动了：再长 50 → 按半个门槛报
  session.pushBlock('L1')
  session.used = 800
  session.seq += 1
  const t5 = STEP(5, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t5, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t5.signal, agent: t1.agent }, () => {})
  t5.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 1, '压得动了就在这一轮收尾投放增长提醒')
})

await check('本轮决定不压：growthResetPct = 100 时门槛回原额，重新攒满才再报', async () => {
  const session = layeredSession(['L1', 'L1'], 260, 500)
  // 块要够大才过成本闸门（地板 139 token；260 字≈156 token）；窗口放大让区预算不干扰本用例。
  session.requestContext = () => ({ contextWindow: 100000 })
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100, growthResetPct: 100 } })
  const t1 = STEP(1)
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 700
  session.seq += 1
  const t2 = STEP(2, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal, agent: t1.agent }, () => {})
  t2.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 1, '增长触发叫醒一次')
  // 模型被叫醒后没有压（表层没动），这一轮收尾按 100% 退回
  session.used = 750
  session.seq += 1
  const t3 = STEP(3, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal, agent: t1.agent }, () => {})
  t3.agent.inbox.nextTurn = []
  // 只再长 50（不到原门槛 100）→ 不该再叫醒
  session.used = 800
  session.seq += 1
  const t4 = STEP(4, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: t4.signal, agent: t1.agent }, () => {})
  t4.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 1, '退满 100% 之后，要重新攒满一个门槛才会再报')
})

await check('本轮决定不压：growthResetPct = 0 时门槛重设到 1 token，下一轮接着报', async () => {
  const session = layeredSession(['L1', 'L1'], 260, 500)
  // 块要够大才过成本闸门（地板 139 token；260 字≈156 token）；窗口放大让区预算不干扰本用例。
  session.requestContext = () => ({ contextWindow: 100000 })
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100, growthResetPct: 0 } })
  const t1 = STEP(1)
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 700
  session.seq += 1
  const t2 = STEP(2, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal, agent: t1.agent }, () => {})
  t2.agent.inbox.nextTurn = []
  session.used = 750
  session.seq += 1
  const t3 = STEP(3, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal, agent: t1.agent }, () => {})
  t3.agent.inbox.nextTurn = []
  session.used = 800
  session.seq += 1
  const t4 = STEP(4, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: t4.signal, agent: t1.agent }, () => {})
  t4.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 2, '一分不退：攒够原门槛就再报一次')
})

await check('区超限与增长同一轮都成立：合并成一条提醒，不打架', async () => {
  const session = layeredSession(['L1', 'L1'], 300, 500)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 } })
  const t1 = STEP(1)
  await ctx.handlers.get('agent/pre-step')(t1, () => {})
  session.used = 700
  session.seq += 1
  const t2 = STEP(2, 1, { agent: t1.agent })
  await ctx.handlers.get('agent/pre-step')(t2, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal, agent: t1.agent }, () => {})
  t2.agent.inbox.nextTurn = []
  assert.equal(t1.agent.followups.length, 1, '两条理由合成一条提醒')
  const text = String(t1.agent.followups[0].content[0].text)
  assert.match(text, /L1 区已超设计容量/, '区超限要写在同一条里')
  assert.match(text, /又长了/, '增长也要写在同一条里')
  assert.match(text, /允许什么都不压/, '每条提醒都要写明可以不压')
})

// —— 增长状态落盘：重启不清零（回归修复/3）——
// 这三条必须真跑 pre-step，并且给假会话安上 id、把 DSH_HOME 指到临时目录：
// 只测 hydrateGrowth/persistGrowth 两个函数钉不住"接线漏了"——回归修复实测删掉
// remindIfNeeded 里的 hydrate 调用，旧的 state 17 项 + prestep 59 项仍然全绿。

const scratchHome = () => mkdtempSync(join(tmpdir(), 'ebbing-prestep-state-'))
const withScratchHome = async (fn) => {
  const scratch = scratchHome()
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = scratch
  try {
    await fn()
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
    rmSync(scratch, { recursive: true, force: true })
  }
}

await check('重启后增长累计接着算：基线从盘上回灌，不按当前用量重设', async () => {
  await withScratchHome(async () => {
    const session = layeredSession(['L1', 'L1'], 260, 300)
    session.id = 'session-restart-growth'
    session.requestContext = () => ({ contextWindow: 100000 })
    const config = { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 } }
    // 第一次运行：只把基线定下来（300），不提醒
    const ctx1 = usageCtx(session)
    apply(ctx1, config)
    await ctx1.handlers.get('agent/pre-step')(STEP(1), () => {})
    assert.equal(readGrowth('session-restart-growth') && readGrowth('session-restart-growth').tokens, 300, '首次 pre-step 应把基线落盘')
    // 长过门槛：300 → 450（+150 ≥ 100）
    session.used = 450
    session.seq += 1
    // 模拟重启：新的 ctx + 新的 apply（内存状态全丢，只能靠盘上那份文件）
    const ctx2 = usageCtx(session)
    apply(ctx2, config)
    const t2 = STEP(2)
    await ctx2.handlers.get('agent/pre-step')(t2, () => {})
    await ctx2.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal }, () => {})
    assert.equal(t2.agent.followups.length, 1, '重启后按旧基线判增长，应该叫醒')
    assert.match(String(t2.agent.followups[0].content[0].text), /又长了/, '理由应该是增长那条')
  })
})

await check('掉回线下要落盘灯灭：重启后再越线仍报一次（不吞提醒）', async () => {
  await withScratchHome(async () => {
    const session = lineSession(3600)
    session.id = 'session-restart-line'
    // 关掉增长这条线，只看"到线灯"的落盘
    const config = { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, growthTokens: 0 } }
    const ctx1 = usageCtx(session)
    apply(ctx1, config)
    const t1 = STEP(1)
    await ctx1.handlers.get('agent/pre-step')(t1, () => {})
    await ctx1.handlers.get('agent/turn-stopping')({ turn: 1, signal: t1.signal }, () => {})
    assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '越线先报一次内联')
    assert.equal(readGrowth('session-restart-line') && readGrowth('session-restart-line').lineOn, true, '灯亮着要落盘')
    // 掉回线下：灯灭必须落盘（旧代码只改内存，盘上仍是 true）
    session.used = 400
    session.seq += 1
    const t2 = STEP(2, 1, { agent: t1.agent })
    await ctx1.handlers.get('agent/pre-step')(t2, () => {})
    assert.equal(readGrowth('session-restart-line') && readGrowth('session-restart-line').lineOn, false, '掉回线下后盘上必须是灭的')
    // 模拟重启，再次越线：必须重新报
    session.used = 3600
    session.seq += 1
    const ctx2 = usageCtx(session)
    apply(ctx2, config)
    const t3 = STEP(3)
    await ctx2.handlers.get('agent/pre-step')(t3, () => {})
    await ctx2.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal }, () => {})
    assert.equal(onlyKind(session, NOTICE_KIND).length, 2, '重启后再次越线必须重新报（灯不能还是亮着）')
  })
})

await check('重启后叫醒轮场景不退化：autoTurn/spokeTurn 从盘上回灌', async () => {
  await withScratchHome(async () => {
    const session = blockSession(5, 150)
    session.id = 'session-restart-scene'
    session.requestContext = () => ({ contextWindow: 4000 })
    session.used = 200
    const config = { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } }
    const ctx1 = usageCtx(session)
    apply(ctx1, config)
    const t1 = STEP(1, 1)
    await ctx1.handlers.get('agent/pre-step')(t1, () => {})
    session.used = 300
    session.seq += 1
    const t2 = STEP(1, 2, { agent: t1.agent })
    await ctx1.handlers.get('agent/pre-step')(t2, () => {})
    await ctx1.handlers.get('agent/turn-stopping')({ turn: 1, signal: t2.signal }, () => {})
    assert.equal(t1.agent.followups.length, 1, '先叫醒一次')
    // 第 2 轮第 1 步认领提醒：autoTurn=2 落盘
    session.seq += 1
    await ctx1.handlers.get('agent/pre-step')(claimWake(2, t1.agent), () => {})
    assert.match(ctx1.commands[0].handler({ agent: t1.agent }).text, /轮末叫醒的压缩专用轮/, '重启前是 wake')
    assert.equal(readGrowth('session-restart-scene') && readGrowth('session-restart-scene').autoTurn, 2, 'autoTurn 要落盘')
    // 模拟重启：第 2 轮第 2 步，内存状态全丢，只能靠盘
    const ctx2 = usageCtx(session)
    apply(ctx2, config)
    session.seq += 1
    await ctx2.handlers.get('agent/pre-step')(STEP(2, 2, { agent: t1.agent }), () => {})
    assert.match(ctx2.commands[0].handler({ agent: t1.agent }).text, /轮末叫醒的压缩专用轮/, '重启后同一轮仍是 wake')
    // 用户在这一轮插话：spokeTurn=2 落盘；再重启，执行场景仍是 plain
    session.seq += 1
    await ctx2.handlers.get('agent/pre-step')(STEP(2, 3, {
      agent: t1.agent,
      messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '先办这个' }] }],
    }), () => {})
    assert.match(ctx2.commands[0].handler({ agent: t1.agent }).text, /压完继续当前任务/, '插话后是 plain')
    assert.equal(readGrowth('session-restart-scene') && readGrowth('session-restart-scene').spokeTurn, 2, 'spokeTurn 要落盘')
    const ctx3 = usageCtx(session)
    apply(ctx3, config)
    session.seq += 1
    await ctx3.handlers.get('agent/pre-step')(STEP(2, 4, { agent: t1.agent }), () => {})
    assert.match(ctx3.commands[0].handler({ agent: t1.agent }).text, /压完继续当前任务/, '重启后用户已插话的轮仍是 plain')
  })
})

await check('重启发生在认领前：下一轮认领提醒仍按 wake', async () => {
  await withScratchHome(async () => {
    const session = blockSession(5, 150)
    session.id = 'session-restart-before-claim'
    session.requestContext = () => ({ contextWindow: 4000 })
    session.used = 200
    const config = { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, keepTurns: 1, notice: { ...DEFAULTS.notice, growthTokens: 50 } }
    const ctx1 = usageCtx(session)
    apply(ctx1, config)
    const t1 = STEP(1, 1)
    await ctx1.handlers.get('agent/pre-step')(t1, () => {})
    session.used = 300
    session.seq += 1
    const t2 = STEP(1, 2, { agent: t1.agent })
    await ctx1.handlers.get('agent/pre-step')(t2, () => {})
    await ctx1.handlers.get('agent/turn-stopping')({ turn: 1, signal: t2.signal }, () => {})
    assert.equal(t1.agent.followups.length, 1, '先叫醒一次')
    // 进程在认领前重启：新 ctx 没有内存状态，认领那一步必须先把状态建出来/回灌。
    const ctx2 = usageCtx(session)
    apply(ctx2, config)
    session.seq += 1
    await ctx2.handlers.get('agent/pre-step')(claimWake(2, t1.agent), () => {})
    assert.match(ctx2.commands[0].handler({ agent: t1.agent }).text, /轮末叫醒的压缩专用轮/, '认领时仍按 wake')
  })
})

await check('重启后到线轮场景不退化：lineInlineTurn 从盘上回灌', async () => {
  await withScratchHome(async () => {
    const session = lineSession(3600)
    session.id = 'session-restart-line-scene'
    session.requestContext = () => ({ contextWindow: 4000 })
    const ctx1 = usageCtx(session)
    apply(ctx1, LINE_CONFIG)
    const t1 = STEP(1, 1)
    await ctx1.handlers.get('agent/pre-step')(t1, () => {})
    assert.match(ctx1.commands[0].handler({ agent: t1.agent }).text, /轮内到线提醒/, '重启前是 root-line')
    assert.equal(readGrowth('session-restart-line-scene') && readGrowth('session-restart-line-scene').lineInlineTurn, 1, 'lineInlineTurn 要落盘')
    const ctx2 = usageCtx(session)
    apply(ctx2, LINE_CONFIG)
    session.seq += 1
    await ctx2.handlers.get('agent/pre-step')(STEP(1, 2, { agent: t1.agent }), () => {})
    assert.match(ctx2.commands[0].handler({ agent: t1.agent }).text, /轮内到线提醒/, '重启后同一轮仍是 root-line')
  })
})

await check('旁路先建了状态（那一步拿不到用量）：下一次仍从盘上回灌，不冲掉旧基线', async () => {
  await withScratchHome(async () => {
    // 盘上已有基线 100；第一步拿不到用量，状态会被轮次标记旁路先建出来
    const { writeGrowth } = await import('../lib/state.js')
    writeGrowth('session-side-path', { tokens: 100, growthQuota: null, lineOn: false })
    const session = layeredSession(['L1', 'L1'], 260, 300)
    session.id = 'session-side-path'
    session.requestContext = () => ({ contextWindow: 100000 })
    const config = { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 50 } }
    const ctx = fakeCtx(session)
    ctx.tools = { resolve() {}, register: () => () => {}, get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
    apply(ctx, config)
    await ctx.handlers.get('agent/pre-step')(STEP(1), () => {}) // 没有 tokenMeter → readUsage 拿不到读数
    // 用量恢复，且相对盘上基线长了 200（≥ 50）。bump seq 让使用量缓存失效（null 也被缓存过）。
    session.seq += 1
    ctx.tokenMeter = { measure: () => ({ totalTokens: session.used }) }
    const t2 = STEP(2)
    await ctx.handlers.get('agent/pre-step')(t2, () => {})
    await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal }, () => {})
    assert.equal(t2.agent.followups.length, 1, '盘上的基线 100 必须还在，增长才成立')
  })
})

await check('状态已存在但当时拿不到会话：下一步仍从盘上回灌（existing-state 分支）', async () => {
  await withScratchHome(async () => {
    const { writeGrowth } = await import('../lib/state.js')
    writeGrowth('session-late-session', { tokens: 100, growthQuota: null, lineOn: false })
    const session = layeredSession(['L1', 'L1'], 260, 300)
    session.id = 'session-late-session'
    session.requestContext = () => ({ contextWindow: 100000 })
    const config = { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 50 } }
    const ctx = usageCtx(session)
    const realGet = ctx.sessions.get
    // 第一步：会话服务暂时拿不到 → 状态由轮次标记旁路建出来（hydrate 失败，tokens 仍为 null）
    ctx.sessions.get = () => null
    apply(ctx, config)
    await ctx.handlers.get('agent/pre-step')(STEP(1), () => {})
    // 会话恢复：已有的空状态必须补 hydrate 拿回基线 100（旧实现只在新状态分支 hydrate）
    ctx.sessions.get = realGet
    const t2 = STEP(2)
    await ctx.handlers.get('agent/pre-step')(t2, () => {})
    await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: t2.signal }, () => {})
    assert.equal(t2.agent.followups.length, 1, 'existing-state 分支必须回灌基线 100，增长才成立')
  })
})

await check('基线比当前用量高（宿主 /compact 后重启）：按当前量重设后可再次叫醒', async () => {
  await withScratchHome(async () => {
    const { writeGrowth } = await import('../lib/state.js')
    const session = layeredSession(['L1', 'L1'], 260, 1000)
    session.id = 'session-shrink-guard'
    session.requestContext = () => ({ contextWindow: 100000 })
    writeGrowth('session-shrink-guard', { tokens: 1000, growthQuota: 50, lineOn: false })
    const config = { ...DEFAULTS, ...LEGACY_THRESHOLDS_OFF, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 } }
    const ctx = usageCtx(session)
    apply(ctx, config)
    await ctx.handlers.get('agent/pre-step')(STEP(1), () => {})
    // 压缩/剪枝把用量打回 500：基线要跟着改小，否则 grew 长期为负
    session.used = 500
    session.seq += 1
    await ctx.handlers.get('agent/pre-step')(STEP(2), () => {})
    assert.equal(readGrowth('session-shrink-guard') && readGrowth('session-shrink-guard').tokens, 500, '基线要按当前用量重设并落盘')
    assert.equal(readGrowth('session-shrink-guard') && readGrowth('session-shrink-guard').growthQuota, null, '缩水等于没看见的压缩，半额门槛也清掉')
    // 再长 100：应该按原门槛叫醒（没有 guard 时 grew = 600-1000 = -400，永远不响）
    session.used = 600
    session.seq += 1
    const t3 = STEP(3)
    await ctx.handlers.get('agent/pre-step')(t3, () => {})
    await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal }, () => {})
    assert.equal(t3.agent.followups.length, 1, '基线缩水后必须能重新触发增长')
  })
})

await check('用量瞬时归零不把基线压成 0（防下一步凭空报增长）', async () => {
  await withScratchHome(async () => {
    const session = layeredSession(['L1', 'L1'], 260, 300)
    session.id = 'session-zero-guard'
    session.requestContext = () => ({ contextWindow: 100000 })
    const config = { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.99, notice: { ...DEFAULTS.notice, growthTokens: 100 } }
    const ctx = usageCtx(session)
    apply(ctx, config)
    await ctx.handlers.get('agent/pre-step')(STEP(1), () => {})
    assert.equal(readGrowth('session-zero-guard') && readGrowth('session-zero-guard').tokens, 300, '首次基线落盘')
    // 读数瞬时归零：shrink guard 的 `usage.used > 0` 必须挡住，不把基线写成 0
    session.used = 0
    session.seq += 1
    await ctx.handlers.get('agent/pre-step')(STEP(2), () => {})
    assert.equal(readGrowth('session-zero-guard') && readGrowth('session-zero-guard').tokens, 300, '基线不能被瞬时 0 顶掉')
  })
})


await check('轮次大纲缺一轮：不再打红（夹住上界即可，fork/迁移的会话照常可用）', async () => {
  // 回归修复 + 设计约束：缺一轮的边界确实不可知，但那是宿主恢复留下的正常痕迹。
  // 现在的做法是把可压上界夹到缺轮之前，而不是让整条对话永久停摆。
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'a' }] },
    { role: 'user', content: [{ type: 'text', text: 'b' }] },
    { role: 'user', content: [{ type: 'text', text: 'c' }] },
  ]
  const nodes = [12, 32, 52]
  const session = fakeSession(nodes, messages)
  session.log = []
  session.log[10] = { type: 'turn/start', data: { turn: 1 } }
  session.log[30] = { type: 'turn/start', data: { turn: 2 } }
  session.log[50] = { type: 'turn/start', data: { turn: 4 } }
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 1000 })
  session.used = 100
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(4)
  let thrown = null
  try {
    await ctx.handlers.get('agent/pre-step')(step, () => {})
  } catch (error) {
    thrown = error
  }
  assert.equal(thrown, null, '缺轮不该把整条对话打红')
})

await check('轮次大纲两个来源都不可信：pre-step 打红（抛错给宿主，不吞、不发请求）', async () => {
  // 轮号在时间上倒退（先 T5 后 T3）：这不是"少了一轮"，是自相矛盾，算不出边界。
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'a' }] },
    { role: 'user', content: [{ type: 'text', text: 'b' }] },
    { role: 'user', content: [{ type: 'text', text: 'c' }] },
  ]
  const nodes = [12, 32, 52]
  const session = fakeSession(nodes, messages)
  session.log = []
  session.log[10] = { type: 'turn/start', data: { turn: 5 } }
  session.log[30] = { type: 'turn/start', data: { turn: 3 } }
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 1000 })
  session.used = 100
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(4)
  let thrown = null
  try {
    await ctx.handlers.get('agent/pre-step')(step, () => {})
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, '必须抛出去，让宿主把它显示成红色错误')
  assert.match(String(thrown.message), /轮次大纲/, '要明说是大纲坏了')
  assert.match(String(thrown.message), /已停用这次对话/, '要说清本对话已停用')
})


// —— 回归用例（判定修复 / 快照失效 / 锁存 / 复位 / 标记去重）──────────────

// 带真实 log 的会话：readZones 在没有 turnOutline 投影时会去 log 里找 turn/start，
// 这正是"宿主每轮第 1 步还没把用户消息写进表层"的那个时序。
function loggedSession(nodes, messages, entries) {
  const session = fakeSession(nodes, messages)
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 1000 })
  session.used = 120
  session.log = []
  for (const [seq, event] of entries) session.log[seq] = event
  session.deriveEventMessage = (event) => (event && event.data) || null
  return session
}

await check('F1 回归：本轮在表层上还没有节点时，pre-step 不许抛错（那是宿主的正常时序）', async () => {
  const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }
  const session = loggedSession([1], [msg], [
    [1, { type: 'user/message', data: msg }],
    [2, { type: 'turn/start', data: { turn: 1 } }],
    [9, { type: 'turn/start', data: { turn: 2 } }],
  ])
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS })
  let nextCalled = false
  // 不 expect 抛错：抛出来这条测试就失败（宿主会吞掉它、整轮不发请求）。
  await ctx.handlers.get('agent/pre-step')(STEP(2), () => {
    nextCalled = true
  })
  assert.equal(nextCalled, true, 'pre-step 必须走到 next()')
})

await check('未闭合压缩事务：pre-step 直接抛红，且一个节点都不写', async () => {
  const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }
  const session = loggedSession([1], [msg], [
    [1, { type: 'user/message', data: msg }],
    [2, { type: 'turn/start', data: { turn: 1 } }],
    [3, { type: 'compaction/start', data: { compactionId: 'c-open', turn: 1 } }],
  ])
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS })
  const before = session.appends.length
  let thrown = null
  try {
    await ctx.handlers.get('agent/pre-step')(STEP(2), () => {})
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, '必须抛出去，让宿主把它显示成红色错误')
  assert.match(String(thrown.message), /没有结束的压缩事务/, '要说清是未闭合的压缩事务')
  assert.match(String(thrown.message), /不要在这条会话里继续发消息/, '要给出停手提示')
  assert.equal(session.appends.length, before, '这一轮一个节点都不许写（写下去只会更难修）')
})

await check('冷 cache 首步也必须先跑未闭合事务护栏，不能把报红拖到第二步', async () => {
  const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }
  const session = loggedSession([1], [msg], [
    [1, { type: 'user/message', data: msg }],
    [2, { type: 'turn/start', data: { turn: 1 } }],
    [3, { type: 'compaction/start', data: { compactionId: 'c-cold-open', turn: 1 } }],
  ])
  const ctx = usageCtx(session, { warm: false })
  apply(ctx, { ...DEFAULTS })
  const before = session.appends.length
  let thrown = null
  try {
    await ctx.handlers.get('agent/pre-step')(STEP(2), () => {})
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, '冷 cache 首步也要抛红')
  assert.match(String(thrown.message), /没有结束的压缩事务/)
  assert.equal(session.appends.length, before, '冷 cache 首步仍不得写节点')
})

await check('未闭合事务但宿主已认领（后面有 session/end-seed）：不报红，照常走', async () => {
  const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }
  const session = loggedSession([1], [msg], [
    [1, { type: 'user/message', data: msg }],
    [2, { type: 'turn/start', data: { turn: 1 } }],
    [3, { type: 'compaction/start', data: { compactionId: 'c-open', turn: 1 } }],
    [4, { type: 'session/end-seed', data: { inherited: true } }],
  ])
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS })
  let nextCalled = false
  // 宿主自己把这种孤儿认领了（orphanCompactions），我们不该再把它报成故障。
  await ctx.handlers.get('agent/pre-step')(STEP(2), () => {
    nextCalled = true
  })
  assert.equal(nextCalled, true, '认领过的孤儿不该拦住这一轮')
})
await check('S2 回归：同一轮里占用明显掉下来（压缩成功）后，不再拿旧快照报区超限', async () => {
  const session = layeredSession(['L1', 'L1'], 300, 900)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75 })
  const t3 = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  // 模拟模型在这一步成功压缩：少一块、占用掉到一半以下。
  session.dropBlock()
  session.used = 400
  session.seq += 1
  const t3b = STEP(3, 2)
  await ctx.handlers.get('agent/pre-step')(t3b, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3b.signal })
  assert.equal(t3b.agent.followups.length, 0, '压完了就不该再发"还超着"的提醒（否则与同一张地图自相矛盾）')
})

await check('S3 回归：到线但区还压不动时也发同一条轮内提醒，不锁存区提醒', async () => {
  const session = layeredSession(['L1'], 400, 900)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75 })
  const t3 = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal })
  // 2026-11-14：到线不再区分压不压得动，统一发轮内提醒。
  assert.equal(t3.agent.followups.length, 0, '到线不叫醒模型开新轮')
  const inline = onlyKind(session, NOTICE_KIND)
  assert.equal(inline.length, 1, '到线提醒要写进表层')
  assert.match(String(inline[0].data.content[0].text), /现在可以压/)
  assert.doesNotMatch(String(inline[0].data.content[0].text), /紧急提示/)
  // 下一轮补到两块、仍然超限：这块区第一次真正可压，必须能报出来。
  session.pushBlock('L1')
  session.used = 920
  session.seq += 1
  const t4 = STEP(4, 1)
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: t4.signal })
  assert.equal(t4.agent.followups.length, 1, '区变得可压后要能报出来（没报过的区不能被提前锁存）')
  assert.match(String(t4.agent.followups[0].content[0].text), /区已超设计容量/)
})

await check('S3b 回归：line 已投递时，不许把当时压不动的区提前锁存', async () => {
  // 构造：L1 两块都超区上限，但"可压那段"只有第一块（小）→ 成本不够地板，l1 不可压；
  // l0 的 T1 可压，所以到线只发 line。下一轮把第一块写大（表层顺序不变）→ l1 可压，
  // zone-l1 必须能报出来（commit 只按 reasons 锁存，不能把当时不可压的区一起写成已报）。
  const t1 = { role: 'user', content: [{ type: 'text', text: 'T1 ' + '甲'.repeat(500) }] }
  const t2 = { role: 'user', content: [{ type: 'text', text: 'T2' }] }
  const t3 = { role: 'user', content: [{ type: 'text', text: 'T3' }] }
  const head1 = '〔L1｜T1–T2｜ev 10–20〕第 1 块\n'
  const b1 = { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: head1 + '乙'.repeat(10) }] }
  const b2 = { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔L1｜T1–T2｜ev 21–30〕第 2 块\n' + '丙'.repeat(300) }] }
  const nodes = [2, 3, 4, 6, 8]
  const messages = [b1, b2, t1, t2, t3]
  const session = loggedSession(nodes, messages, [
    [1, { type: 'turn/start', data: { turn: 1 } }],
    [2, { type: 'user/message', data: b1 }],
    [3, { type: 'user/message', data: b2 }],
    [4, { type: 'user/message', data: t1 }],
    [5, { type: 'turn/start', data: { turn: 2 } }],
    [6, { type: 'user/message', data: t2 }],
    [7, { type: 'turn/start', data: { turn: 3 } }],
    [8, { type: 'user/message', data: t3 }],
    [9, { type: 'turn/start', data: { turn: 4 } }],
  ])
  session.used = 900
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75 })
  const t4 = STEP(4, 1)
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: t4.signal })
  const lineNotices = onlyKind(session, NOTICE_KIND)
  assert.equal(lineNotices.length, 1, 'l0 可压，到线要发内联提醒')
  assert.equal(t4.agent.followups.length, 0, '到线不 followup')
  assert.doesNotMatch(String(lineNotices[0].data.content[0].text), /区已超设计容量/, 'l1 还压不动，这一轮不该报区超限')
  // 下一轮：把第一块写大（不改表层顺序），并让"用户开口"解除叫醒闸门；l1 变可压。
  b1.content[0].text = head1 + '乙'.repeat(300)
  session.log[10] = { type: 'turn/start', data: { turn: 5 } }
  session.used = 920
  session.seq += 1
  const t5 = STEP(5, 1, { agent: t4.agent, messages: [{ role: 'user', source: { kind: 'user' }, content: [] }] })
  await ctx.handlers.get('agent/pre-step')(t5, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t5.signal })
  assert.equal(t4.agent.followups.length, 1, 'L1 变得可压后要报 zone-l1')
  assert.match(String(t4.agent.followups[0].content[0].text), /L1 区已超设计容量/)
})

await check('G3 回归：掉到线下时到线指示灯复位，再越线要重新报', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, triggerPct: 0.75 })
  const t3 = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal })
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '第一次越线要报')
  // 第 4 轮占用掉到线下：灯要复位。
  session.used = 400
  session.seq += 1
  const t4 = STEP(4, 1)
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 4, signal: t4.signal })
  // 第 5 轮又涨回线上：这是一次新的"越线"，必须能再报。
  session.used = 3600
  session.seq += 1
  const t5 = STEP(5, 1)
  await ctx.handlers.get('agent/pre-step')(t5, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t5.signal })
  assert.equal(onlyKind(session, NOTICE_KIND).length, 2, '掉下去又越上来，要当成一次新的越线')
})

await check('标记重载去重：上一轮收尾写好的「下一轮 T3」还在表层上，本轮不再补一条', async () => {
  const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第 2 轮的话' }] }
  const marker = {
    role: 'user',
    source: { kind: MARKER_KIND },
    content: [{ type: 'text', text: '〔轮次标记〕下一轮 T3' }],
  }
  const session = loggedSession([1, 2], [userMsg, marker], [
    [1, { type: 'user/message', data: userMsg }],
    [2, { type: 'user/message', data: marker }],
    [3, { type: 'turn/start', data: { turn: 2 } }],
    [4, { type: 'turn/start', data: { turn: 3 } }],
  ])
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS })
  await ctx.handlers.get('agent/pre-step')(STEP(3, 1), () => {})
  assert.equal(onlyKind(session, MARKER_KIND).length, 0, '已经有「下一轮 T3」了，不许再写一条重复的')
})


// —— 用户要求：配置硬错误 + 每步只扫一次表层 ────────────────────

await check('keepTurns 配成 0：配置层兜底取 1，pre-step 不再报红停轮', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  // 用户 2026-11-05 定：面板拦正常输入，插件侧兜底取 1——不再每轮抛红把对话打死。
  apply(ctx, { ...DEFAULTS, keepTurns: 0 })
  let threw = null
  try {
    await ctx.handlers.get('agent/pre-step')(STEP(3), () => {})
  } catch (error) {
    threw = error
  }
  assert.equal(threw, null, 'keepTurns 0 由配置层取 1，不该再抛给宿主')
})

await check('每步只扫一遍表层（三个用途共用同一份，不再各扫一遍）', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  let scans = 0
  const inner = ctx.get
  ctx.get = (name) => {
    if (name === 'sessionProjections') scans += 1
    return inner(name)
  }
  apply(ctx, { ...DEFAULTS })
  await ctx.handlers.get('agent/pre-step')(STEP(3, 1), () => {})
  const firstStep = scans
  await ctx.handlers.get('agent/pre-step')(STEP(3, 2), () => {})
  const bothSteps = scans
  // helper 先走 ctx.get（宿主约定），取不到才读直接属性；这个夹具的 ctx.get
  // 计数因此至少为 1，且每步最多 1 次。若 helper 退化成每步多次取服务，这条会红。
  assert.ok(firstStep >= 1, '至少要经 ctx.get 取一次投影服务（不然计数守卫恒真）')
  assert.ok(firstStep <= 1, '一步最多扫一次，实际 ' + firstStep + ' 次')
  assert.ok(bothSteps - firstStep <= 1, '第二步也最多一次，实际多了 ' + (bothSteps - firstStep) + ' 次')
})

// 超窗口（设计约束）：宿主自带压缩默认开着，它会在同一次失败上
// 自己救一次并 retry。第一次就宣布"没救"是假话，所以第一次只给中性提示、不动自动续作；
// 连着第二次还超，才认死并缴械。
await check('超窗口：第一次只给中性提示、不动自动续作；连着第二次才缴械', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  let disarmed = 0
  const inner = ctx.get
  ctx.get = (name) => (name === 'goals' ? { disarm: () => { disarmed += 1 } } : inner(name))
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-finish')
  const agent = { id: 'a1' }
  const payload = { agent, turn: 5, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
  await handler(payload, () => {})
  assert.equal(disarmed, 0, '第一次不许缴自动续作')
  const first = onlyKind(session, NOTICE_KIND)
  assert.equal(first.length, 1, '第一次要给一条提示')
  const firstText = String(first[0].data.content[0].text)
  assert.match(firstText, /如果下一轮恢复正常/, '第一次的提示必须说明"可能自愈"')
  assert.doesNotMatch(firstText, /不会自动重试/, '第一次不能说"没救"')
  // 同一轮重试三次：只说不数，不能把一轮的重试当成"连着两轮"
  await handler(payload, () => {})
  await handler(payload, () => {})
  await handler(payload, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '同一轮重试不许刷屏，也不许升级')
  assert.equal(disarmed, 0, '同一轮重试好几次仍然不缴')
  // 下一轮还超：这才算"连着第二次"
  await handler({ agent, turn: 6, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }, () => {})
  assert.equal(disarmed, 1, '连着第二次才缴自动续作')
  const all = onlyKind(session, NOTICE_KIND)
  assert.equal(all.length, 2, '第二次要给"真的压不动"的提示')
  assert.match(String(all[1].data.content[0].text), /连着两轮都超出窗口/)
})

// 0.2.2-rc.4 新增 CONTENT_REFUSED（模型拒绝回答），它和超窗口是两种完全不同的失败。
// 插件只对 CONTEXT_WINDOW_EXCEEDED 给提示/缴自动续作；别的 code 必须原样 next，不能误报超窗。
await check('0.2.2-rc.4：CONTENT_REFUSED 原样 next，不触发超窗提示', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-finish')
  let nextCalls = 0
  await handler(
    { agent: { id: 'a1' }, turn: 5, reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: 'DeepSeek refused' } } },
    () => { nextCalls += 1 },
  )
  assert.equal(nextCalls, 1, '非超窗错误要让宿主继续处理')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '不许把 CONTENT_REFUSED 当超窗提示')
})

// 0.4.0-alpha.1 把 request-error 换成 request-finish：成功、max-tokens、取消都不是超窗失败。
await check('0.4.0-alpha.1：request-finish 的成功/max-tokens/取消不触发超窗提示', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-finish')
  let nextCalls = 0
  const next = () => { nextCalls += 1 }
  const agent = { id: 'a1' }
  for (const reason of [
    { kind: 'stop' },
    { kind: 'tool-calls' },
    { kind: 'max-tokens', maxTokens: 1024 },
  ]) {
    await handler({ agent, turn: 5, reason }, next)
  }
  const aborted = new AbortController()
  aborted.abort()
  await handler({ agent, turn: 5, signal: aborted.signal, reason: { kind: 'aborted', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }, next)
  assert.equal(nextCalls, 4, '非超窗/已取消的 request-finish 必须原样 next')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '成功、max-tokens 和取消都不许写超窗提示')
})

// request-finish 的 aborted 失败也可能带 CONTEXT_WINDOW_EXCEEDED；只要 signal 没取消，仍按超窗计数。
await check('0.4.0-alpha.1：request-finish 的 aborted 失败仍按 CONTEXT_WINDOW_EXCEEDED 计数', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-finish')
  let nextCalls = 0
  await handler(
    { agent: { id: 'a1' }, turn: 5, signal: new AbortController().signal, reason: { kind: 'aborted', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } },
    () => { nextCalls += 1 },
  )
  assert.equal(nextCalls, 1, '仍要调用 next')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '未取消的 aborted 超窗仍要给第一次提示')
})

// B2：冷 mode 探测是 await 的，等它回来时 signal 可能已经 abort（用户取消）。
// 旧实现把归一化载荷里的 signal 丢了，也没有在 await 后再次确认，取消后的轮仍落一条持久的超窗提示。
await check('取消竞态：冷 mode 探测 await 期间 abort，不再写超窗提示（仍 next 一次）', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session, { warm: false })
  const prompt = ctx.get('systemPrompt')
  let release
  prompt.assemble = () => new Promise((resolve) => { release = resolve })
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-finish')
  const ac = new AbortController()
  let nextCalls = 0
  const pending = handler(
    { agent: { id: 'a1' }, turn: 5, signal: ac.signal, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } },
    () => { nextCalls += 1 },
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(typeof release, 'function', '冷 mode 探测必须已经 await 在 assemble 上')
  ac.abort()
  release({ tools: [{ name: 'compress' }, { name: 'context_map' }, { name: 'session_event_read' }], sections: [{ name: 'ebbing-context' }] })
  await pending
  assert.equal(nextCalls, 1, 'cancel 后仍必须只 next 一次')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, 'abort 后不得写超窗提示')
})

await check('取消竞态（旧宿主 request-error）：signal 同样透传，await 后 abort 不写超窗提示', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session, { warm: false })
  const prompt = ctx.get('systemPrompt')
  let release
  prompt.assemble = () => new Promise((resolve) => { release = resolve })
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-error')
  const ac = new AbortController()
  let nextCalls = 0
  const pending = handler(
    { agent: { id: 'a1' }, turn: 5, signal: ac.signal, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } },
    () => { nextCalls += 1 },
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(typeof release, 'function', '冷 mode 探测必须已经 await 在 assemble 上')
  ac.abort()
  release({ tools: [{ name: 'compress' }, { name: 'context_map' }, { name: 'session_event_read' }], sections: [{ name: 'ebbing-context' }] })
  await pending
  assert.equal(nextCalls, 1, '旧事件 cancel 后仍必须只 next 一次')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '旧事件 abort 后同样不得写超窗提示')
})

// 旧宿主仍派 request-error；新事件加入后不能把旧事件兼容删掉。
await check('旧宿主 agent/request-error 仍兼容：超窗提示与 next 都保留', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-error')
  let nextCalls = 0
  await handler({ agent: { id: 'a1' }, turn: 5, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, () => { nextCalls += 1 })
  assert.equal(nextCalls, 1, '旧事件仍要 next')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '旧事件仍要给超窗提示')
})

await check('请求失败适配器按运行版本分派：0.4 只接 request-finish，其余版本保守桥接两代', async () => {
  const make = (profileContext, session = usageSession(100)) => {
    const ctx = usageCtx(session)
    const inner = ctx.get
    ctx.get = (name) => (name === 'profileContext' ? profileContext : inner(name))
    apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
    return ctx
  }
  const modernSession = usageSession(100)
  const modern = make({ runtimeVersion: '0.4.0-alpha.1' }, modernSession)
  assert.equal(typeof modern.handlers.get('agent/request-finish'), 'function')
  assert.equal(modern.handlers.get('agent/request-error'), undefined, '已知 0.4 宿主不能挂旧事件')
  let nextCalls = 0
  await modern.handlers.get('agent/request-finish')(
    { agent: { id: 'a1' }, turn: 5, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } },
    () => { nextCalls += 1 },
  )
  assert.equal(nextCalls, 1, '0.4 新事件必须继续 next')
  assert.equal(onlyKind(modernSession, NOTICE_KIND).length, 1, '0.4 分派后的处理器必须真的写超窗提示')
  await modern.handlers.get('agent/request-finish')(
    { agent: { id: 'a1' }, turn: 6, reason: { kind: 'stop' } },
    () => { nextCalls += 1 },
  )
  assert.equal(nextCalls, 2, '成功收尾也必须继续 next')
  assert.equal(onlyKind(modernSession, NOTICE_KIND).length, 1, '成功收尾不写提示')
  for (const version of ['0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1', '0.4.1-alpha.2']) {
    const versioned = make({ runtimeVersion: version })
    assert.equal(typeof versioned.handlers.get('agent/request-finish'), 'function', `${version} 应走 request-finish`)
    assert.equal(versioned.handlers.get('agent/request-error'), undefined, `${version} 仍属已核对的 0.4.x 新事件代际`)
  }
  const old = make({ runtimeVersion: '0.3.0-rc.5' })
  assert.equal(typeof old.handlers.get('agent/request-error'), 'function')
  assert.equal(typeof old.handlers.get('agent/request-finish'), 'function', '0.3.x 即使带 runtimeVersion 也必须桥接，不能把两代协议按次版本号猜死')
  const oldWithoutVersion = make({})
  assert.equal(typeof oldWithoutVersion.handlers.get('agent/request-error'), 'function')
  assert.equal(typeof oldWithoutVersion.handlers.get('agent/request-finish'), 'function', '真实旧宿主有 profileContext 无 runtimeVersion → 保守桥接')
  const prefixed = make({ runtimeVersion: 'v0.4.0-alpha.1' })
  assert.equal(typeof prefixed.handlers.get('agent/request-finish'), 'function', '带 v 前缀的合法 semver 仍识别为 0.4')
  assert.equal(prefixed.handlers.get('agent/request-error'), undefined)
  const unknown = make(undefined)
  assert.equal(typeof unknown.handlers.get('agent/request-error'), 'function')
  assert.equal(typeof unknown.handlers.get('agent/request-finish'), 'function', '拿不到版本时保守桥接两代')
  for (const bad of ['garbage', '', '0.04.0', '0.4.00', '0.4.0-01']) {
    const invalid = make({ runtimeVersion: bad })
    assert.equal(typeof invalid.handlers.get('agent/request-error'), 'function', `非法版本 ${JSON.stringify(bad)} 仍桥接旧事件`)
    assert.equal(typeof invalid.handlers.get('agent/request-finish'), 'function', `非法版本 ${JSON.stringify(bad)} 仍桥接新事件`)
  }
  for (const future of ['0.5.0', '1.0.0']) {
    const unknownFuture = make({ runtimeVersion: future })
    assert.equal(typeof unknownFuture.handlers.get('agent/request-error'), 'function', `尚未核对的新版本 ${future} 保守桥接旧事件`)
    assert.equal(typeof unknownFuture.handlers.get('agent/request-finish'), 'function', `尚未核对的新版本 ${future} 保守桥接新事件`)
  }
  const sameLine = make({ runtimeVersion: '0.4.1' })
  assert.equal(typeof sameLine.handlers.get('agent/request-finish'), 'function', '0.4.x 同代宿主走新事件')
  assert.equal(sameLine.handlers.get('agent/request-error'), undefined)
})

await check('旧事件非超窗/取消/缺字段仍补探且不误报；旧日志键保持 request-error*', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session, { warm: false })
  const inner = ctx.get
  const prompt = inner('systemPrompt')
  const originalAssemble = prompt.assemble
  let probes = 0
  prompt.assemble = async function (...args) {
    probes += 1
    return originalAssemble.apply(this, args)
  }
  ctx.get = (name) => (name === 'profileContext' ? { runtimeVersion: '0.3.0-rc.5' } : inner(name))
  // 隔离 apply() 内的 live-agent 补探：否则探测发生在进入 handler 之前，
  // “handler 收到旧事件后补探”的断言会被启动补探提前满足（恒真）。
  ctx.agents.list = () => []
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  assert.equal(probes, 0, '启动时没有 live agent，探测只能由旧事件 handler 触发')
  const handler = ctx.handlers.get('agent/request-error')
  assert.equal(typeof handler, 'function')
  assert.equal(typeof ctx.handlers.get('agent/request-finish'), 'function', '0.3.x 版本值只作记录；实际仍走桥接两代')
  let nextCalls = 0
  const next = () => { nextCalls += 1 }
  await handler({ agent: { id: 'legacy-1' }, turn: 5, failure: { code: 'CONTENT_REFUSED' } }, next)
  assert.equal(probes, 1, '旧事件收到非超窗失败也要先补探零痕迹 mode（冷 cache 行为不变）')
  assert.equal(nextCalls, 1)
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '非超窗失败不写提示')
  const aborted = new AbortController()
  aborted.abort()
  await handler({ agent: { id: 'legacy-2' }, turn: 5, signal: aborted.signal, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, next)
  assert.equal(probes, 2, '已取消的旧事件仍先补探（与取消判断之前的旧顺序一致）')
  assert.equal(nextCalls, 2)
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '已取消的旧事件不写提示')
  await handler({ agent: { id: 'legacy-3' }, turn: 5 }, next)
  assert.equal(probes, 3, '缺 failure 的旧事件也先补探')
  assert.equal(nextCalls, 3)
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '缺 failure 的旧事件不写提示')
  await handler({ agent: { id: 'legacy-4' }, turn: 5, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, next)
  assert.equal(probes, 4, '真实超窗也先补探再处理')
  assert.equal(nextCalls, 4)
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '旧事件的真实超窗仍按原行为写一次提示')

  const calls = []
  const handlers = new Map()
  const ctxObj = { on: (event, fn) => { handlers.set(event, fn); return () => {} } }
  const log = (event) => calls.push(event)
  const failing = async () => { throw new Error('adapter callback failed') }
  attachLegacyRequestFailure(ctxObj, failing, log)
  attachFinishRequestFailure(ctxObj, failing, log)
  let hookNext = 0
  const overflowError = { agent: { id: 'a1' }, turn: 1, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }
  await handlers.get('agent/request-error')(overflowError, () => { hookNext += 1 })
  await handlers.get('agent/request-finish')(
    { agent: { id: 'a1' }, turn: 1, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } },
    () => { hookNext += 1 },
  )
  assert.deepEqual(calls, ['request-error-handler', 'request-finish-handler'], '两代适配器异常日志键各自保持原名')
  assert.equal(hookNext, 2, '回调抛错仍各调用一次 next')
})

await check('request-finish 热路径：next 同步抛错也不重复调用 next', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-finish')
  let calls = 0
  await assert.rejects(
    handler({ agent: { id: 'a1' }, turn: 5, reason: { kind: 'stop' } }, () => {
      calls += 1
      throw new Error('inner listener failed')
    }),
    /inner listener failed/,
  )
  assert.equal(calls, 1, 'next 只能调用一次')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0)
})

await check('超窗口：中间成功收尾过一轮，计数清零（重新从"可能自愈"开始）', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  let disarmed = 0
  const inner = ctx.get
  ctx.get = (name) => (name === 'goals' ? { disarm: () => { disarmed += 1 } } : inner(name))
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const handler = ctx.handlers.get('agent/request-finish')
  const agent = wakeAgent()
  await handler({ agent, turn: 5, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: new AbortController().signal, agent }, () => {})
  await handler({ agent, turn: 6, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }, () => {})
  assert.equal(disarmed, 0, '中间成功过一轮，下一次超窗仍算"第一次"')
})

// 静默子代理（notifySubagents=false）收尾时插件早退，但超窗计数必须照样清零——
// 否则它自愈一次之后再超一次，就会被误判成"连着两轮"并缴掉它的自动续作（回归修复）。
await check('超窗口：静默子代理收尾也会清零，不会把两次隔轮超窗算成"连着两轮"', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  let disarmed = 0
  const inner = ctx.get
  const sub = { id: 'sub-1', isSubagent: true, role: 'subagent' }
  ctx.get = (name) => (name === 'goals' ? { disarm: () => { disarmed += 1 } } : inner(name))
  ctx.agents = { requireInitiator: () => sub, get: (id) => (id === 'sub-1' ? sub : null) }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
  const handler = ctx.handlers.get('agent/request-finish')
  await handler({ agent: sub, turn: 5, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }, () => {})
  // 这一轮正常收尾（静默子代理，插件不投递任何东西，但计数要清）
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: new AbortController().signal, agent: sub }, () => {})
  await handler({ agent: sub, turn: 6, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }, () => {})
  assert.equal(disarmed, 0, '中间成功过一轮，下一次超窗仍算"第一次"（静默子代理同样适用）')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 2, 'quiet 子代理仍收到两条请求失败超窗诊断')
})

// —— 0.2.2-rc.2：宿主删掉了 agents.roots()，子代理身份改由持久化会话头给出 ——
// 依据：rc.2 `packages/core/agent/src/index.ts` 删掉 roots()/isOwnedBy() 与运行期 owner；
// `SessionHeader.origin === 'subagent'` / `delegationDepth > 0` 是可持久化的子代理分类
// （header 注释明确说 parentSession 不能用来判子代理）。老宿主退回 roots()。
await check('0.2.2-rc.2：没有 roots() 时按 session.header.origin 认子代理（静默，不写轮次标记）', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-1'
    session.header = { version: 4, id: 'sub-1', createdAt: 0, isSeeded: false, origin: 'subagent', delegationDepth: 1 }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'sub-1' }) } // rc.2：这个服务上没有 roots()
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
    const step = STEP(3, 1)
    step.agent.id = 'sub-1'
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal, agent: step.agent }, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 0, '子代理不该被写轮次标记')
    assert.equal(step.agent.followups.length, 0, '子代理不该被叫醒')
  })
})

await check('0.2.2-rc.2：会话头没有 origin 的顶层会话仍按根处理（不能把子代理判据做成一律静默）', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'a1'
    session.header = { version: 4, id: 'a1', createdAt: 0, isSeeded: false }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'a1' }) }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
    const step = STEP(3, 1)
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 1, '根会话照常写轮次标记')
  })
})

await check('老宿主：没有会话头时仍用 agents.roots() 判子代理', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-legacy'
    const root = { id: 'a1' }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => root, roots: () => [root] }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
    const step = STEP(3, 1)
    step.agent.id = 'sub-legacy'
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 0, '不在 roots() 里的就是子代理')
  })
})

// 载荷里的 agent 不保证带 session（turn-stopping 的融合对象可能只有 id）：
// 拿不到 agent.session 时必须回查 ctx.sessions.get(agent.id)，否则 rc.2 上没有 roots() 会一律当根。
await check('0.2.2-rc.2：payload.agent 只有 id 时用 ctx.sessions.get(id).header 认子代理', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-2'
    session.header = { version: 4, id: 'sub-2', createdAt: 0, isSeeded: false, origin: 'subagent', delegationDepth: 1 }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'sub-2' }) } // rc.2：没有 roots()
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
    const step = STEP(3, 1, { agent: { id: 'sub-2' } }) // 只有 id，没有 .session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal, agent: { id: 'sub-2' } }, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 0, '回查到 header 后仍判子代理')
  })
})

await check('delegationDepth>0（头里没有 origin）仍判子代理，锁住第二分支', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-depth'
    session.header = { version: 4, id: 'sub-depth', createdAt: 0, isSeeded: false, delegationDepth: 1 }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'sub-depth' }) }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
    const step = STEP(3, 1)
    step.agent.id = 'sub-depth'
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 0, 'depth>0 只由 spawn 子代理写入，应静默')
  })
})

await check('rc.1 roots() 存在时运行期根身份优先：以根恢复的子代理会话仍按根（老行为不变）', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-1'
    session.header = { version: 4, id: 'sub-1', createdAt: 0, isSeeded: false, origin: 'subagent' }
    const ctx = usageCtx(session)
    // rc.1 的 roots() 里含它：子代理会话被以根身份恢复（parentAgent 省略），运行期就是用户正在聊的会话
    ctx.agents = { requireInitiator: () => ({ id: 'sub-1' }), roots: () => [{ id: 'sub-1' }] }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
    const step = STEP(3, 1)
    step.agent.id = 'sub-1'
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 1, '运行期根身份优先，主会话不许静默')
  })
})

await check('C5：agents.roots() 返回空数组时继续看会话头（不直接误判根）', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-empty-roots'
    session.header = { version: 4, id: 'sub-empty-roots', createdAt: 0, isSeeded: false, origin: 'subagent' }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'sub-empty-roots' }), roots: () => [] }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
    const step = STEP(3, 1)
    step.agent.id = 'sub-empty-roots'
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 0, 'roots 为空时仍应由 header 认出子代理')
  })
})

await check('header 为空且没有 roots()：按根处理（宁可多标记，不静默主会话）', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'a1'
    session.header = null
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'a1' }) }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
    const step = STEP(3, 1)
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 1, '拿不到判据时按根处理')
  })
})

await check('notifySubagents=true 时子代理照常参与（配置交互语义未变）', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-1'
    session.header = { version: 4, id: 'sub-1', createdAt: 0, isSeeded: false, origin: 'subagent' }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'sub-1' }) }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: true } })
    const step = STEP(3, 1)
    step.agent.id = 'sub-1'
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 1, '配置说参与就要参与')
  })
})

await check('默认配置（notifySubagents 默认 true）下子代理照常参与', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-1'
    session.header = { version: 4, id: 'sub-1', createdAt: 0, isSeeded: false, origin: 'subagent' }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'sub-1' }) }
    apply(ctx, { ...DEFAULTS, reservedTokens: 0 }) // 不覆盖 notice：验证真实默认值
    const step = STEP(3, 1)
    step.agent.id = 'sub-1'
    step.agent.session = session
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 1, '默认参与，不是默认静默')
  })
})

await check('rc.2：header 没有 origin/depth 时读运行期 options.subagentDepth（与宿主 delegationDepthOf 口径一致）', async () => {
  await withScratchHome(async () => {
    const session = usageSession(100)
    session.id = 'sub-opt'
    session.header = { version: 4, id: 'sub-opt', createdAt: 0, isSeeded: false }
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'sub-opt' }) } // rc.2：没有 roots()
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, notifySubagents: false } })
    const step = STEP(3, 1)
    step.agent.id = 'sub-opt'
    step.agent.session = session
    step.agent.options = { subagentDepth: 1 }
    await ctx.handlers.get('agent/pre-step')(step, () => {})
    assert.equal(onlyKind(session, MARKER_KIND).length, 0, '只设运行期 depth 的子代理也要认出来')
  })
})

await check('promptAudience：assemble 只带 scope（agent 对象）时也按子代理身份选文案', async () => {
  const header = { version: 4, id: 'scope-sub', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = { agents: {}, sessions: { get: (id) => (id === 'scope-sub' ? { id, header } : undefined) } }
  assert.equal(promptAudience(ctx, { scope: { id: 'scope-sub' } }), true, 'scope-only 也要判成子代理')
  assert.equal(promptAudience(ctx, { scope: { id: 'scope-root' } }), false, '无子代理 header 的 scope 仍是根')
})

await check('turn-stopping 载荷没带 agent：到线内联已经落地，不依赖收尾载荷', async () => {
  await withScratchHome(async () => {
    const session = lineSession(3600)
    const ctx = usageCtx(session)
    ctx.agents = { requireInitiator: () => ({ id: 'a1' }), roots: () => [{ id: 'a1' }] } // rc.1：roots 非空
    apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, notice: { ...DEFAULTS.notice, growthTokens: 100000, notifySubagents: false } })
    const t3 = STEP(3, 1)
    await ctx.handlers.get('agent/pre-step')(t3, () => {})
    assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '到线在 pre-step 已写内联提醒')
    await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal }, () => {})
    assert.equal(t3.agent.followups.length, 0, '不依赖收尾 agent')
    assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '提醒已经落地')
  })
})

await check('R3 回归：停用会话搜索期间占用掉到线下，指示灯也要复位（否则重新启用后到线提醒永久丢）', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75, notice: { ...DEFAULTS.notice, growthTokens: 100000 } })
  const t3 = STEP(3, 1)
  await ctx.handlers.get('agent/pre-step')(t3, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: t3.signal })
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '第一次越线要报内联')
  // 用户在第二、三轮之间把会话搜索插件关掉，同时占用掉到线下。
  ctx.tools = { resolve() {}, register: () => () => {}, get: () => undefined }
  session.used = 400
  session.seq += 1
  const t4 = STEP(4, 1)
  await ctx.handlers.get('agent/pre-step')(t4, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '没装会话搜索时不许再发')
  // 重新启用，用量再次越线：这一次的到线提醒必须能发出来。
  ctx.tools = { resolve() {}, register: () => () => {}, get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  session.used = 3600
  session.seq += 1
  const t5 = STEP(5, 1)
  await ctx.handlers.get('agent/pre-step')(t5, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 5, signal: t5.signal })
  assert.equal(onlyKind(session, NOTICE_KIND).length, 2, '停用期间掉下线的复位丢了 → 这里就永远不报（回归修复）')
  assert.match(String(onlyKind(session, NOTICE_KIND)[1].data.content[0].text), /上下文/, '发的应该还是到线提醒')
})
await check('没装会话搜索插件：不写提醒（地图、工具与到线 inline 都停用）', async () => {
  const session = usageSession(900)
  const ctx = usageCtx(session)
  ctx.tools = { resolve() {}, register: () => () => {}, get: () => undefined }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(step.agent.followups.length, 0, '没有会话搜索时不该叫醒模型')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '也不许写到线提醒')

  // 压得动分支（C1 原性质）：闸门必须连常规提醒一起挡，不能只挡 inline。
  const s2 = lineSession(3600)
  const ctx2 = usageCtx(s2)
  ctx2.tools = { resolve() {}, register: () => () => {}, get: () => undefined }
  apply(ctx2, LINE_CONFIG)
  const step2 = STEP(3, 1, { agent: wakeAgent() })
  await ctx2.handlers.get('agent/pre-step')(step2, () => {})
  await ctx2.handlers.get('agent/turn-stopping')({ turn: 3, signal: step2.signal }, () => {})
  assert.equal(step2.agent.followups.length, 0, '没装会话搜索时，压得动也不许叫醒（C1）')
  assert.equal(onlyKind(s2, NOTICE_KIND).length, 0, '也不许写提醒')

  // 正向对照（顺序必须在上面两条 0 之后）：同一夹具装上会话搜索 → 必须写一条内联提醒。
  const s3 = lineSession(3600)
  const ctx3 = usageCtx(s3)
  apply(ctx3, LINE_CONFIG)
  const step3 = STEP(3, 1, { agent: wakeAgent() })
  await ctx3.handlers.get('agent/pre-step')(step3, () => {})
  await ctx3.handlers.get('agent/turn-stopping')({ turn: 3, signal: step3.signal }, () => {})
  assert.equal(onlyKind(s3, NOTICE_KIND).length, 1, '对照：装了会话搜索才提醒；这里若变 0，上面两条 0 就是假绿')
  assert.equal(step3.agent.followups.length, 0, '提醒走内联，不走 followup')
})

await check('alpha.3 tools.get 无 root 抛错：按没装会话搜索处理，compress 返回停用回执', async () => {
  const session = usageSession(900)
  const ctx = usageCtx(session)
  const registered = []
  ctx.tools = {
    resolve() {}, register: (tool) => (registered.push(tool), () => {}),
    get: () => { throw new Error('ToolRegistryUnavailableError') },
  }
  apply(ctx, { ...DEFAULTS, reservedTokens: 0 })
  const step = STEP(3)
  await assert.doesNotReject(
    () => ctx.handlers.get('agent/pre-step')(step, () => {}),
    'tools.get 抛错不能把 pre-step 打断',
  )
  assert.equal(step.agent.followups.length, 0, '没有可用 root 时按会话搜索不可用处理，不叫醒')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '也不许写到线提醒')

  // 真正区分新旧代码：旧代码在 compress.execute 内抛错，回执不带「会话搜索」；
  // 新代码 missingSessionQuery 先返回停用文案。只钉 pre-step 不 reject 会被外层
  // try/catch 吸收，负向验证仍是绿的。
  const agent = wakeAgent()
  agent.session = session
  const tool = registered.find((t) => t.name === 'compress')
  const res = await tool.execute({}, { agent, callId: 'no-root-call' })
  assert.match(String(res.text), /会话搜索/, 'compress 回执要说明会话搜索停用，而不是抛 registry 错误')
})

await check('读不到表层：不抛异常、留可见说明（不装作可压）', async () => {
  const session = lineSession(3600)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, triggerPct: 0.75 })
  Object.defineProperty(session, 'surface', {
    configurable: true,
    get() {
      throw new Error('surface boom')
    },
  })
  const t3 = STEP(3, 1)
  // 用户 2026-11-05 改判：表层读不出来**不再停对话**——旧做法在用户消息已被 claim 之后抛错，
  // 持续故障时每轮都会吞掉一条用户消息。现在是降级：本轮不叫醒、四级判据全 false、留一条可见说明，
  // 工具调用仍照常把硬错回给模型。
  let threw = null
  try {
    await ctx.handlers.get('agent/pre-step')(t3, () => {})
  } catch (error) {
    threw = error
  }
  assert.equal(threw, null, '不该再抛给宿主')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '读不出表层时要留一条可见说明')
  assert.match(String(onlyKind(session, NOTICE_KIND)[0].data.content[0].text), /读不出会话表层/, '说明原因')
  // 读不出表层时仍会写一条“读不出会话表层”的提示：append 本身不依赖 surface 投影，
  // 真正保证的是“不吞消息、不装作可压”；下一轮继续也不许抛。
  session.seq += 1
  let threwAgain = null
  try {
    await ctx.handlers.get('agent/pre-step')(STEP(4, 1), () => {})
  } catch (error) {
    threwAgain = error
  }
  assert.equal(threwAgain, null, '第二轮也不许抛（持续故障不能每轮吞消息）')
})

await check('回执单位：原文区数「条消息」、区块数「个块」（改坏了测试要红）', async () => {
  const lines = describeResults([
    { key: 'l0', title: 'A', shadowedCount: 7, savedTokens: 120 },
    { key: 'l1', title: 'B', shadowedCount: 3, savedTokens: 90 },
  ])
  assert.equal(lines.length, 2)
  assert.match(lines[0], /l0 成功：A（7 条消息 -> 省 120 token）/)
  assert.match(lines[1], /l1 成功：B（3 个块 -> 省 90 token）/)
})

await check('成功回执：睡醒轮首行先结束、尾行再收手；所有场景都只给一行占用、不给完整地图', async () => {
  const summary = '上下文 192,000 token（宿主口径）/ 自估 150,000（24.4%）'
  const lines = receiptLines(
    [{ key: 'l0', title: 'A', shadowedCount: 7, savedTokens: 120 }],
    { stopFirst: true, summaryText: summary, continueLine: false },
  )
  assert.equal(lines[0], RECEIPT_WAKE_TOP_LINE)
  assert.match(lines[0], /请结束本压缩专用轮/)
  assert.equal(lines[lines.length - 1], RECEIPT_STOP_LINE)
  assert.match(lines[lines.length - 1], /不要再压第二次/)
  assert.equal(lines[lines.length - 2], summary)
  assert.match(lines[1], /l0 成功：A（7 条消息 -> 省 120 token）/)
  assert.ok(!lines.some((line) => line.includes('地图第一行')), 'root-wake 成功回执不能带完整地图')
  // 普通场景同样只给「结果 → 一行占用 → 继续/收手」，不因为 continueLine 就把地图塞回来。
  const normal = receiptLines(
    [{ key: 'l0', title: 'A', shadowedCount: 7, savedTokens: 120 }],
    { summaryText: summary, continueLine: true },
  )
  assert.equal(normal[normal.length - 2], summary, '普通成功回执也只给占用概况')
  assert.equal(normal[normal.length - 1], RECEIPT_CONTINUE_LINE)
  assert.ok(!normal.some((line) => line.includes('地图第一行')), '普通成功回执也不能带完整地图')
})

await check('到线/子代理回执：压完继续任务，只给一行占用、不要求收手', async () => {
  const lines = receiptLines(
    [{ key: 'l0', title: 'A', shadowedCount: 7, savedTokens: 120 }],
    { summaryText: '上下文 192,000 token（宿主口径）/ 自估 150,000（24.4%）', continueLine: true },
  )
  assert.equal(lines[lines.length - 1], RECEIPT_CONTINUE_LINE)
  assert.match(RECEIPT_CONTINUE_LINE, /继续当前任务/)
  assert.doesNotMatch(RECEIPT_CONTINUE_LINE, /本轮压缩已经完成，请在本轮不要继续压缩/)
  assert.ok(!lines.some((line) => line.includes('可压位置') || line.includes('压缩须知')))
})

await check('B3 回归：关掉会话搜索时，系统提示不再承诺「按事件号能查回来」', async () => {
  const session = usageSession(120)
  const ctx = usageCtx(session)
  const captured = []
  ctx.get = (name) => (name === 'systemPrompt' ? capturePrompt(captured) : name === 'commands' ? { register: () => () => {} } : undefined)
  apply(ctx, { ...DEFAULTS, requireSessionQuery: false })
  await warmAgent(ctx)
  const text = captured.map((t) => (typeof t === 'function' ? t({ agent: { id: 'a1' } }) : t)).join('')
  const legacy = captured.map((t) => (typeof t === 'function' ? t({ agent: { id: 'a1' } }) : t)).join('')
  assert.equal(legacy, text, '旧宿主的 context.agent 路径仍要能得到同一份根提示')
  assert.match(text, /若装了会话搜索/, '要说清能不能查回来取决于装没装，不能无条件承诺')
  assert.doesNotMatch(text, /按事件号能查回来。/, '不能把一定查得回来说死')
  assert.doesNotMatch(text, /compress 与 context_map 会直接停用/, '开关关掉时不会停用，别这么说')
  assert.match(text, /不是把摘要写短的理由/, '关会话搜索那支也要钉住同一句')
  assert.doesNotMatch(text, /摘要写短没关系/, '旧许可句不能回来')
})

await check('子代理系统提示：说轮内提醒，不再说“收尾叫醒”', async () => {
  const session = usageSession(100)
  session.id = 'sub-prompt'
  session.header = { version: 4, id: 'sub-prompt', createdAt: 0, isSeeded: false, origin: 'subagent' }
  const ctx = usageCtx(session)
  ctx.agents = { requireInitiator: () => ({ id: 'sub-prompt' }) }
  const captured = []
  ctx.get = (name) => (name === 'systemPrompt' ? capturePrompt(captured) : name === 'commands' ? { register: () => () => {} } : undefined)
  apply(ctx, { ...DEFAULTS })
  await warmAgent(ctx, 'sub-prompt')
  const text = captured.map((t) => (typeof t === 'function' ? t({ session }) : t)).join('')
  assert.match(text, /每轮开头/, '子代理提示要说轮首/轮内')
  assert.match(text, /不会在轮后另开压缩轮/, '要明确不再轮后开压缩轮')
  assert.doesNotMatch(text, /一轮收尾把你叫醒一次/, '子代理不能再说收尾叫醒')
})

await check('B3 对照：默认开着时仍然明确点名 session_event_read 并说明停用规则', async () => {
  const session = usageSession(120)
  const ctx = usageCtx(session)
  const captured = []
  ctx.get = (name) => (name === 'systemPrompt' ? capturePrompt(captured) : name === 'commands' ? { register: () => () => {} } : undefined)
  apply(ctx, { ...DEFAULTS })
  await warmAgent(ctx)
  const text = captured.map((t) => (typeof t === 'function' ? t({ agent: { id: 'a1' } }) : t)).join('')
  assert.match(text, /session_event_read/, '默认情况下要告诉模型用哪个工具取回')
  assert.match(text, /会直接停用/, '没装会话搜索时会停用，这句要保留')
  assert.match(text, /按当次提醒和地图的说明继续或收手/, 'root 提示不能与 followup 收手句对撞')
  assert.match(text, /不是把摘要写短的理由/, '原文可取回不能当写短摘要的借口')
  assert.doesNotMatch(text, /摘要写短没关系/, '旧许可句不能回来')
  assert.doesNotMatch(text, /聊天回执/, '不额外加回执格式示例')
  assert.doesNotMatch(text, /填表顺序按/, 'F3：填表顺序只在 compress 的说明里写一份，系统提示不再重复')
  assert.doesNotMatch(text, /必须同批一起给/, 'F3：级联规矩也只在说明里写一份')
})

await check('系统提示的 to 半句：l0 是轮号、l1/l2 是块序号（改文案要红）', async () => {
  const session = usageSession(120)
  const ctx = usageCtx(session)
  const captured = []
  ctx.get = (name) => (name === 'systemPrompt' ? capturePrompt(captured) : name === 'commands' ? { register: () => () => {} } : undefined)
  apply(ctx, { ...DEFAULTS })
  await warmAgent(ctx)
  const text = captured.map((t) => (typeof t === 'function' ? t({ agent: { id: 'a1' } }) : t)).join('')
  assert.match(text, /压缩时 to 的轮号照〔轮次标记〕认；l1\/l2 的 to 是块序号，不是轮号/, '问题 1 依赖这句提示')
  assert.doesNotMatch(text, /压缩时写 to 就照它认轮号/, '旧句不能回来')
})

await check('compress 描述开头形状 + schema 顺序：to 在层对象里、l3 不写 to', async () => {
  const session = usageSession(120)
  const ctx = usageCtx(session)
  const registered = []
  ctx.tools = { resolve() {}, register: (tool) => (registered.push(tool), () => {}), get: (name) => (name === 'session_event_read' || name === 'session_event_search' ? {} : undefined) }
  apply(ctx, { ...DEFAULTS })
  const compress = registered.find((tool) => tool.name === 'compress')
  assert.ok(compress, 'compress 工具要注册')
  const desc = compress.description
  assert.match(desc, /^把旧对话折成更短的摘要。参数形状：/, '描述第一句就写形状')
  assert.match(desc, /\{"l0":\{"to":"T…","title":"…","summary":"…"\}\}/, 'l0 的单层形状要带 to')
  assert.match(desc, /\{"l3":\{…\},"l1":\{…\},"l0":\{…\}\}/, '多层形状要并排放在最外层')
  assert.match(desc, /to 写在层对象里，最外层不放任何东西/, '明确 to 不是顶层字段')
  assert.match(desc, /每个对象里是 to（l3 除外）、title、summary/, 'l3 不写 to 不能与“三个字段”自相矛盾')
  assert.match(desc, /每一层的 to 只写一个锚点/, 'to 只写一个锚点的范围是每一层')
  assert.match(desc, /占位符/, '明确示例里的号是占位符')
  assert.doesNotMatch(desc, /"to":"T?\d/, '形状示例里 to 不许出现具体号')
  assert.doesNotMatch(desc, /填表语法示例/, '旧的示例段已并入形状句')

  // 参数顺序：to 必须是第一个属性（模型按 schema 顺序生成，to 放最后时漏写率最高）。
  const schemaKeys = (key) => Object.keys(compress.parameters.properties[key].properties)
  for (const key of ['l0', 'l1', 'l2']) {
    assert.deepEqual(schemaKeys(key), ['to', 'title', 'summary'], `${key} 的 to 要排在属性第一位`)
  }
  assert.deepEqual(schemaKeys('l3'), ['title', 'summary'], 'l3 不写 to')

  assert.match(desc, /l0 的 to 写 T 号，l1\/l2 写序号，l3 不写 to/, '占位符含义要说全')
  const toolText = desc + JSON.stringify(compress.parameters)
  assert.doesNotMatch(toolText, /\d+\s*%\s*[–-]\s*\d+\s*%/, '不给摘要写长度比例')
  assert.doesNotMatch(toolText, /\d{3,5}\s*[–-]\s*\d{3,5}\s*(字|token)/, '不给摘要写死字数/token 区间')
  assert.doesNotMatch(toolText, /\d+\s*字/, '不写死“多少字”')
  assert.doesNotMatch(toolText, /至少[^\n]{0,12}理由/, '不许回到“至少一条理由”')
  assert.doesNotMatch('至少要给 l3 / l2 / l1 / l0 里的一个键', /至少[^\n]{0,12}理由/, '合法的“至少要给”不能被误伤')
  assert.doesNotMatch(desc, /不要只写四行结论/, '不再加这句话')

  const summary = compress.parameters.properties.l3.properties.summary.description
  const l0Summary = compress.parameters.properties.l0.properties.summary.description
  assert.match(summary, /每个决定留下理由/, '证据保留规则要留下')
  assert.match(summary, /按这四行写/, '四行骨架要在')
  assert.match(summary, /原文很少或信息确实不足时可以短/, '原文很少时可以短这句要保留')
  assert.match(summary, /四行是结构，不是长度上限/, '四行不是长度上限这句要保留')
  assert.doesNotMatch(summary, /至少[^\n]{0,12}理由/, '不许回到“至少一条理由”')

  // 2026-11-18 摘要质量改动（评审 + 用户拍板）：
  // ① 摘要要承载重要结论、确认的事实、讨论结果与来龙去脉；
  // ② 运行结论先给结果，过程性记录挪位但不删；归属类事实保留；
  // ③ 时间边界：旧块不写压缩时的现状；
  // ④ 合并旧摘要块时不能只并标题；
  // ⑤ 领域通用：不写“改了什么文件/跑了什么命令/agent 名/回归修复轮次/提交号”这类模板；
  // ⑥ 明确禁止“写完自查/重写”类措辞，避免模型以为要二次压缩。
  assert.match(summary, /重要结论/, '要明确要求重要结论')
  assert.match(summary, /确认的事实/, '要明确要求确认的事实')
  assert.match(summary, /讨论后定下的方案/, '要明确要求讨论结果')
  assert.match(summary, /被否决的方案/, '要明确要求被否决的方案及原因')
  assert.match(summary, /还悬着什么/, '要留未决问题的位置')
  assert.match(summary, /来龙去脉/, '要明确要求来龙去脉')
  assert.match(summary, /路径、地址或其它能照它找回来的标识写全/, '附件/产出要能找回')
  assert.match(summary, /谁给的/, '归属类事实不能被过程性规则一刀切删掉')
  assert.match(summary, /压缩时才看到的现状不属于旧块的结论/, '时间边界要写进提示词')
  assert.match(summary, /不能只并标题/, '合并旧块不能只抄标题')
  assert.match(summary, /不能只写“已完成\/已通过”/, '要防止空泛结论')
  assert.doesNotMatch(summary, /改了什么文件|跑了什么命令|agent 名|回归修复轮次|提交号/, '摘要规则不能绑定编程/代理流程模板')
  assert.doesNotMatch(summary, /自查|逐项检查|写完.*检查|再写一版|重写一遍/, '不许让模型以为要写两遍/二次检查')
  assert.match(l0Summary, /同 l3 的 summary 规则：四行——/, '一行引用要指得回 l3')
  assert.match(l0Summary, /删过程流水但保留决策依据、失败原因与关键数据/, '一行引用口径要与 l3 一致')
  assert.match(l0Summary, /运行结论（结果、重要结论与定案依据；附件写全路径或地址）/, '一行引用要同步新的运行结论口径')
})

// 2026-11-12 用户 E 待办：占用达到总长线（triggerPct）时，pre-step 的"压得动"判据也必须
// 按运行时 keepTurns=0 算；否则地图说能压、提醒却仍按保护范围判"压不动"。
await check('E：占用达到总长线时 pre-step 按 keepTurns=0 判可压，降回线下恢复', async () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'T1 的问题 ' + '原'.repeat(500) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T1 的回答 ' + '答'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'T2 的问题 ' + '原'.repeat(500) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T2 的回答 ' + '答'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'T3 当前轮' }] },
  ]
  const session = fakeSession([5, 10, 11, 20, 21, 30], messages)
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 10000 })
  session.requestHeader = () => ({ config: { maxTokens: 0 } })
  const projections = { stateOf: () => ({ turns: [{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }] }) }
  const ctx = usageCtx(session)
  const baseGet = ctx.get.bind(ctx)
  ctx.get = (name) => (name === 'sessionProjections' ? projections : baseGet(name))
  ctx.sessionProjections = projections
  // 总长线 = 75%；未到线时 keepTurns=2 仍保护最近两轮，到线后运行时按 0。
  const cfg = { ...DEFAULTS, reservedTokens: 0, keepTurns: 2, triggerPct: 0.75 }

  session.used = 7400 // 74% 未到线，仍按 keepTurns=2 保护
  const underStep = STEP(3)
  apply(ctx, cfg)
  await ctx.handlers.get('agent/pre-step')(underStep, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: underStep.signal }, () => {})
  assert.equal(underStep.agent.followups.length, 0, '未到线时 keepTurns=2 仍保护最近两轮，l0 压不动，不该叫醒')
  assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '未到线，不该写提醒')

  const overSession = fakeSession([5, 10, 11, 20, 21, 30], messages)
  overSession.seq = 1
  overSession.requestContext = () => ({ contextWindow: 10000 })
  overSession.requestHeader = () => ({ config: { maxTokens: 0 } })
  overSession.used = 8000 // 到达 75% 总长线，keepTurns 运行时降 0
  const overStep = STEP(4)
  const ctx2 = usageCtx(overSession)
  const baseGet2 = ctx2.get.bind(ctx2)
  ctx2.get = (name) => (name === 'sessionProjections' ? projections : baseGet2(name))
  ctx2.sessionProjections = projections
  apply(ctx2, cfg)
  await ctx2.handlers.get('agent/pre-step')(overStep, () => {})
  await ctx2.handlers.get('agent/turn-stopping')({ turn: 4, signal: overStep.signal }, () => {})
  assert.equal(onlyKind(overSession, NOTICE_KIND).length, 1, '超过设定线后最近已结束轮进入可压范围，到线应写提醒')
  assert.equal(overStep.agent.followups.length, 0, '到线内联，不 followup')
})

// 同一轮里先由增长触发把 compressible 按 keepTurns=2 缓存，随后占用跨过总长线：
// 缓存键必须带压缩时的运行时 keepTurns（compressKeep），否则会继续用旧判定发"压不动"提示。
await check('E：同一轮跨过总长线时 compressKeep 触发重算', async () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'T1 的问题 ' + '原'.repeat(500) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T1 的回答 ' + '答'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'T2 的问题 ' + '原'.repeat(500) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'T2 的回答 ' + '答'.repeat(500) }] },
    { role: 'user', content: [{ type: 'text', text: 'T3 当前轮' }] },
  ]
  const session = fakeSession([5, 10, 11, 20, 21, 30], messages)
  session.seq = 1
  session.requestContext = () => ({ contextWindow: 10000 })
  session.requestHeader = () => ({ config: { maxTokens: 0 } })
  const projections = { stateOf: () => ({ turns: [{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }] }) }
  const ctx = usageCtx(session)
  const baseGet = ctx.get.bind(ctx)
  ctx.get = (name) => (name === 'sessionProjections' ? projections : baseGet(name))
  ctx.sessionProjections = projections
  const cfg = { ...DEFAULTS, reservedTokens: 0, keepTurns: 2, triggerPct: 0.75, notice: { ...DEFAULTS.notice, growthTokens: 50 } }
  apply(ctx, cfg)

  const step = STEP(3)
  session.used = 7400
  await ctx.handlers.get('agent/pre-step')(step, () => {}) // 定基线
  session.used = 7450 // 未到 75%，增长 50 触发一次，compressible 按 keepTurns=2 缓存
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  assert.equal(step.agent.followups.length, 0, '增长触发但 l0 还被 keepTurns 保护，不该叫醒')
  session.used = 8000 // 同一轮到达 75%
  session.seq += 1
  await ctx.handlers.get('agent/pre-step')(step, () => {})
  await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: step.signal }, () => {})
  assert.equal(onlyKind(session, NOTICE_KIND).length, 1, '跨线后 compressKeep 变了，必须重算出可压并写提醒（不能沿用旧缓存写“压不动”）')
  assert.equal(step.agent.followups.length, 0, '到线内联，不 followup')
})

// 压缩成功后 resetGrowthBaseline 必须清掉“哪层压得动”的旧判定；否则同轮降幅 <5% 时
// zonesTurn 不作废，余下步骤会继续用压缩前的 compressible（回归修复）。
await check('resetGrowthBaseline 清掉 compressible/envBlocked/compressTurn/compressKeep/zonesTurn/zonesOver', async () => {
  const session = usageSession(900)
  const ctx = usageCtx(session)
  const cfg = { ...DEFAULTS, reservedTokens: 0 }
  const st = {
    tokens: 800,
    compressible: { l0: true, l1: false, l2: false, l3: false },
    envBlocked: { l0: false },
    compressTurn: 3,
    compressKeep: 2,
    compressGate: 'sig',
    growthQuota: 500,
    growthLamp: true,
    growthPending: 3,
    zonesTurn: 3,
    zonesOver: { l1: { used: 999, limit: 1 } },
    lineOn: false,
    lineRemindedRatio: 0.8,
  }
  const state = new Map([['a1', st]])
  resetGrowthBaseline(ctx, { id: 'a1' }, cfg, state, () => {})
  assert.equal(st.compressible, null, 'compressible 必须清')
  assert.equal(st.envBlocked, null, 'envBlocked 必须清')
  assert.equal(st.compressTurn, null, 'compressTurn 必须清')
  assert.equal(st.compressKeep, null, 'compressKeep 必须清')
  assert.equal(st.compressGate, null, 'compressGate 缓存签名必须清')
  assert.equal(st.zonesTurn, null, 'zonesTurn 区快照必须清')
  assert.equal(st.zonesOver, null, 'zonesOver 区超限快照必须清')
  assert.equal(st.lineOn, true, '到线灯按压缩后 ratio 复位')
  assert.equal(st.lineRemindedRatio, 0.8, '仍在线上时保留上次提醒比例，不清成空')
})

await check('apply 接线：rc.5 给工具挂 when，agent/created 后提示段按 works 返回', async () => {
  const registered = []
  let assembly = { tools: [
    { name: 'compress' }, { name: 'context_map' },
    { name: 'session_event_read' }, { name: 'session_event_search' },
  ], sections: [{ name: 'ebbing-context' }] }
  const prompt = {
    calls: [],
    async assemble(context) {
      prompt.calls.push(context)
      return assembly
    },
    section(section) {
      prompt.sectionDef = section
      return () => {}
    },
  }
  const ctx = fakeCtx(null)
  const originalGet = ctx.get.bind(ctx)
  ctx.get = (name) => (name === 'systemPrompt' ? prompt : originalGet(name))
  ctx.tools = {
    register(tool, options) {
      registered.push({ tool, options })
      return () => {}
    },
    resolve() {},
  }
  ctx.agents.list = () => []
  apply(ctx, { ...DEFAULTS })

  assert.equal(registered.length, 2)
  for (const { options } of registered) {
    assert.equal(typeof options?.when, 'function', 'rc.5 必须给两个工具都传 when')
  }
  const agent = { id: 'a1', session: { id: 'a1' } }
  const before = registered[0].options.when({ agent })
  assert.equal(before, false, 'agent/created 前冷 cache 必须隐藏')
  const onCreate = ctx.handlers.get('agent/created')
  assert.equal(typeof onCreate, 'function')
  await onCreate({ agent })
  const after = registered[0].options.when({ agent })
  assert.equal(after, true)
  const promptText = prompt.sectionDef.text({ agent })
  assert.ok(promptText.length > 0, 'works 后提示段恢复原文')
  assert.match(promptText, /本机装了分层压缩/)

  // 同一个 apply 的后续 agent 走 PTC：when 必须转为隐藏，提示段为空。
  const ptcAgent = { id: 'a2', session: { id: 'a2' } }
  assembly = { tools: [{ name: 'run_code' }], sections: [{ name: 'ebbing-context' }] }
  await onCreate({ agent: ptcAgent })
  assert.equal(registered[0].options.when({ agent: ptcAgent }), false)
  assert.equal(prompt.sectionDef.text({ agent: ptcAgent }), '')

  // 写路径闸门：PTC 会话不写任何节点、不发提醒、不动 goal、不印地图。
  let preNext = 0
  await ctx.handlers.get('agent/pre-step')({ agent: ptcAgent, turn: 1, step: 1 }, () => { preNext += 1 })
  assert.equal(preNext, 1, 'pre-step 必须继续但自身 no-op')
  await ctx.handlers.get('agent/turn-stopping')({ agent: ptcAgent })
  let errorNext = 0
  await ctx.handlers.get('agent/request-finish')({ agent: ptcAgent, reason: { kind: 'error', failure: { code: 'X' } } }, () => { errorNext += 1 })
  assert.equal(errorNext, 1, 'request-finish 必须继续但自身 no-op')
  const cmd = ctx.commands[0].handler({ agent: ptcAgent })
  assert.equal(cmd.kind, 'success')
  assert.match(cmd.text, /不参与 Ebbing Context/)
  const noAgentCmd = ctx.commands[0].handler({})
  assert.equal(noAgentCmd.kind, 'success')
  assert.match(noAgentCmd.text, /不参与 Ebbing Context/)
})

await check('apply 接线：不支持会话即使漏调工具也抛错，不冒充成功', async () => {
  const registered = []
  const prompt = {
    async assemble() { return { tools: [{ name: 'run_code' }], sections: [{ name: 'ebbing-context' }] } },
    section() { return () => {} },
  }
  const ctx = fakeCtx(null)
  const originalGet = ctx.get.bind(ctx)
  ctx.get = (name) => (name === 'systemPrompt' ? prompt : originalGet(name))
  ctx.tools = {
    register(tool) {
      registered.push(tool)
      return () => {}
    },
    resolve() {},
  }
  ctx.agents.list = () => []
  apply(ctx, { ...DEFAULTS, requireSessionQuery: false })
  const agent = { id: 'ptc' }
  await ctx.handlers.get('agent/created')({ agent })
  const mapTool = registered.find((tool) => tool.name === 'context_map')
  await assert.rejects(
    () => mapTool.execute({}, { agent, callId: 'c1' }),
    /不参与/,
  )
  const compressTool = registered.find((tool) => tool.name === 'compress')
  await assert.rejects(
    () => compressTool.execute({}, { agent, callId: 'c2' }),
    /不参与/,
    'compress 的模式拒绝也必须抛错，不能被外层 catch 变成成功文本',
  )
})

await check('apply 接线：gate-on 缺会话搜索时命令与两个工具都抛可操作原因', async () => {
  const registered = []
  const prompt = {
    async assemble() {
      return {
        tools: [{ name: 'compress' }, { name: 'context_map' }],
        sections: [{ name: 'ebbing-context' }],
      }
    },
    section() { return () => {} },
  }
  const ctx = fakeCtx(null)
  const originalGet = ctx.get.bind(ctx)
  ctx.get = (name) => (name === 'systemPrompt' ? prompt : originalGet(name))
  ctx.tools = {
    register(tool) { registered.push(tool); return () => {} },
    resolve() {},
  }
  ctx.agents.list = () => []
  apply(ctx, { ...DEFAULTS, requireSessionQuery: true })
  const agent = { id: 'no-search' }
  await ctx.handlers.get('agent/created')({ agent })

  const cmd = ctx.commands[0].handler({ agent })
  assert.match(cmd.text, /会话搜索/, '命令要给出可操作的会话搜索说明')
  for (const name of ['context_map', 'compress']) {
    const tool = registered.find((entry) => entry.name === name)
    await assert.rejects(
      () => tool.execute({}, { agent, callId: `c-${name}` }),
      /会话搜索/,
      `${name} 的模式拒绝必须是 isError，且带可操作原因`,
    )
  }
})

await check('apply 接线：无 systemPrompt 时 fail-closed，两个工具都拒绝而不是旧回退', async () => {
  const registered = []
  const ctx = fakeCtx(null)
  ctx.get = (name) => (name === 'commands' ? { register: () => () => {} } : undefined)
  ctx.tools = {
    register(tool) { registered.push(tool); return () => {} },
  }
  apply(ctx, { ...DEFAULTS, requireSessionQuery: true })
  const agent = { id: 'old-no-search' }

  for (const name of ['context_map', 'compress']) {
    const tool = registered.find((entry) => entry.name === name)
    await assert.rejects(
      () => tool.execute({}, { agent, callId: `c-${name}` }),
      /systemPrompt/,
      `${name} 不能在没有 systemPrompt 时 fail-open`,
    )
  }
})

await check('presetSync 关闭时 configEditor 晚到也不写宿主配置', async () => {
  await withScratchHome(async () => {
    const edits = []
    const inherited = {
      id: 'standard',
      plugins: [{ id: 'compaction-basic', name: '@test/compaction-basic', config: { auto: true } }],
    }
    const editor = {
      configuration: () => [{
        entry: { options: { id: 'preset-standard', config: structuredClone(inherited) } },
        inherited: structuredClone(inherited),
        override: {},
      }],
      edit: async () => { edits.push(1) },
    }
    const ctx = fakeCtx(blockSession(2, 100))
    ctx.tools = { resolve() {}, register: () => () => {} }
    apply(ctx, { ...DEFAULTS, presetSync: false })
    // configEditor 尚未到达；服务晚到后也不应在开关关闭时写 preset。
    ctx.provide('configEditor', editor)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(edits.length, 0, '开关关闭时任何重试都不能写 preset')
  })
})

await check('presetSync 接线：0.4.1-alpha.1 写 preset-standard 与 preset-ptc，不写已移除的 preset-cordis', async () => {
  await withScratchHome(async () => {
    const edits = []
    const makeRow = (rowId, presetId) => {
      const inherited = {
        id: presetId,
        plugins: [{ id: 'compaction-basic', name: '@test/compaction-basic', config: { auto: true } }],
      }
      return { entry: { options: { id: rowId, config: structuredClone(inherited) } }, inherited, override: {} }
    }
    const rows = [
      makeRow('preset-standard', 'standard'),
      makeRow('preset-cordis', 'cordis'),
      makeRow('preset-ptc', 'ptc'),
    ]
    const editor = {
      configuration: () => rows,
      async edit(entry, change) {
        const parent = rows.find((item) => item.entry === entry)
        const next = change(structuredClone(entry.options.config), structuredClone(parent.inherited))
        edits.push(entry.options.id)
        entry.options.config = structuredClone(next)
      },
    }
    const ctx = fakeCtx(blockSession(2, 100))
    ctx.tools = { resolve() {}, register: () => () => {} }
    const baseGet = ctx.get
    ctx.get = (name) => (name === 'profileContext' ? { runtimeVersion: '0.4.1-alpha.1' } : baseGet(name))
    apply(ctx, { ...DEFAULTS, presetSync: true })
    ctx.provide('configEditor', editor)
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.deepEqual(edits, ['preset-standard', 'preset-ptc'])
    assert.equal(rows[1].entry.options.config.plugins[0].config.auto, true)
    assert.equal(rows[2].entry.options.config.plugins[0].config.auto, false)
  })
})

await check('presetSync 开启失败：把本插件配置写回 false，不留下开关假开启', async () => {
  await withScratchHome(async () => {
    const home = process.env.DSH_HOME
    writeFileSync(join(home, 'cordis.patch.yml'), [
      'plugins:',
      '  preset-standard:',
      '    config:',
      '      auto: true',
      '',
    ].join('\n'))
    const rows = [{
      entry: { options: { id: 'preset-standard', config: { auto: true } } },
      inherited: { auto: true },
      override: {},
    }]
    const edits = []
    const editor = {
      configuration: () => rows,
      async edit(entry, change) {
        edits.push(entry.options.id)
        entry.options.config = structuredClone(change(structuredClone(entry.options.config), structuredClone(rows[0].inherited)))
      },
    }
    const writes = []
    const settings = {
      describe: () => [{ ns: 'dsh-ebbing-context', revision: 4 }],
      async mutate(ns, ops, revision) {
        writes.push({ ns, ops: structuredClone(ops), revision })
      },
    }
    const ctx = fakeCtx(blockSession(2, 100))
    ctx.tools = { resolve() {}, register: () => () => {} }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => (name === 'profileContext'
      ? { home, runtimeVersion: '0.4.1-alpha.1' }
      : name === 'settings' ? settings : baseGet(name))
    apply(ctx, { ...DEFAULTS, presetSync: true })
    ctx.provide('configEditor', editor)
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(edits.length, 0, 'home 护栏命中时不应写受管 preset 配置')
    assert.equal(writes.length, 1, '开启失败必须把 presetSync 写回 false')
    assert.equal(writes[0].ns, 'dsh-ebbing-context')
    assert.deepEqual(writes[0].ops, [{ op: 'set', path: ['presetSync'], value: false }])
    assert.equal(writes[0].revision, 4, '回退必须携带开启动作绑定的宿主 revision')
  })
})

await check('B1 回退绑定：旧失败动作在 revision 冲突后不写、不降级 edit', async () => {
  await withScratchHome(async () => {
    const home = process.env.DSH_HOME
    const file = join(home, 'cordis.patch.yml')
    writeFileSync(file, 'plugins:\n  preset-standard:\n    config:\n      auto: true\n')
    const makeRow = (rowId, presetId) => {
      const inherited = {
        id: presetId,
        plugins: [{ id: 'compaction-basic', name: '@test/compaction-basic', config: { auto: true } }],
      }
      return { entry: { options: { id: rowId, config: structuredClone(inherited) } }, inherited, override: {} }
    }
    const rows = [makeRow('preset-standard', 'standard'), makeRow('preset-ptc', 'ptc')]
    const own = { options: { id: 'dsh-ebbing-context', config: { presetSync: true } } }
    const config = { ...DEFAULTS, presetSync: true }
    let revision = 5
    const writes = []
    const ownEdits = []
    const ctx = fakeCtx(blockSession(2, 100))
    ctx.tools = { resolve() {}, register: () => () => {} }
    const toggle = (value) => {
      config.presetSync = value
      own.options.config.presetSync = value
      revision += 1
      ctx.handlers.get('loader/volatile-update')()
    }
    const settings = {
      describe: () => [{ ns: 'dsh-ebbing-context', revision }],
      async mutate(ns, ops, expected) {
        writes.push({ ns, ops: structuredClone(ops), expected })
        await new Promise((resolve) => setTimeout(resolve, 20))
        writeFileSync(file, '')
        toggle(false)
        toggle(true)
        if (expected === revision) {
          config.presetSync = ops[0].value
          own.options.config.presetSync = config.presetSync
          revision += 1
          return
        }
        if (expected === undefined) {
          // 旧实现没有携带 revision 的无条件写口：故意接受，供负向验证使用。
          config.presetSync = ops[0].value
          own.options.config.presetSync = config.presetSync
          revision += 1
          ctx.handlers.get('loader/volatile-update')()
          return
        }
        const error = new Error('settings revision conflict')
        error.code = 'SETTINGS_CONFLICT'
        error.name = 'SettingsConflictError'
        throw error
      },
    }
    const editor = {
      configuration: () => rows,
      entries: () => [own],
      async edit(entry, change) {
        if (entry === own) {
          ownEdits.push(entry.options.id)
          const next = change(structuredClone(own.options.config), {})
          own.options.config = structuredClone(next)
          config.presetSync = next.presetSync
          revision += 1
          ctx.handlers.get('loader/volatile-update')()
          return
        }
        const row = rows.find((item) => item.entry === entry)
        if (!row) throw new Error('unknown target row')
        const next = change(structuredClone(entry.options.config), structuredClone(row.inherited))
        entry.options.config = structuredClone(next)
      },
    }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => (name === 'profileContext'
      ? { home, runtimeVersion: '0.4.1-alpha.1' }
      : name === 'settings' ? settings : baseGet(name))
    apply(ctx, config)
    ctx.provide('configEditor', editor)
    await new Promise((resolve) => setTimeout(resolve, 800))
    assert.equal(writes.length, 1, '旧失败动作只尝试一次写回')
    assert.equal(writes[0].expected, 5, '写回必须带动作创建时的宿主 revision')
    assert.equal(ownEdits.length, 0, 'revision 冲突后不能降级去改本插件行')
    assert.equal(config.presetSync, true, '用户重新开启的配置必须保持')
    assert.equal(own.options.config.presetSync, true)
    assert.ok(rows.every((row) => row.entry.options.config.plugins[0].config.auto === false), '新开启动作正常关闭受管预设')
  })
})

await check('B1 回退绑定：settings.mutate 抛错后不降级为无条件 edit', async () => {
  await withScratchHome(async () => {
    const home = process.env.DSH_HOME
    const file = join(home, 'cordis.patch.yml')
    writeFileSync(file, 'plugins:\n  preset-standard:\n    config:\n      auto: true\n')
    const makeRow = (rowId, presetId) => {
      const inherited = {
        id: presetId,
        plugins: [{ id: 'compaction-basic', name: '@test/compaction-basic', config: { auto: true } }],
      }
      return { entry: { options: { id: rowId, config: structuredClone(inherited) } }, inherited, override: {} }
    }
    const rows = [makeRow('preset-standard', 'standard'), makeRow('preset-ptc', 'ptc')]
    const own = { options: { id: 'dsh-ebbing-context', config: { presetSync: true } } }
    const config = { ...DEFAULTS, presetSync: true }
    let revision = 5
    const ownEdits = []
    const ctx = fakeCtx(blockSession(2, 100))
    ctx.tools = { resolve() {}, register: () => () => {} }
    const toggle = (value) => {
      config.presetSync = value
      own.options.config.presetSync = value
      revision += 1
      ctx.handlers.get('loader/volatile-update')()
    }
    const settings = {
      describe: () => [{ ns: 'dsh-ebbing-context', revision }],
      async mutate() {
        await new Promise((resolve) => setTimeout(resolve, 20))
        writeFileSync(file, '')
        toggle(false)
        toggle(true)
        throw new Error('temporary settings failure')
      },
    }
    const editor = {
      configuration: () => rows,
      entries: () => [own],
      async edit(entry, change) {
        if (entry === own) {
          ownEdits.push(entry.options.id)
          const next = change(structuredClone(own.options.config), {})
          entry.options.config = structuredClone(next)
          config.presetSync = next.presetSync
          revision += 1
          ctx.handlers.get('loader/volatile-update')()
          return
        }
        const row = rows.find((item) => item.entry === entry)
        if (!row) throw new Error('unknown target row')
        const next = change(structuredClone(entry.options.config), structuredClone(row.inherited))
        entry.options.config = structuredClone(next)
      },
    }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => (name === 'profileContext'
      ? { home, runtimeVersion: '0.4.1-alpha.1' }
      : name === 'settings' ? settings : baseGet(name))
    apply(ctx, config)
    ctx.provide('configEditor', editor)
    await new Promise((resolve) => setTimeout(resolve, 800))
    assert.equal(ownEdits.length, 0, '写口抛错后不能绕过 revision 去 edit 本插件行')
    assert.equal(config.presetSync, true)
    assert.equal(own.options.config.presetSync, true)
    assert.ok(rows.every((row) => row.entry.options.config.plugins[0].config.auto === false), '用户重新开启的新动作仍可成功')
  })
})

await check('B1 兼容 edit：锁内发现作用域清理即抛中止信号，不进入宿主提交', async () => {
  await withScratchHome(async () => {
    const home = process.env.DSH_HOME
    const file = join(home, 'cordis.patch.yml')
    writeFileSync(file, 'plugins:\n  preset-standard:\n    config:\n      auto: true\n')
    const originalFile = readFileSync(file, 'utf8')
    const own = { options: { id: 'dsh-ebbing-context', config: { presetSync: true } } }
    const config = { ...DEFAULTS, presetSync: true }
    const edits = []
    let commits = 0
    const effects = []
    const ctx = fakeCtx(blockSession(2, 100))
    ctx.tools = { resolve() {}, register: () => () => {} }
    const baseEffect = ctx.effect.bind(ctx)
    ctx.effect = (fn, label) => {
      const off = fn()
      effects.push({ label, off })
      return () => { if (typeof off === 'function') off() }
    }
    const editor = {
      configuration: () => [{ entry: { options: { id: 'preset-standard', config: { auto: true } } }, inherited: { auto: true }, override: {} }],
      entries: () => [own],
      async edit(entry, change) {
        if (entry !== own) {
          edits.push('target:' + entry.options.id)
          return
        }
        const scope = effects.find((item) => item.label === 'ebbing-context: preset sync')
        assert.ok(scope && typeof scope.off === 'function', 'preset sync 作用域清理器必须存在')
        scope.off()
        const next = change(structuredClone(own.options.config), {})
        // 宿主的 replaceConfig 在回调正常返回后仍会提交文件并 reconcile；只有抛错
        // 才能中止事务。旧实现返回 current，虽然不写关，却仍会丢用户注释。
        commits += 1
        if (next && next.presetSync === false) {
          own.options.config = structuredClone(next)
          config.presetSync = false
          edits.push('own:false')
        }
      },
    }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => (name === 'profileContext' ? { home, runtimeVersion: '0.4.1-alpha.1' } : baseGet(name))
    apply(ctx, config)
    ctx.provide('configEditor', editor)
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.deepEqual(edits, [], '作用域清理后的旧回退不得写入本插件行')
    assert.equal(commits, 0, '失效动作必须在锁内抛中止信号，不能正常返回让宿主提交文件')
    assert.equal(readFileSync(file, 'utf8'), originalFile, '中止提交后原文件字节必须保持不变')
    assert.equal(config.presetSync, true)
    assert.equal(own.options.config.presetSync, true)
  })
})

await check('B3 缺 configEditor 宽限期后诊断并尝试回退', async () => {
  await withScratchHome(async () => {
    const home = process.env.DSH_HOME
    const rawConfig = { ...DEFAULTS, presetSync: false }
    const writes = []
    let revision = 1
    const settings = {
      describe: () => [{ ns: 'dsh-ebbing-context', revision }],
      async mutate(ns, ops, expected) {
        writes.push({ ns, ops: structuredClone(ops), expected })
        if (expected !== revision) {
          const error = new Error('settings revision conflict')
          error.code = 'SETTINGS_CONFLICT'
          error.name = 'SettingsConflictError'
          throw error
        }
        rawConfig.presetSync = ops[0].value
        revision += 1
      },
    }
    const ctx = fakeCtx(blockSession(2, 100))
    ctx.tools = { resolve() {}, register: () => () => {} }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = (name) => (name === 'profileContext'
      ? { home, runtimeVersion: '0.4.1-alpha.1' }
      : name === 'settings' ? settings : baseGet(name))
    apply(ctx, rawConfig)
    rawConfig.presetSync = true
    revision += 1
    ctx.handlers.get('loader/volatile-update')()
    await new Promise((resolve) => setTimeout(resolve, 5300))
    assert.equal(writes.length, 1, '服务缺席到宽限期后应尝试回退')
    assert.equal(writes[0].expected, 2, '回退携带热开启动作绑定的 revision')
    assert.equal(rawConfig.presetSync, false, '有可用写口时必须如实写回')
  })
})

// 2026-12-29 用户要求：最小可压占比硬门槛进入 pre-step 的“压得动”判据；
// 到总长线时门槛按 0 生效，地图也要写明。
await check('最小可压占比拦住增长提醒；到总长线后解除并在地图说明', async () => {
  const setup = async (thresholdsOn) => {
    const session = evolvingSession(3, 400)
    session.used = 300
    session.seq = 1
    const ctx = usageCtx(session)
    const agent = wakeAgent()
    const cfg = {
      ...REAL_DEFAULTS,
      reservedTokens: 0,
      triggerPct: 0.75,
      budget: { ...REAL_DEFAULTS.budget, l1: 0.5 },
      notice: { ...REAL_DEFAULTS.notice, growthTokens: 50 },
      minCompressPct: thresholdsOn
        ? { ...REAL_DEFAULTS.minCompressPct }
        : { l1: 0, l2: 0, l3: 0 },
    }
    apply(ctx, cfg)
    const s1 = STEP(1, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s1, () => {})
    session.used = 500
    session.seq += 1
    const s2 = STEP(2, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s2, () => {})
    await ctx.handlers.get('agent/turn-stopping')({ turn: 2, signal: s2.signal, agent }, () => {})
    return { session, ctx, agent }
  }
  const blocked = await setup(true)
  assert.equal(blocked.agent.followups.length, 0, 'L1 低于 45% 门槛时增长提醒不叫醒')
  const open = await setup(false)
  assert.equal(open.agent.followups.length, 1, '门槛关闭（0）时同一夹具正常增长叫醒')

  blocked.session.used = 3200 // 4000 窗口的 80%，到总长线
  blocked.session.seq += 1
  const s3 = STEP(3, 1, { agent: blocked.agent })
  await blocked.ctx.handlers.get('agent/pre-step')(s3, () => {})
  const notices = onlyKind(blocked.session, NOTICE_KIND)
  assert.equal(notices.length, 1, '到线提醒不判可压性，照常内联')
  const text = String(notices[0].data.content[0].text)
  assert.match(text, /最小可压占比本步按 0 生效/, '地图说明门槛到线时按 0')
  assert.match(text, /可写 to 的序号/, '低占比的 L1 在到线后进入可压位置')
})

// 2026-12-29 用户要求：到总长线后每再增加一个可配置步长（默认 5 个百分点）重复提醒一次，
// 回落到线下复位；一步跨多档只发一条；每次仍是当步内联并附最新地图。
await check('到线后重复提醒：按 5 个百分点步长、跨档只发一条、线下复位', async () => {
  const session = lineSession(3100) // 4000 窗口的 77.5%
  session.seq = 1
  const ctx = usageCtx(session)
  apply(ctx, LINE_CONFIG)
  const agent = wakeAgent()
  const pre = async (turn, step = 1) => {
    const s = STEP(turn, step, { agent })
    await ctx.handlers.get('agent/pre-step')(s, () => {})
    return s
  }
  await pre(1, 1)
  let notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 1, '首次到线内联一条')
  let text = String(notices[0].data.content[0].text)
  assert.match(text, /到了 75% 的提醒线/, '首次提醒保持原句')
  assert.doesNotMatch(text, /固定档位重复提醒|每 5 个百分点一档/, '首次不是重复提醒')

  session.used = 3300 // 82.5%，跨过一个 5 个百分点档
  session.seq += 1
  await pre(2, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 2, '每增加 5 个百分点重复一条')
  text = String(notices[1].data.content[0].text)
  assert.match(text, /已越过 75% 的提醒线/, '重复提醒说明已越过旧提醒线')
  assert.match(text, /到线后按固定档位重复提醒：从提醒线起每 5 个百分点一档，占用进入下一档才再提醒/, '重复提醒写明固定档位、步长与复位规则')
  assert.doesNotMatch(text, /距上次提醒又过了一段/, '重复提醒不套用“上次压得不够”的旧句')

  session.used = 3700 // 92.5%：从 82.5 一步跨过 85、90 两档
  session.seq += 1
  await pre(3, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 3, '一步跨多档只发一条，不按档位数补发')
  text = String(notices[2].data.content[0].text)
  assert.match(text, /92\.5%/, '提醒写当前占用')
  assert.match(text, /已越过 75% 的提醒线/, '跨多档后的提醒是重复提醒')

  session.used = 3720 // 93.0%：重复提醒后再略涨，仍在 90–95 档内
  session.seq += 1
  await pre(4, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 3, '重复提醒后必须更新上次比例：同档再涨一点不刷屏')

  session.used = 3800 // 95.0%：跨到下一档
  session.seq += 1
  await pre(5, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 4, '过了下一档才再提醒一条')
  text = String(notices[3].data.content[0].text)
  assert.match(text, /已越过 75% 的提醒线/, '到下一档仍是重复提醒')
  assert.match(text, /95%/, '提醒写 95% 当前占用')

  session.used = 2900 // 回落到线下
  session.seq += 1
  await pre(6, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 4, '掉回线下本身不补提醒')
  session.used = 3100 // 再次越线
  session.seq += 1
  await pre(7, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 5, '线下复位后再越线重新提醒')
  text = String(notices[4].data.content[0].text)
  assert.match(text, /到了 75% 的提醒线/, '复位后按首次提醒文案')

  session.used = 3199 // 79.975%：仍锚在 75–80 的固定档内
  session.seq += 1
  await pre(8, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 5, '固定档位锚在 75/80/85：79.975% 不再提醒')
  session.used = 3200 // 80.0%：下一条固定档
  session.seq += 1
  await pre(9, 1)
  notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 6, '到固定档位 80% 才再提醒')
  assert.match(String(notices[5].data.content[0].text), /已越过 75% 的提醒线/, '80% 这一条仍是重复提醒')
})

await check('重复提醒步长设为 0：只保留首次到线提醒', async () => {
  const session = lineSession(3100)
  session.seq = 1
  const ctx = usageCtx(session)
  apply(ctx, { ...LINE_CONFIG, lineRepeatStepPct: 0 })
  const agent = wakeAgent()
  const s1 = STEP(1, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(s1, () => {})
  session.used = 3700
  session.seq += 1
  const s2 = STEP(2, 1, { agent })
  await ctx.handlers.get('agent/pre-step')(s2, () => {})
  const notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 1, '步长为 0 时占用继续增加也不再重复提醒')
})

// 升级路径：0.2.38 落盘的状态只有 lineOn=true、没有 lineRemindedRatio。
// 不能补发历史提醒，但必须在第一步按当前比例收养，否则升级后永远不会再重复提醒。
await check('旧状态收养：lineOn 已亮但没有 lineRemindedRatio 时按当前比例收养，之后仍会重复', async () => {
  await withScratchHome(async () => {
    const id = 'session-legacy-line-adopt'
    writeGrowth(id, { tokens: 3300, growthQuota: 65000, lineOn: true })
    const session = lineSession(3300) // 82.5%
    session.id = id
    session.seq = 1
    const ctx = usageCtx(session)
    apply(ctx, LINE_CONFIG)
    const agent = wakeAgent()
    const s1 = STEP(1, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s1, () => {})
    assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '旧状态不补发历史到线提醒')
    const adopted = readGrowth(id)
    assert.ok(adopted && Math.abs(adopted.lineRemindedRatio - 0.825) < 1e-9, '收养时把当前比例落盘')
    assert.equal(adopted.lineOn, true, '到线灯保持亮')

    session.used = 3700 // 92.5%，比收养时的 82.5% 多 10 个百分点
    session.seq += 1
    const s2 = STEP(2, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s2, () => {})
    const notices = onlyKind(session, NOTICE_KIND)
    assert.equal(notices.length, 1, '收养之后继续增长仍按步长重复')
    assert.match(String(notices[0].data.content[0].text), /已越过 75% 的提醒线/, '提醒文案必须是重复而不是首次')
  })
})

// Nit 4：关掉提醒总开关后，连轮末补的“旧地图过期”校正也必须停；它不能绕开 notice.enabled。
await check('Nit 4：notice.enabled=false 时收尾不追加旧地图过期校正', async () => {
  await withScratchHome(async () => {
    const id = 'session-notice-off-stale'
    const session = evolvingSession(3, 150)
    session.id = id
    session.seq = 1
    session.used = 3300
    const oldSeq = session.surface.nodes[0]
    writeGrowth(id, {
      tokens: 3300,
      growthQuota: 65000,
      lineOn: true,
      lineRemindedRatio: 0.825,
      lineInlineUsed: 3300,
      lineInlineNodeSeq: oldSeq,
    })
    const ctx = usageCtx(session)
    apply(ctx, { ...LINE_CONFIG, notice: { ...LINE_CONFIG.notice, enabled: false } })
    const agent = wakeAgent()
    const s1 = STEP(1, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s1, () => {})
    assert.equal(onlyKind(session, NOTICE_KIND).length, 0, '关提醒时不发到线提醒')
    session.used = 3000
    await ctx.handlers.get('agent/turn-stopping')({ agent, turn: 1, signal: s1.signal }, () => {})
    assert.equal(onlyKind(session, 'ebbing-context-notice').length, 0, '关提醒时旧地图校正也不能追加')
  })
})

// Nit 5：门槛文案必须按实际配置生成；三层全关时不能还在提示词/工具描述里说“有门槛”。
await check('Nit 5：三层阈值全 0 时，系统提示与 compress 描述都不提门槛', async () => {
  const { prompt, description } = await promptAndCompressFor({ ...DEFAULTS, minCompressPct: { l1: 0, l2: 0, l3: 0 } })
  assert.doesNotMatch(prompt, /最小可压占比|低于门槛的层/)
  assert.doesNotMatch(description, /最小可压占比|低于门槛的层/)
  assert.match(description, /L1\/L2 不足 2 块、只剩被保护的最后几轮时不用给/, '全关时级联括号里也不能留门槛子句')
})

await check('Nit 5：阈值部分开启只列开启的层，三层都开用配置原值', async () => {
  const partial = await promptAndCompressFor({ ...DEFAULTS, minCompressPct: { l1: 20, l2: 0, l3: 45 } })
  assert.match(partial.prompt, /已启用的最小可压占比（L1 20%、L3 45%）/)
  assert.match(partial.description, /已启用的最小可压占比（L1 20%、L3 45%）/)
  assert.doesNotMatch(partial.prompt, /L2 (?:0|45)%/)
  assert.ok(partial.description.includes('或本层低于最小可压占比时不用给'), '部分开启时级联括号仍要保留门槛子句')

  const all = await promptAndCompressFor({ ...DEFAULTS, minCompressPct: { l1: 10, l2: 20.5, l3: 45 } })
  assert.match(all.prompt, /已启用的最小可压占比（L1 10%、L2 20\.5%、L3 45%）/)
  assert.match(all.description, /已启用的最小可压占比（L1 10%、L2 20\.5%、L3 45%）/)
})

// Nit 1：lineRemindedRatio 的三处复位（掉回线下、旧地图校正、压缩成功掉回线下）与
// “仍在线上不复位”的条件都要有独立断言。
await check('Nit 1：到线后落回线下，lineRemindedRatio 随 lineOn 一起复位并落盘', async () => {
  await withScratchHome(async () => {
    const id = 'session-nit1-line-reset'
    // 76% → 74%：跌幅不到 5%，不会被“旧地图过期校正”那条路顺带清掉比例，
    // 只走 remindIfNeeded 的掉线复位，保证这条测试真的钉住第一处复位。
    const session = lineSession(3040)
    session.id = id
    session.seq = 1
    const ctx = usageCtx(session)
    apply(ctx, LINE_CONFIG)
    const agent = wakeAgent()
    const s1 = STEP(1, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s1, () => {})
    const first = readGrowth(id)
    assert.ok(first && Math.abs(first.lineRemindedRatio - 0.76) < 1e-9, '首次到线提醒后记录当时比例')
    assert.equal(first.lineOn, true, '到线灯亮')
    session.used = 2960
    session.seq += 1
    const s2 = STEP(2, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s2, () => {})
    const reset = readGrowth(id)
    assert.equal(reset.lineOn, false, '掉回线下 lineOn 必须复位')
    assert.equal(reset.lineRemindedRatio, null, '掉回线下 lineRemindedRatio 必须复位')
  })
})

await check('Nit 1：旧地图过期校正同时复位 lineRemindedRatio 并落盘', async () => {
  await withScratchHome(async () => {
    const id = 'session-nit1-stale-reset'
    const session = evolvingSession(3, 150)
    session.id = id
    // 97.5% → 90%：跌幅超过 5% 但仍在线上，只由 turn-stopping 的旧地图校正复位，
    // 不走掉回线下的复位，也不触发同一 pre-step 里的新到线提醒。
    session.used = 3900
    const ctx = usageCtx(session)
    apply(ctx, LINE_CONFIG)
    const agent = wakeAgent()
    const s1 = STEP(1, 1, { agent })
    await ctx.handlers.get('agent/pre-step')(s1, () => {})
    const reminder = onlyKind(session, NOTICE_KIND)
    assert.equal(reminder.length, 1, '先有到线内联提醒')
    const first = readGrowth(id)
    assert.ok(first && Math.abs(first.lineRemindedRatio - 0.975) < 1e-9, '到线状态落盘')
    session.used = 3600
    session.seq += 1
    await ctx.handlers.get('agent/turn-stopping')({ agent, turn: 1, signal: s1.signal }, () => {})
    assert.equal(onlyKind(session, 'ebbing-context-notice').length, 1, '旧地图校正已追加')
    const reset = readGrowth(id)
    assert.equal(reset.lineOn, false, '校正后 lineOn 复位')
    assert.equal(reset.lineRemindedRatio, null, '校正后 lineRemindedRatio 复位')
    assert.ok(session.surface.nodes.includes(reminder[0].seq), '旧提醒节点仍在表层')
  })
})

await check('Nit 1：压缩成功掉回线下时 lineRemindedRatio 复位并落盘', async () => {
  await withScratchHome(async () => {
    const id = 'session-nit1-compress-reset'
    const session = usageSession(500)
    session.id = id
    const ctx = usageCtx(session)
    const agent = { id: 'a1' }
    const st = { tokens: 800, lineOn: true, lineRemindedRatio: 0.8 }
    const state = new Map([[agent.id, st]])
    resetGrowthBaseline(ctx, agent, { ...DEFAULTS, reservedTokens: 0 }, state, () => {})
    assert.equal(st.lineOn, false, '掉回线下 lineOn 复位')
    assert.equal(st.lineRemindedRatio, null, '掉回线下 lineRemindedRatio 复位')
    const saved = readGrowth(id)
    assert.ok(saved, '压缩后状态已落盘')
    assert.equal(saved.lineOn, false, '盘上 lineOn 也是灭的')
    assert.equal(saved.lineRemindedRatio, null, '盘上 lineRemindedRatio 也是空')
  })
})

// 防御分支：旧状态/异常恢复可能留下 lineOn=false 但比例非空；掉回线下时也要清掉比例。
// 没有这一条，remindIfNeeded 中 `|| st.lineRemindedRatio !== null` 这个条件就没有测试钉住。
await check('Nit 1：lineOn=false 但残留比例时，掉回线下仍清掉 lineRemindedRatio', async () => {
  await withScratchHome(async () => {
    const id = 'session-nit1-ratio-leftover'
    writeGrowth(id, { tokens: 2900, growthQuota: 65000, lineOn: false, lineRemindedRatio: 0.8 })
    const session = lineSession(2900)
    session.id = id
    session.seq = 1
    const ctx = usageCtx(session)
    apply(ctx, LINE_CONFIG)
    const agent = wakeAgent()
    await ctx.handlers.get('agent/pre-step')(STEP(1, 1, { agent }), () => {})
    const reset = readGrowth(id)
    assert.equal(reset.lineOn, false, '灯仍保持灭')
    assert.equal(reset.lineRemindedRatio, null, '线下必须清掉残留比例')
  })
})

// Nit 2：compressGate 签名包含到线状态、三层阈值、三层预算和分母；
// 同一轮里改阈值或改预算必须让缓存失效并重算“哪层压得动”。
await check('Nit 2：同一轮改阈值/预算时 compressGate 缓存键失效并重新判定', async () => {
  await withScratchHome(async () => {
    const runCase = async (kind, id) => {
      const session = evolvingSession(3, 400)
      session.id = id
      session.seq = 1
      session.used = 300
      const ctx = usageCtx(session)
      const cfg = {
        ...REAL_DEFAULTS,
        reservedTokens: 0,
        triggerPct: 0.75,
        budget: { ...REAL_DEFAULTS.budget, l1: 0.5 },
        notice: { ...REAL_DEFAULTS.notice, growthTokens: 50 },
        minCompressPct: { ...REAL_DEFAULTS.minCompressPct },
      }
      apply(ctx, cfg)
      const agent = wakeAgent()
      await ctx.handlers.get('agent/pre-step')(STEP(3, 1, { agent }), () => {})
      session.used = 500
      session.seq += 1
      await ctx.handlers.get('agent/pre-step')(STEP(3, 2, { agent }), () => {})
      // 上一步按默认 45% 门槛把 compressible 缓存成“压不动”；同轮下一步改签名。
      if (kind === 'threshold') cfg.minCompressPct.l1 = 0
      else cfg.budget.l1 = 0.2
      // 上一步“压不动”时已把半额门槛降到 25 并把基线移到 500；要再长 40 才重新触发。
      session.used = 540
      session.seq += 1
      const last = STEP(3, 3, { agent })
      await ctx.handlers.get('agent/pre-step')(last, () => {})
      await ctx.handlers.get('agent/turn-stopping')({ turn: 3, signal: last.signal, agent }, () => {})
      assert.equal(agent.followups.length, 1, `${kind}：签名变化后同一轮必须重算可压并叫醒`)
    }
    await runCase('threshold', 'session-nit2-threshold')
    await runCase('budget', 'session-nit2-budget')
  })
})

// 超窗提示是请求失败诊断，不是提醒；关掉提醒总开关不能让它静默。
await check('超窗提示是故障诊断：notice.enabled=false 时仍追加', async () => {
  const session = usageSession(100)
  const ctx = usageCtx(session)
  apply(ctx, { ...DEFAULTS, reservedTokens: 0, notice: { ...DEFAULTS.notice, enabled: false } })
  const handler = ctx.handlers.get('agent/request-finish')
  await handler(
    { agent: { id: 'a1' }, turn: 5, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } },
    () => {},
  )
  const notices = onlyKind(session, NOTICE_KIND)
  assert.equal(notices.length, 1, '关提醒时请求失败仍给诊断')
  assert.match(String(notices[0].data.content[0].text), /超窗提示/)
})

// Nit 8：系统提示必须写明固定档位从提醒线起算，不能只说“每再增加”。
await check('Nit 8：系统提示写明固定档位锚在提醒线', async () => {
  const { prompt } = await promptAndCompressFor(DEFAULTS)
  assert.match(prompt, /已启用的最小可压占比（L1 45%、L2 45%、L3 45%）/, '真实默认 45 门槛进入系统提示')
  assert.match(prompt, /到线后按固定档位重复提醒：从提醒线起每 5 个百分点一档，占用进入下一档才再提醒/, '系统提示要写明固定档位从提醒线起算')
})

console.log(`prestep 冒烟测试全部通过（${passed} 项）`)
