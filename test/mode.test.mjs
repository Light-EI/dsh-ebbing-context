// 模型零痕迹闸门的单元测试：探测、cache、when 分支、alpha.4 restrict 分支、变更重探。
// 跑法：node plugin/test/mode.test.mjs
import assert from 'node:assert/strict'
import { createModeGate, hostMissing, modeReasonText, agentIdFromContext } from '../lib/mode.js'

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const EC_TOOLS = [
  { name: 'compress' },
  { name: 'context_map' },
  { name: 'session_event_read' },
  { name: 'session_event_search' },
]
const EC_SECTIONS = [{ name: 'ebbing-context' }]

function makePrompt(handler) {
  return {
    calls: [],
    async assemble(context) {
      this.calls.push(context)
      return handler(context)
    },
    section(section) {
      this.sectionDef = section
      return () => {}
    },
  }
}

function makeCtx({ tools = {}, prompt = null, agents = [] } = {}) {
  const handlers = new Map()
  return {
    tools,
    agents: { list: () => agents },
    handlers,
    get(name) {
      return name === 'systemPrompt' ? prompt : undefined
    },
    on(event, handler) {
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  }
}

function makeAgent(id = 'a1', restrict = null) {
  return {
    id,
    ctx: {
      tools: restrict
        ? { restrict }
        : undefined,
    },
  }
}

const cfg = (requireSessionQuery = true) => ({ requireSessionQuery })

await check('rc.5 when 路径：探测前隐藏，探测后按 works 返回，且不碰 restrict', async () => {
  const assemble = makePrompt(() => ({ tools: EC_TOOLS, sections: EC_SECTIONS }))
  let restrictCalls = 0
  const agent = makeAgent('a1', () => { restrictCalls += 1; return () => {} })
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt: assemble })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  assert.equal(gate.works(agent), false, '冷 cache 必须是隐藏')
  const opts = gate.toolOptions()
  assert.equal(typeof opts.when, 'function')
  assert.equal(opts.when({ agent }), false)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, true)
  assert.equal(mode.reason, 'works')
  assert.equal(gate.works(agent), true)
  assert.equal(opts.when({ agent }), true)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), 'PROMPT')
  assert.equal(restrictCalls, 0, 'when 路径不允许再走 scoped restrict')
  assert.equal(assemble.calls[0].toolSet, undefined, '探测不能带 toolSet')
  assert.equal(assemble.calls[0].scope, agent, '探测必须带 agent scope')
  assert.equal(assemble.calls[0].agent, undefined, '探测不能带 agent，避免 working-directory 写 ensure')
  assert.equal(assemble.calls[0].session, undefined, '探测只需要 scope，不需要 session')
})

await check('PTC：工具只有 run_code 时判 ptc-presentation，工具隐藏、提示为空', async () => {
  const assemble = makePrompt(() => ({ tools: [{ name: 'run_code' }], sections: EC_SECTIONS }))
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt: assemble })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('ptc')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-presentation')
  assert.equal(gate.works(agent), false)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '')
  assert.match(modeReasonText(mode.reason), /PTC/)
})

await check('complete persona 且 EC 工具仍可见：EC 段被拿掉时判 prompt-suppressed', async () => {
  // 自定义 complete persona（没有 native allow 限制）时，工具先通过，随后因段缺失判 prompt-suppressed。
  const assemble = makePrompt(() => ({ tools: EC_TOOLS, sections: [{ name: 'minimal' }] }))
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt: assemble })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('minimal')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'prompt-suppressed')
  assert.equal(gate.works(agent), false)
})

await check('rc.3 官方 chat 的 native allow 只放行 web 工具：先判 tools-missing', async () => {
  // rc.3 chat.patch.yml 的 tool-registry-native allow 只有 web_search/web_fetch；
  // rc.3 的真实工具面有 getAll/restrict、无 resolve，走 legacy 分支，用 getAll 抓出的
  // 快照判据。快照里没有 EC 两工具，因此还没到 sections 判据就已 no-op。
  let snapshotReads = 0
  let restrictCalls = 0
  const assemble = makePrompt(() => ({
    tools: [{ name: 'web_search' }, { name: 'web_fetch' }],
    sections: [{ name: 'minimal' }],
  }))
  const ctx = makeCtx({
    tools: {
      getAll() { snapshotReads += 1; return [{ name: 'web_search' }, { name: 'web_fetch' }] },
      register() {},
      restrict() {},
    },
    prompt: assemble,
  })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('chat-rc3', () => { restrictCalls += 1; return () => {} })

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'tools-missing')
  assert.equal(gate.works(agent), false)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '')
  assert.equal(snapshotReads, 1, 'rc.3 的 legacy 分支应从 getAll 快照取工具名')
  assert.equal(restrictCalls, 1, 'legacy rc.3 不支持 chat，应装上 restrict 隐藏工具')
})

await check('缺会话搜索：默认 no-op；requireSessionQuery=false 时 works', async () => {
  const assemble = makePrompt(() => ({
    tools: [{ name: 'compress' }, { name: 'context_map' }],
    sections: EC_SECTIONS,
  }))
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt: assemble })
  const gate = createModeGate({ ctx, config: cfg(true), log: () => {} })
  const agent = makeAgent('no-search')

  const blocked = await gate.ensure(agent)
  assert.equal(blocked.works, false)
  assert.equal(blocked.reason, 'session-query-missing')

  const off = createModeGate({ ctx, config: cfg(false), log: () => {} })
  const allowed = await off.ensure(agent)
  assert.equal(allowed.works, true)
})

await check('只有 session_event_read、没有 search：仍可压缩（读回是承诺，搜索是加分项）', async () => {
  const assemble = makePrompt(() => ({
    tools: [
      { name: 'compress' },
      { name: 'context_map' },
      { name: 'session_event_read' },
    ],
    sections: EC_SECTIONS,
  }))
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt: assemble })
  const gate = createModeGate({ ctx, config: cfg(true), log: () => {} })
  const agent = makeAgent('read-only')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, true)
  assert.equal(mode.reason, 'works')
})

await check('探测抛错：ensure 不拒绝、判 probe-failed、提示为空', async () => {
  const prompt = {
    async assemble() { throw new Error('boom') },
  }
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('boom')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'probe-failed')
  assert.equal(gate.works(agent), false)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '')
})

await check('assemble 抛 TOOL_EXECUTOR_UNAVAILABLE：归 Host 缺口，不混成瞬态 probe-failed', async () => {
  const prompt = {
    async assemble() {
      const error = new Error('executor missing')
      error.code = 'TOOL_EXECUTOR_UNAVAILABLE'
      throw error
    },
  }
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('no-executor')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'host-executor-missing')
})

await check('assemble 抛 TOOL_REGISTRY_UNAVAILABLE：归 host-registry-missing，不冒充 executor', async () => {
  const prompt = {
    async assemble() {
      const error = new Error('registry missing')
      error.code = 'TOOL_REGISTRY_UNAVAILABLE'
      throw error
    },
  }
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('no-registry')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'host-registry-missing')
})

await check('工具表里既没有 EC 工具也没有 run_code：判 tools-missing', async () => {
  const assemble = makePrompt(() => ({ tools: [], sections: EC_SECTIONS }))
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt: assemble })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('no-tools')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'tools-missing')
})

await check('既无 when 也无 restrict：零痕迹 fail-closed 为 host-hide-unavailable', async () => {
  const assemble = makePrompt(() => ({ tools: EC_TOOLS, sections: EC_SECTIONS }))
  // 0.4/0.5 若再改注册面、既没有 when 也没有 scoped restrict，不能把
  // “工具仍可见但 execute 再拒”当成零痕迹。
  const ctx = makeCtx({ tools: { register() {} }, prompt: assemble })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('no-hide')

  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'host-hide-unavailable')
  assert.equal(gate.works(agent), false)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '', '不可用会话不能留提示段')
  assert.equal(gate.blocked(agent), 'host-hide-unavailable', 'execute 兜底要给出同一原因')
  assert.equal(gate.toolOptions(), undefined, '没有 when 就不能走按步可见性')
})

await check('alpha.4 legacy：先 restrict，变更后 lift + 重探，提示随 works 返回', async () => {
  let assemblyMode = 'ptc'
  let restrictCalls = 0
  let undoCount = 0
  const prompt = makePrompt(() => assemblyMode === 'ptc'
    ? { tools: [{ name: 'run_code' }], sections: EC_SECTIONS }
    : { tools: EC_TOOLS, sections: EC_SECTIONS })
  const agent = makeAgent('legacy', (filter) => {
    restrictCalls += 1
    assert.deepEqual(filter.deny, ['compress', 'context_map'])
    return () => { undoCount += 1 }
  })
  const ctx = makeCtx({
    // alpha.4：有 getAll/restrict，没有 resolve；所以走 restrict 分支。
    tools: {
      getAll() { return assemblyMode === 'ptc' ? [{ name: 'run_code' }] : EC_TOOLS },
      register() {},
      restrict() {},
    },
    prompt,
  })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  assert.equal(gate.toolOptions(), undefined, 'legacy 不能传 when')
  const first = await gate.ensure(agent)
  assert.equal(first.works, false)
  assert.equal(first.reason, 'ptc-presentation')
  assert.equal(restrictCalls, 1)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '')

  assemblyMode = 'works'
  const second = await gate.ensure(agent, undefined, { force: true })
  assert.equal(second.works, true)
  assert.equal(restrictCalls, 2, '同步快照窗口：lift→snapshot→立即 reapply，再在成功后 lift')
  assert.equal(undoCount, 2)
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), 'PROMPT')
})

await check('invalidate：标 stale 后重新探测，状态可从 works 翻到 no-op', async () => {
  let assembly = { tools: EC_TOOLS, sections: EC_SECTIONS }
  const prompt = makePrompt(() => assembly)
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('change')

  assert.equal((await gate.ensure(agent)).works, true)
  assembly = { tools: [{ name: 'run_code' }], sections: EC_SECTIONS }
  gate.invalidate()
  assert.equal(gate.needsProbe(agent), true)
  const mode = await gate.ensure(agent, undefined, { force: true })
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-presentation')
  assert.equal(gate.works(agent), false)
})

await check('legacy 重探同步抓工具快照：assemble await 期间 restriction 不放开', async () => {
  let restricted = false
  let sawUnrestrictedSnapshot = false
  let assembleSawRestricted = null
  let assemblyMode = 'ptc'
  const prompt = makePrompt(async () => {
    assembleSawRestricted = restricted
    return assemblyMode === 'ptc'
      ? { tools: [{ name: 'run_code' }], sections: EC_SECTIONS }
      : { tools: EC_TOOLS, sections: EC_SECTIONS }
  })
  const agent = makeAgent('window', () => {
    restricted = true
    return () => { restricted = false }
  })
  const ctx = makeCtx({
    tools: {
      getAll() {
        if (!restricted) sawUnrestrictedSnapshot = true
        return assemblyMode === 'ptc' ? [{ name: 'run_code' }] : EC_TOOLS
      },
      register() {},
      restrict() {},
    },
    prompt,
  })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  assert.equal((await gate.ensure(agent)).works, false)
  assert.equal(restricted, true)
  assemblyMode = 'works'
  assert.equal((await gate.ensure(agent, undefined, { force: true })).works, true)
  assert.equal(sawUnrestrictedSnapshot, true, '快照必须在撤销 restriction 的同步窗口内抓')
  assert.equal(assembleSawRestricted, true, 'assemble await 期间必须已经重新装回 restriction')
})

await check('probe-failed 不粘住：下一次 ensure 会重试并恢复 works', async () => {
  let attempts = 0
  const prompt = makePrompt(() => {
    attempts += 1
    if (attempts === 1) throw new Error('transient')
    return { tools: EC_TOOLS, sections: EC_SECTIONS }
  })
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('retry')

  assert.equal((await gate.ensure(agent)).reason, 'probe-failed')
  assert.equal(gate.needsProbe(agent), true)
  const mode = await gate.ensure(agent)
  assert.equal(mode.works, true)
  assert.equal(mode.reason, 'works')
})

await check('invalidate 撞上在飞探测：旧结论作废，收尾后重探', async () => {
  let release
  let calls = 0
  const prompt = makePrompt(() => {
    calls += 1
    if (calls === 1) return new Promise((resolve) => { release = resolve })
    return { tools: EC_TOOLS, sections: EC_SECTIONS }
  })
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('race')

  const pending = gate.ensure(agent)
  await Promise.resolve()
  gate.invalidate()
  release({ tools: [{ name: 'run_code' }], sections: EC_SECTIONS })
  const stale = await pending
  assert.equal(stale.works, false)
  assert.equal(stale.reason, 'pending')
  assert.equal(gate.needsProbe(agent), true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const recovered = await gate.ensure(agent)
  assert.equal(recovered.works, true)
})

await check('forget 撞上在飞探测：旧 entry 不得重新 applyRestriction', async () => {
  let assemblyMode = 'ptc'
  let release
  let restrictCalls = 0
  let undoCount = 0
  const prompt = makePrompt(() => {
    if (assemblyMode === 'delayed') return new Promise((resolve) => { release = resolve })
    return assemblyMode === 'ptc'
      ? { tools: [{ name: 'run_code' }], sections: EC_SECTIONS }
      : { tools: EC_TOOLS, sections: EC_SECTIONS }
  })
  const agent = makeAgent('forgotten', () => {
    restrictCalls += 1
    return () => { undoCount += 1 }
  })
  const ctx = makeCtx({
    tools: {
      getAll() {
        return assemblyMode === 'ptc' || assemblyMode === 'delayed'
          ? [{ name: 'run_code' }]
          : EC_TOOLS
      },
      register() {},
      restrict() {},
    },
    prompt,
  })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  assert.equal((await gate.ensure(agent)).works, false)
  assemblyMode = 'delayed'
  const pending = gate.ensure(agent, undefined, { force: true })
  await Promise.resolve()
  gate.forget(agent)
  // 用 PTC 结果：若 entry 身份守卫失效，probe 会在 forget 之后重新 applyRestriction。
  release({ tools: [{ name: 'run_code' }], sections: EC_SECTIONS })
  await pending
  assert.equal(restrictCalls, 2, '只允许第二次探测开始时的 reapply')
  assert.equal(undoCount, 2, 'forget 必须撤销第二次的 restriction')
  assert.equal(gate.works(agent), false)
})

await check('restrict/undo 自己触发的 tools/change 不会反过来 invalidate', async () => {
  const prompt = makePrompt(() => ({ tools: [{ name: 'run_code' }], sections: EC_SECTIONS }))
  const ctx = makeCtx({
    tools: {
      getAll() { return [{ name: 'run_code' }] },
      register() {},
      restrict() { return () => {} },
    },
    prompt,
  })
  const agent = makeAgent('suppress', () => {
    for (const handler of ctx.handlers.get('tools/change') || []) handler()
    return () => {}
  })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  gate.start()
  await gate.ensure(agent)
  assert.equal(gate.generation, 0, '自身 restrict 触发的 tools/change 不能被当成外部变化')
})

await check('stop：撤销 restriction，且已排队的重探不得再 applyRestriction', async () => {
  let restrictCalls = 0
  let undoCount = 0
  const prompt = makePrompt(() => ({ tools: [{ name: 'run_code' }], sections: EC_SECTIONS }))
  const agent = makeAgent('stopped', () => {
    restrictCalls += 1
    return () => { undoCount += 1 }
  })
  const ctx = makeCtx({
    tools: {
      getAll() { return [{ name: 'run_code' }] },
      register() {},
      restrict() {},
    },
    prompt,
    // 让 scheduleReprobe 的微任务真的遍历到一个 live agent，而不是空循环。
    agents: [agent],
  })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  assert.equal((await gate.ensure(agent)).works, false)
  assert.equal(restrictCalls, 1)
  gate.invalidate() // 排一个重探微任务
  gate.stop()
  await Promise.resolve()
  const after = await gate.ensure(agent, undefined, { force: true })
  assert.equal(after.reason, 'stopped')
  assert.equal(restrictCalls, 1, 'stop 后不得重新 restrict')
  assert.equal(undoCount, 1, 'stop 必须撤销已存在的 restriction')
})

await check('start 幂等：systemPrompt 晚到后 refreshPrompt/start 仍能补注册', async () => {
  let prompt = null
  const ctx = makeCtx({ tools: { resolve() {}, register() {} } })
  ctx.get = (name) => (name === 'systemPrompt' ? prompt : undefined)
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  const agent = makeAgent('late-prompt')

  gate.start()
  assert.equal(ctx.handlers.get('agent/created'), undefined, '无 systemPrompt 时不应注册')
  prompt = makePrompt(() => ({ tools: EC_TOOLS, sections: EC_SECTIONS }))
  gate.refreshPrompt()
  gate.start()
  const listeners = ctx.handlers.get('agent/created')
  assert.equal(Array.isArray(listeners), true)
  await listeners[0]({ agent })
  assert.equal(gate.works(agent), true)
})

await check('agent/created 接线：start() 注册的 listener 会 await 探测并热 cache', async () => {
  const prompt = makePrompt(() => ({ tools: EC_TOOLS, sections: EC_SECTIONS }))
  const agent = makeAgent('created')
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
  gate.start()

  const listeners = ctx.handlers.get('agent/created')
  assert.equal(Array.isArray(listeners), true)
  await listeners[0]({ agent })
  assert.equal(gate.works(agent), true)
})

await check('没有 systemPrompt 的宿主：fail-closed，不注册工具/提示，不假装可用', async () => {
  const agent = makeAgent('old')
  const ctx = makeCtx({ tools: { resolve() {}, register() {} } })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  assert.equal(gate.available, false)
  assert.equal(gate.works(agent), false)
  assert.equal(gate.reason(agent), 'system-prompt-missing')
  assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '')
  assert.equal(gate.toolOptions().when({ agent }), false)
  const mode = await gate.ensure(agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'system-prompt-missing')
})

await check('hostMissing：agentLoop/llm 缺失只作观测，不影响网关判定', async () => {
  const ctx = makeCtx({ tools: { resolve() {}, register() {} } })
  ctx.get = (name) => (name === 'agentLoop' ? {} : undefined)
  assert.deepEqual(hostMissing(ctx), ['llm'])
  ctx.get = () => ({})
  assert.deepEqual(hostMissing(ctx), [])
})

await check('混合树：父 PTC 不支持，子 works 支持，判定互不影响', async () => {
  const parent = makeAgent('parent')
  const child = makeAgent('child')
  const prompt = makePrompt((context) => context.scope && context.scope.id === 'parent'
    ? { tools: [{ name: 'run_code' }], sections: EC_SECTIONS }
    : { tools: EC_TOOLS, sections: EC_SECTIONS })
  const ctx = makeCtx({ tools: { resolve() {}, register() {} }, prompt })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  const [p, c] = await Promise.all([gate.ensure(parent), gate.ensure(child)])
  assert.equal(p.works, false)
  assert.equal(c.works, true)
  assert.equal(gate.works(parent), false)
  assert.equal(gate.works(child), true)
})

await check('legacy 混合树：restrict 只落在各自 agent 的 ctx，父不支持不碰子支持', async () => {
  const parent = makeAgent('legacy-parent', () => { parent.restrictCalls += 1; return () => {} })
  const child = makeAgent('legacy-child', () => { child.restrictCalls += 1; return () => {} })
  parent.restrictCalls = 0
  child.restrictCalls = 0
  const prompt = makePrompt((context) => context.scope && context.scope.id === 'legacy-parent'
    ? { tools: [{ name: 'run_code' }], sections: EC_SECTIONS }
    : { tools: EC_TOOLS, sections: EC_SECTIONS })
  const ctx = makeCtx({
    tools: {
      getAll(scope) {
        return scope && scope.id === 'legacy-parent'
          ? [{ name: 'run_code' }]
          : EC_TOOLS
      },
      register() {},
      restrict() {},
    },
    prompt,
  })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {} })

  const [p, c] = await Promise.all([gate.ensure(parent), gate.ensure(child)])
  assert.equal(p.works, false)
  assert.equal(c.works, true)
  assert.equal(parent.restrictCalls, 1)
  assert.equal(child.restrictCalls, 0, '子 agent 自己的 scope 不能被父 restrict 波及')
})

await check('上下文 agent 识别：agent/session/scope 三种形状都能找到会话', async () => {
  assert.equal(agentIdFromContext({ agent: { id: 'a' } }), 'a')
  assert.equal(agentIdFromContext({ session: { id: 's' } }), 's')
  assert.equal(agentIdFromContext({ scope: { id: 'z' } }), 'z')
  assert.equal(agentIdFromContext({}), null)
})

console.log(`mode 测试全部通过（${passed} 项）`)
