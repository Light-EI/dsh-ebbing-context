// 模型零痕迹闸门的单元测试：探测、cache、when 分支、alpha.4 restrict 分支、变更重探。
// 跑法：node plugin/test/mode.test.mjs
import assert from 'node:assert/strict'
import { createModeGate, hostMissing, modeReasonText, agentIdFromContext } from '../lib/mode.js'
import { createPtcHybrid, PTC_HYBRID_PROMPT } from '../lib/ptc-hybrid.js'
import { missingSessionQuery } from '../index.js'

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

await check('非 PTC 根隐藏 session_event_read：只有注册面不能判会话可读', async () => {
  const ctx = makeCtx({
    tools: {
      getAll: () => [{ name: 'compress' }, { name: 'context_map' }],
      get: () => undefined,
      getRegistration: (name) => (name === 'session_event_read' ? { name: 'session_event_read' } : undefined),
      register() {},
      restrict() {},
    },
    prompt: makePrompt(() => ({ tools: EC_TOOLS, sections: EC_SECTIONS })),
  })
  const agent = makeAgent('native-filtered-root', () => () => {})
  const gate = createModeGate({ ctx, config: cfg(true), log: () => {} })
  assert.equal(gate.sessionReadable(agent), false,
    'native root 没暴露 session_event_read 时，getRegistration 不能单独把它判成可读')
  assert.match(missingSessionQuery(ctx, cfg(true), agent, gate), /会话读回/)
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

await check('alpha.4 legacy：restrict 不返回函数时必须判 host-hide-unavailable，不能假装隐藏', async () => {
  for (const badUndo of [undefined, 42]) {
    const prompt = makePrompt(() => ({ tools: [{ name: 'run_code' }], sections: EC_SECTIONS }))
    const ctx = makeCtx({
      tools: {
        getAll() { return [{ name: 'run_code' }] },
        register() {},
        restrict() {},
      },
      prompt,
    })
    let restrictCalls = 0
    const agent = makeAgent(`legacy-bad-undo-${String(badUndo)}`, () => {
      restrictCalls += 1
      return badUndo
    })
    const gate = createModeGate({ ctx, config: cfg(), log: () => {} })
    const mode = await gate.ensure(agent)
    const entry = gate.entries.get(agent.id)
    assert.equal(restrictCalls, 1)
    assert.equal(mode.works, false)
    assert.equal(gate.works(agent), false)
    assert.equal(gate.promptText({ agent }, () => 'PROMPT'), '')
    assert.equal(entry.hideFailed, true)
    assert.notEqual(entry.reason, 'works')
    assert.equal(entry.undo, null, '缺撤销函数时不能把 restriction 记成已装上')
    gate.stop()
  }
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

function makePtcHarness({ complete = false, read = true, externalRestrict = false, extraTools = [] } = {}) {
  const runCode = { name: 'run_code' }
  const compressDef = { name: 'compress', generation: 1 }
  const mapDef = { name: 'context_map', generation: 1 }
  const readDef = { name: 'session_event_read' }
  let tools = [compressDef, mapDef]
  let restricted = false
  let restrictCalls = 0
  let setRootCalls = 0
  let readAvailable = read
  let externalRestricted = externalRestrict
  let failGetAll = false
  const handlers = new Map()
  const sectionsByAgent = new WeakMap()
  const rootRecords = new WeakMap()
  const baseRoot = {
    include() { return () => {} },
    register() { return () => {} },
    get(name) { return [runCode, ...extraTools].find(tool => tool.name === name) },
    getAll() { return [runCode, ...extraTools] },
  }

  const emit = (event) => {
    for (const handler of handlers.get(event) || []) handler()
  }

  const prompt = {
    async assemble({ scope }) {
      return {
        tools: ctx.tools.getAll(scope),
        sections: complete
          ? [{ name: 'persona' }]
          : [
            { name: 'ebbing-context', text: '' },
            { name: 'tools:ptc-only', text: sectionsByAgent.get(scope)?.get('tools:ptc-only')?.text || 'PTC_ONLY' },
            { name: 'tools:sdk', text: readAvailable ? 'sdk read' : 'sdk' },
          ],
      }
    },
    getSectionOrder(name) { return name === 'PTC_ONLY' ? 800 : 0 },
  }

  const registrations = {
    get(name) {
      if (name === 'session_event_read') return readAvailable ? readDef : undefined
      if (!restricted && !externalRestricted && name === 'compress') return compressDef
      if (!restricted && !externalRestricted && name === 'context_map') return mapDef
      return undefined
    },
    getAll() {
      return [
        runCode,
        ...(readAvailable ? [readDef] : []),
        ...(restricted || externalRestricted ? [] : [compressDef, mapDef]),
      ]
    },
  }

  const ctx = {
    tools: {
      getAll(scope) {
        if (failGetAll) throw new Error('tool snapshot unavailable')
        return baseRoot.getAll(scope)
      },
      get(name, scope) {
        return this.getAll(scope).find(tool => tool.name === name)
      },
      selectBaseRoot(scope) {
        const record = rootRecords.get(scope)
        return record && record.registry ? record.registry : baseRoot
      },
      roots: rootRecords,
      registrations,
      getRegistration(name) {
        if (name === 'session_event_read') return readAvailable ? readDef : undefined
        if (name === 'compress') return restricted || externalRestricted ? undefined : compressDef
        if (name === 'context_map') return restricted || externalRestricted ? undefined : mapDef
        return undefined
      },
      setRoot(next) {
        setRootCalls += 1
        const undoInclude = next.include?.(registrations)
        emit('tools/change')
        return () => {
          undoInclude?.()
          emit('tools/change')
        }
      },
      restrict() {
        restrictCalls += 1
        restricted = true
        emit('tools/change')
        return () => {
          restricted = false
          emit('tools/change')
        }
      },
    },
    emit(event) { emit(event) },
    agents: { list: () => [] },
    get(name) { return name === 'systemPrompt' ? prompt : undefined },
    on(event, handler) {
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
  }

  const makeAgent = (id) => {
    const agentSections = new Map()
    const agentPrompt = {
      section(section) {
        agentSections.set(section.name, section)
        emit('system-prompt/change')
        return () => {
          if (agentSections.get(section.name) === section) {
            agentSections.delete(section.name)
            emit('system-prompt/change')
          }
        }
      },
    }
    const next = {
      id,
      ctx: {
        tools: {
          setRoot: ctx.tools.setRoot,
          selectBaseRoot: ctx.tools.selectBaseRoot,
          roots: ctx.tools.roots,
          restrict: ctx.tools.restrict,
          getRegistration: ctx.tools.getRegistration,
          getAll: ctx.tools.getAll,
          get: ctx.tools.get,
        },
        systemPrompt: agentPrompt,
      }
    }
    sectionsByAgent.set(next, agentSections)
    return next
  }

  const agent = makeAgent('ptc-agent')

  const ptcHybrid = createPtcHybrid({ ctx, log: () => {}, getTools: () => tools })
  const gate = createModeGate({ ctx, config: cfg(), log: () => {}, ptcHybrid })
  return {
    agent,
    ctx,
    prompt,
    ptcHybrid,
    gate,
    get root() { return baseRoot },
    get restricted() { return restricted },
    get setRootCalls() { return setRootCalls },
    get restrictCalls() { return restrictCalls },
    get override() { return sectionsByAgent.get(agent)?.get('tools:ptc-only') || null },
    get tools() { return tools },
    get compressDef() { return compressDef },
    get mapDef() { return mapDef },
    setRead(value) { readAvailable = value },
    setExternalRestrict(value) { externalRestricted = value },
    setFailGetAll(value) { failGetAll = value },
    emit,
    replaceTools(next) { tools = next },
    addAgent(id) { return makeAgent(id) },
    addLegacyRoot(next) {
      const record = { registry: next }
      rootRecords.set(agent, record)
      return () => {
        if (record.registry === next) record.registry = undefined
      }
    },
  }
}

await check('PTC 直接注入：run_code 原样保留，EC 工具直接可见，SDK 绑定被 restrict', async () => {
  const h = makePtcHarness()
  h.gate.start()
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, true)
  assert.equal(mode.reason, 'works')
  assert.equal(h.setRootCalls, 0, '启停不安装或替换作用域 root')
  assert.equal(h.restricted, true, 'SDK bindings must hide EC while direct tools stay visible')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'compress', 'context_map'])
  assert.equal(h.root.get('run_code', h.agent).name, 'run_code')
  assert.equal(h.override?.text, PTC_HYBRID_PROMPT)
  assert.match(h.override.text, /`compress` and `context_map` are also directly callable tools/)
  assert.match(h.override.text, /Any other tools already listed directly remain directly callable/)
  assert.match(h.override.text, /all remaining tools are callable from inside `run_code`/)
  assert.equal(h.gate.generation, 0, '混入直接注入与提示覆盖不能触发自身重探')
  assert.equal(h.gate.works(h.agent), true)
  assert.equal(h.gate.promptText({ agent: h.agent }, () => 'EC_PROMPT'), 'EC_PROMPT')
  assert.equal(h.ctx.tools.get('session_event_read', h.agent), undefined, 'tools.get 只看 root 直接条目')
  assert.equal(h.gate.sessionReadable(h.agent), true, '读回判据必须同时认 PTC SDK 绑定')
  assert.equal(missingSessionQuery(h.ctx, { requireSessionQuery: true }, h.agent, h.gate), null)
  const again = await h.gate.ensure(h.agent, undefined, { force: true })
  assert.equal(again.works, true, '已启用的直接注入重探不能被误判成缺读回')
  assert.equal(again.reason, 'works')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'compress', 'context_map'])
  assert.equal(h.override?.text, PTC_HYBRID_PROMPT)
})

await check('PTC 直接注入 + complete persona：保持 no-op，不注入、不覆盖提示', async () => {
  const h = makePtcHarness({ complete: true })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'prompt-suppressed')
  assert.equal(h.setRootCalls, 0)

  assert.equal(h.restricted, true)
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 直接注入不绕过外部 restriction：已有工具 deny 时继续 no-op', async () => {
  const h = makePtcHarness({ externalRestrict: true })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-externally-restricted')
  assert.equal(h.setRootCalls, 0)

  assert.equal(h.override, null)
  assert.equal(h.restricted, true, 'unsupported PTC still applies its own hide restriction')
})

await check('PTC 直接注入运行中被外部 restriction 接管：回滚直接工具与提示覆盖', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  h.setExternalRestrict(true)
  const mode = await h.gate.ensure(h.agent, undefined, { force: true })
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-externally-restricted')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 直接注入缺 session_event_read：回滚直接工具，并保留准确原因', async () => {
  const h = makePtcHarness({ read: false })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'session-query-missing')
  assert.equal(h.setRootCalls, 0)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.restricted, true)
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 直接注入 stop：直接工具与提示覆盖撤掉，root 方法还原，restriction 撤销', async () => {
  const h = makePtcHarness()
  const beforeGet = Object.getOwnPropertyDescriptor(h.root, 'get')
  const beforeGetAll = Object.getOwnPropertyDescriptor(h.root, 'getAll')
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  h.gate.stop()
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.deepEqual(Object.getOwnPropertyDescriptor(h.root, 'get'), beforeGet)
  assert.deepEqual(Object.getOwnPropertyDescriptor(h.root, 'getAll'), beforeGetAll)
  assert.equal(h.override, null)
  assert.equal(h.restricted, false)
})

await check('PTC 直接注入 reload：新闸门重新包装同一 root，不调用 setRoot', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  const firstRoot = h.root
  const firstSetRootCalls = h.setRootCalls
  h.gate.stop()
  const nextHybrid = createPtcHybrid({ ctx: h.ctx, log: () => {}, getTools: () => h.tools })
  const nextGate = createModeGate({ ctx: h.ctx, config: cfg(), log: () => {}, ptcHybrid: nextHybrid })
  const mode = await nextGate.ensure(h.agent)
  assert.equal(mode.works, true)
  assert.equal(h.root, firstRoot, '重载必须包装同一个 base root，且不调用 setRoot')
  assert.equal(h.setRootCalls, firstSetRootCalls)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'compress', 'context_map'])
  assert.equal(h.override?.text, PTC_HYBRID_PROMPT)
})

await check('PTC 直接注入 disposal：还原 root 方法与提示覆盖', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  h.gate.forget(h.agent.id)

  assert.equal(h.override, null)
  assert.equal(h.restricted, false)
})

await check('PTC 直接注入 toolsChanged：重建后直接工具换成新定义', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  const nextTools = [
    { name: 'context_map', generation: 2 },
    { name: 'compress', generation: 2 },
  ]
  h.replaceTools(nextTools)
  h.ptcHybrid.toolsChanged()
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'context_map', 'compress'])
  assert.equal(h.root.get('compress', h.agent), nextTools[1])
  assert.equal(h.root.get('context_map', h.agent), nextTools[0])
})

await check('PTC 直接注入重探发现缺读回：已启用的直接工具也回滚', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  h.setRead(false)
  const mode = await h.gate.ensure(h.agent, undefined, { force: true })
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'session-query-missing')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 直接注入探测抛错：已启用的直接工具 fail-closed 回滚', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  h.prompt.assemble = async () => {
    const error = new Error('registry missing')
    error.code = 'TOOL_REGISTRY_UNAVAILABLE'
    throw error
  }
  const mode = await h.gate.ensure(h.agent, undefined, { force: true })
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'host-registry-missing')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 直接注入保留自定义根的全部直接工具：停用与重载都不吞工具', async () => {
  const extra = { name: 'project_lookup' }
  const h = makePtcHarness({ extraTools: [extra] })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, true)
  assert.equal(mode.reason, 'works')
  assert.equal(h.setRootCalls, 0)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'project_lookup', 'compress', 'context_map'])
  assert.equal(h.root.get('project_lookup', h.agent), extra, '自定义根的直接工具必须保持同一个定义对象')
  assert.equal(h.root.get('run_code', h.agent).name, 'run_code')
  assert.equal(h.override?.text, PTC_HYBRID_PROMPT)

  h.gate.stop()
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'project_lookup'])
  assert.equal(h.override, null)
  assert.equal(h.restricted, false)

  const nextHybrid = createPtcHybrid({ ctx: h.ctx, log: () => {}, getTools: () => h.tools })
  const nextGate = createModeGate({ ctx: h.ctx, config: cfg(), log: () => {}, ptcHybrid: nextHybrid })
  const nextMode = await nextGate.ensure(h.agent)
  assert.equal(nextMode.works, true)
  assert.equal(h.setRootCalls, 0, '重载重新包装同一 root，不调用 setRoot')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'project_lookup', 'compress', 'context_map'])
  assert.equal(h.root.get('project_lookup', h.agent), extra)
  nextGate.stop()
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'project_lookup'])
})

await check('PTC 直接注入避开原根同名工具：直接已有 compress/context_map 时不接管', async () => {
  for (const name of ['compress', 'context_map']) {
    const h = makePtcHarness({ extraTools: [{ name }] })
    const mode = await h.gate.ensure(h.agent)
    assert.equal(mode.works, false)
    assert.equal(mode.reason, 'ptc-tool-conflict')
    assert.equal(h.setRootCalls, 0)

    assert.equal(h.override, null)
    assert.equal(h.ptcHybrid.enable(h.agent, h.prompt), false, 'PtcHybrid 自己也要拒绝重名根')
    assert.equal(h.setRootCalls, 0)
  }
})

await check('PTC 直接注入首次安装后第二次 assemble 抛错：不留直接工具与提示覆盖', async () => {
  const h = makePtcHarness()
  const base = h.prompt.assemble
  let calls = 0
  h.prompt.assemble = async (arg) => {
    calls += 1
    if (calls === 2) throw new Error('second assemble exploded')
    return base(arg)
  }
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'probe-failed')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
  assert.equal(h.restricted, true)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 直接注入已启用后工具快照读失败：回滚直接工具', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  h.setFailGetAll(true)
  const mode = await h.gate.ensure(h.agent, undefined, { force: true })
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'probe-failed')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 直接注入重探等待期间外部 restriction 接管：同步 fail-closed', async () => {
  const h = makePtcHarness()
  h.gate.start()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  let release
  const base = h.prompt.assemble
  h.prompt.assemble = (arg) => new Promise((resolve, reject) => {
    release = () => Promise.resolve(base(arg)).then(resolve, reject)
  })
  h.setExternalRestrict(true)
  h.emit('tools/change')
  assert.equal(h.gate.works(h.agent), false, '工具表变化后不能等重探完成才隐藏')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(typeof release, 'function')
  release()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(h.gate.works(h.agent), false)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
})

await check('PTC 直接注入探测等待期间 agent 销毁：不重新安装直接注入', async () => {
  const h = makePtcHarness()
  let release
  const base = h.prompt.assemble
  h.prompt.assemble = (arg) => new Promise((resolve, reject) => {
    release = () => Promise.resolve(base(arg)).then(resolve, reject)
  })
  const pending = h.gate.ensure(h.agent)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(typeof release, 'function')
  h.gate.forget(h.agent.id)
  release()
  const mode = await pending
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'pending')
  assert.equal(h.setRootCalls, 0)

  assert.equal(h.override, null)
})

await check('PTC 直接注入 HMR：旧模块在途 probe 不得清理新模块复用的 root', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  let release
  let calls = 0
  const base = h.prompt.assemble
  h.prompt.assemble = (arg) => {
    calls += 1
    if (calls === 1) {
      return new Promise((resolve, reject) => {
        release = () => Promise.resolve(base(arg)).then(resolve, reject)
      })
    }
    return base(arg)
  }
  const oldProbe = h.gate.ensure(h.agent, undefined, { force: true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(typeof release, 'function')
  h.gate.stop()
  const nextHybrid = createPtcHybrid({ ctx: h.ctx, log: () => {}, getTools: () => h.tools })
  const nextGate = createModeGate({ ctx: h.ctx, config: cfg(), log: () => {}, ptcHybrid: nextHybrid })
  const nextMode = await nextGate.ensure(h.agent)
  assert.equal(nextMode.works, true)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name).sort(), ['compress', 'context_map', 'run_code'])
  assert.equal(h.override?.text, PTC_HYBRID_PROMPT)
  release()
  const oldResult = await oldProbe
  assert.equal(oldResult.reason, 'stopped')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name).sort(), ['compress', 'context_map', 'run_code'])
  assert.equal(h.override?.text, PTC_HYBRID_PROMPT)
  assert.equal(nextGate.works(h.agent), true)
  assert.equal(nextHybrid.isActive(h.agent), true)
})

await check('PTC 直接注入按 agent 隔离共享 root：关闭一个不影响另一个', async () => {
  const h = makePtcHarness()
  const second = h.addAgent('ptc-agent-2')
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  assert.equal(h.ptcHybrid.enable(second, h.prompt), true)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'compress', 'context_map'])
  assert.deepEqual(h.root.getAll(second).map(tool => tool.name), ['run_code', 'compress', 'context_map'])
  assert.deepEqual(h.root.getAll({ id: 'other' }).map(tool => tool.name), ['run_code'])
  h.ptcHybrid.disable(second)
  assert.deepEqual(h.root.getAll(second).map(tool => tool.name), ['run_code'])
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'compress', 'context_map'])
  assert.equal(h.ptcHybrid.isActive(second), false)
  h.gate.stop()
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
})

await check('PTC 直接注入缺少宿主根读口：保持 no-op，不退回 setRoot', async () => {
  const h = makePtcHarness()
  h.agent.ctx.tools.selectBaseRoot = undefined
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-root-unavailable')
  assert.equal(h.setRootCalls, 0)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
})

await check('PTC 直接注入迁移旧 pass-through root：移除旧根记录后再注入父根', async () => {
  const h = makePtcHarness()
  const legacyRunCode = { name: 'run_code' }
  const legacyRoot = {
    include() { return () => {} },
    register() { return () => {} },
    get(name) { return name === 'run_code' ? legacyRunCode : undefined },
    getAll() { return [legacyRunCode] },
  }
  const undoLegacy = h.addLegacyRoot(legacyRoot)
  h.agent[Symbol.for('dsh-ebbing-context.ptc-hybrid.v1')] = {
    root: legacyRoot,
    undoRoot: undoLegacy,
    promptUndo: null,
    active: false,
  }
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, true)
  assert.equal(h.setRootCalls, 0)
  assert.equal(h.agent.ctx.tools.roots.get(h.agent), undefined, '旧 agent 级 root 记录必须被移除')
  assert.equal(h.agent.ctx.tools.selectBaseRoot(h.agent), h.root, '必须回到父 root')
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code', 'compress', 'context_map'])
  h.gate.stop()
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
})

await check('PTC 异步装配期间外部 restriction 接管：旧探测不得产生任何注入副作用', async () => {
  const h = makePtcHarness()
  let injections = 0
  const realEnable = h.ptcHybrid.enable.bind(h.ptcHybrid)
  h.ptcHybrid.enable = (...args) => {
    injections += 1
    return realEnable(...args)
  }
  let release
  let first = true
  const base = h.prompt.assemble
  h.prompt.assemble = (arg) => {
    if (!first) return base(arg)
    first = false
    return new Promise((resolve, reject) => {
      release = () => Promise.resolve(base(arg)).then(resolve, reject)
    })
  }
  const pending = h.gate.ensure(h.agent)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(typeof release, 'function')
  h.setExternalRestrict(true)
  h.gate.invalidate()
  release()
  const result = await pending
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(injections, 0, '旧探测在失效后不能重新启用注入')
  assert.equal(result.works, false)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
  assert.equal(h.gate.reason(h.agent), 'ptc-externally-restricted')
})

await check('PTC 启用时读取 agent.systemPrompt 抛错：不留下包装、直接工具或提示覆盖', async () => {
  const h = makePtcHarness()
  let reads = 0
  Object.defineProperty(h.agent.ctx, 'systemPrompt', {
    configurable: true,
    get() {
      reads += 1
      throw new Error('prompt getter exploded')
    },
  })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-prompt-override-failed')
  assert.equal(h.override, null)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.equal(Object.getOwnPropertyDescriptor(h.root, Symbol.for('dsh-ebbing-context.ptc-direct-root.v1')), undefined)
  assert.equal(reads > 0, true)
  h.gate.stop()
  assert.equal(h.restricted, false)
})

await check('PTC 共享 root 的工具定义按模块 token 隔离：旧模块 toolsChanged 不覆盖新模块', async () => {
  const h = makePtcHarness()
  const second = h.addAgent('ptc-agent-2')
  const oldTools = [{ name: 'compress', generation: 1 }, { name: 'context_map', generation: 1 }]
  const newTools = [{ name: 'compress', generation: 2 }, { name: 'context_map', generation: 2 }]
  const oldHybrid = createPtcHybrid({ ctx: h.ctx, log: () => {}, getTools: () => oldTools })
  const newHybrid = createPtcHybrid({ ctx: h.ctx, log: () => {}, getTools: () => newTools })
  assert.equal(oldHybrid.enable(h.agent, h.prompt), true)
  assert.equal(newHybrid.enable(h.agent, h.prompt), true)
  assert.equal(newHybrid.enable(second, h.prompt), true)
  assert.equal(h.root.get('compress', h.agent), newTools[0])
  assert.equal(h.root.get('compress', second), newTools[0])

  oldHybrid.toolsChanged()
  assert.equal(h.root.get('compress', h.agent), newTools[0], '旧模块 toolsChanged 不能覆盖新模块 token 的定义')
  assert.equal(h.root.get('compress', second), newTools[0])
  assert.equal(h.root.get('context_map', h.agent), newTools[1])
  oldHybrid.stop()
  assert.equal(h.root.get('compress', h.agent), newTools[0], '旧模块 stop 不能还原新模块仍使用的 root 包装')
  assert.equal(h.root.get('compress', second), newTools[0])
  assert.equal(newHybrid.isActive(h.agent), true)
  assert.equal(newHybrid.isActive(second), true)
  newHybrid.stop()
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'])
  assert.deepEqual(h.root.getAll(second).map(tool => tool.name), ['run_code'])
})

await check('PTC 同 id 的新 agent 对象不继承旧对象的 works / isActive / sessionReadable', async () => {
  const h = makePtcHarness()
  assert.equal((await h.gate.ensure(h.agent)).works, true)
  const same = h.addAgent(h.agent.id)
  assert.equal(h.gate.works(same), false)
  assert.equal(h.ptcHybrid.isActive(same), false)
  assert.equal(h.gate.sessionReadable(same), false)
  assert.equal(h.gate.promptText({ agent: same }, () => 'PROMPT'), '')
  assert.equal(h.gate.promptText({ scope: same }, () => 'PROMPT'), '')

  const mode = await h.gate.ensure(same)
  assert.equal(mode.works, true)
  assert.equal(h.gate.works(h.agent), false, '旧对象的结果不能继承给新身份')
  assert.equal(h.ptcHybrid.isActive(h.agent), false)
  assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'], '旧对象的注入必须被清理')
  assert.equal(h.gate.works(same), true)
  assert.equal(h.ptcHybrid.isActive(same), true)
  assert.equal(h.gate.sessionReadable(same), true)
})

function derivedDefinition(def, layers = 1) {
  let current = def
  for (let i = 0; i < layers; i += 1) {
    const copy = Object.create(
      Object.getPrototypeOf(current),
      Object.getOwnPropertyDescriptors(current),
    )
    Object.defineProperty(copy, 'origin', {
      value: current,
      enumerable: true,
      configurable: true,
      writable: false,
    })
    current = copy
  }
  return current
}

function installDerivedView(h, derive) {
  // 动态读取 root：EC 注入会在这两个入口外面包一层并加入直接工具。
  const baseGet = (name, scope) => h.root.get(name, scope)
  const baseGetAll = (scope) => h.root.getAll(scope)
  const cache = new WeakMap()
  const deriveOnce = (definition, name) => {
    if (!definition || typeof definition !== 'object') return derive(definition, name)
    if (cache.has(definition)) return cache.get(definition)
    const result = derive(definition, name)
    cache.set(definition, result)
    return result
  }
  const get = (name, scope) => {
    const definition = baseGet(name, scope)
    return definition === undefined ? undefined : deriveOnce(definition, name)
  }
  const getAll = (scope) => baseGetAll(scope)
    .map((definition) => deriveOnce(definition, definition && definition.name))
    .filter(Boolean)
  h.ctx.tools.get = get
  h.ctx.tools.getAll = getAll
  h.agent.ctx.tools.get = get
  h.agent.ctx.tools.getAll = getAll
}

await check('PTC 最终视图是宿主 origin 派生副本：单层/多层链都仍可用', async () => {
  for (const layers of [1, 2]) {
    const h = makePtcHarness()
    installDerivedView(h, (definition) => derivedDefinition(definition, layers))
    const mode = await h.gate.ensure(h.agent)
    assert.equal(mode.works, true, `layers=${layers}`)
    assert.equal(mode.reason, 'works')
    assert.equal(h.override?.text, PTC_HYBRID_PROMPT)
    assert.deepEqual(h.root.getAll(h.agent).map((tool) => tool.name), ['run_code', 'compress', 'context_map'])
    assert.notEqual(h.ctx.tools.get('compress', h.agent), h.compressDef, '最终视图必须是派生副本')
    assert.equal(h.gate.works(h.agent), true)
    h.gate.stop()
  }
})

await check('PTC 派生后被策略隐藏 EC：判同名/归属冲突，清理注入且不发提示', async () => {
  const h = makePtcHarness()
  installDerivedView(h, (definition, name) => {
    if (name === 'compress' || name === 'context_map') return undefined
    return derivedDefinition(definition, 1)
  })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-tool-conflict')
  assert.equal(h.override, null)
  assert.deepEqual(h.root.getAll(h.agent).map((tool) => tool.name), ['run_code'])
  assert.equal(h.gate.works(h.agent), false)
  assert.equal(h.gate.promptText({ agent: h.agent }, () => 'EC'), '')
})

await check('PTC 归属链成环或只有 origin 指向自有对象但底层不是自有：不判 works', async () => {
  const h = makePtcHarness()
  installDerivedView(h, (definition, name) => {
    if (name !== 'compress' && name !== 'context_map') return derivedDefinition(definition, 1)
    const copy = derivedDefinition(definition, 1)
    Object.defineProperty(copy, 'origin', {
      value: copy,
      enumerable: true,
      configurable: true,
      writable: false,
    })
    return copy
  })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-tool-conflict')
  assert.equal(h.override, null)
  assert.deepEqual(h.root.getAll(h.agent).map((tool) => tool.name), ['run_code'])

  const foreignCompress = { name: 'compress' }
  const foreignMap = { name: 'context_map' }
  const foreignRead = { name: 'session_event_read' }
  const spoof = makePtcHarness({ extraTools: [foreignCompress, foreignMap, foreignRead] })
  Object.defineProperty(foreignCompress, 'origin', { value: spoof.compressDef, enumerable: true })
  Object.defineProperty(foreignMap, 'origin', { value: spoof.mapDef, enumerable: true })
  const spoofMode = await spoof.gate.ensure(spoof.agent)
  assert.equal(spoofMode.works, false)
  assert.equal(spoofMode.reason, 'ptc-tool-conflict')
  assert.equal(spoof.override, null)
})

await check('PTC 归属读取抛错：不误判 works，按可重试 probe-failed 处理', async () => {
  const h = makePtcHarness({
    extraTools: [{ name: 'compress' }, { name: 'context_map' }, { name: 'session_event_read' }],
  })
  const baseGetAll = h.ctx.tools.getAll.bind(h.ctx.tools)
  let reads = 0
  const flaky = (scope) => {
    reads += 1
    if (reads >= 3) throw new Error('ownership lookup failed')
    return baseGetAll(scope)
  }
  h.ctx.tools.getAll = flaky
  h.agent.ctx.tools.getAll = flaky
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'probe-failed')
  assert.equal(h.override, null)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 首读与注入后工具快照抛错：均按可重试失败清理，不发提示', async () => {
  const first = makePtcHarness({
    extraTools: [{ name: 'compress' }, { name: 'context_map' }, { name: 'session_event_read' }],
  })
  const firstBase = first.ctx.tools.getAll.bind(first.ctx.tools)
  let firstRead = true
  const failFirst = (scope) => {
    if (firstRead) {
      firstRead = false
      throw new Error('first snapshot failed')
    }
    return firstBase(scope)
  }
  first.ctx.tools.getAll = failFirst
  first.agent.ctx.tools.getAll = failFirst
  const failed = await first.gate.ensure(first.agent)
  assert.equal(failed.works, false)
  assert.equal(failed.reason, 'probe-failed')
  assert.equal(first.override, null)
  assert.equal(first.ptcHybrid.isActive(first.agent), false)
  assert.equal(first.gate.promptText({ agent: first.agent }, () => 'EC'), '')
  assert.equal(first.restricted, true, '首次快照失败也必须安装 restriction')
  assert.ok(first.restrictCalls >= 1)
  assert.equal(first.ctx.tools.getRegistration('compress', first.agent), undefined)
  assert.equal(first.ctx.tools.getRegistration('context_map', first.agent), undefined)
  const next = await first.gate.ensure(first.agent)
  assert.equal(next.works, false)
  assert.equal(next.reason, 'ptc-tool-conflict')
  assert.equal(first.gate.promptText({ agent: first.agent }, () => 'EC'), '')

  const after = makePtcHarness()
  const afterBase = after.ctx.tools.getAll.bind(after.ctx.tools)
  let reads = 0
  const failInjected = (scope) => {
    reads += 1
    if (reads === 3) throw new Error('post-injection snapshot failed')
    return afterBase(scope)
  }
  after.ctx.tools.getAll = failInjected
  after.agent.ctx.tools.getAll = failInjected
  const injected = await after.gate.ensure(after.agent)
  assert.equal(injected.works, false)
  assert.equal(injected.reason, 'probe-failed')
  assert.equal(after.override, null)
  assert.equal(after.restricted, true, '注入后快照失败必须保留 restriction')
  assert.equal(after.gate.promptText({ agent: after.agent }, () => 'EC'), '')
  assert.deepEqual(after.root.getAll(after.agent).map((tool) => tool.name), ['run_code'])
})

await check('PTC 近层注册面被第三方同名工具遮蔽：不按名字当成 EC', async () => {
  const h = makePtcHarness()
  const foreign = { name: 'compress', owner: 'foreign' }
  const original = h.ctx.tools.getRegistration
  h.ctx.tools.getRegistration = (name, agent) => (
    name === 'compress' ? foreign : original(name, agent)
  )
  h.agent.ctx.tools.getRegistration = h.ctx.tools.getRegistration
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-tool-conflict')
  assert.equal(h.override, null)
  assert.equal(h.ptcHybrid.isActive(h.agent), false)
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 根同时有 EC 两个同名工具：不判 works，标明同名冲突', async () => {
  const h = makePtcHarness({
    extraTools: [{ name: 'compress' }, { name: 'context_map' }, { name: 'session_event_read' }],
  })
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, false)
  assert.equal(mode.reason, 'ptc-tool-conflict')
  assert.match(modeReasonText(mode.reason), /同名/)
  assert.equal(h.override, null)
  assert.notEqual(h.root.get('compress', h.agent), h.compressDef, '原有同名工具不能被当成 EC')
  assert.equal(h.gate.works(h.agent), false)
})

await check('PTC 自定义 root 用访问器暴露 get/getAll：拒绝包装，停用不留残留', async () => {
  for (const variant of ['ignored-setter', 'backing-variable']) {
    const h = makePtcHarness()
    const originalGet = h.root.get
    const originalGetAll = h.root.getAll
    let storedGet = originalGet
    let storedGetAll = originalGetAll
    if (variant === 'ignored-setter') {
      Object.defineProperty(h.root, 'get', {
        configurable: true, enumerable: false, get: () => originalGet, set: () => {},
      })
      Object.defineProperty(h.root, 'getAll', {
        configurable: true, enumerable: false, get: () => storedGetAll, set: (value) => { storedGetAll = value },
      })
    } else {
      Object.defineProperty(h.root, 'get', {
        configurable: true, enumerable: false, get: () => storedGet, set: (value) => { storedGet = value },
      })
      Object.defineProperty(h.root, 'getAll', {
        configurable: true, enumerable: false, get: () => storedGetAll, set: (value) => { storedGetAll = value },
      })
    }
    const mode = await h.gate.ensure(h.agent)
    assert.equal(mode.works, false, variant)
    assert.equal(mode.reason, 'ptc-root-unavailable', variant)
    assert.equal(h.override, null, variant)
    assert.deepEqual(h.root.getAll(h.agent).map(tool => tool.name), ['run_code'], variant)
    assert.equal(h.root.get('run_code', h.agent).name, 'run_code', variant)
    assert.equal(Object.getOwnPropertyDescriptor(h.root, Symbol.for('dsh-ebbing-context.ptc-direct-root.v1')), undefined, variant)
    h.gate.stop()
  }
})

await check('PTC 停用只还原自己的包装：不覆盖后来叠加的第三方 get', async () => {
  const h = makePtcHarness()
  const originalGetAll = h.root.getAll
  const mode = await h.gate.ensure(h.agent)
  assert.equal(mode.works, true)
  const ecGet = h.root.get
  const thirdParty = function thirdPartyGet(name, scope) {
    return ecGet.call(this, name, scope)
  }
  h.root.get = thirdParty
  h.gate.stop()
  assert.equal(h.root.get, thirdParty, '第三方后来加的包装不能被 EC 还原覆盖')
  assert.equal(h.root.getAll, originalGetAll, '没被第三方接管的 getAll 必须精确还原')
  assert.equal(h.root.get('run_code', h.agent).name, 'run_code')
  assert.equal(h.root.get('compress', h.agent), undefined)
  assert.equal(Object.getOwnPropertyDescriptor(h.root, Symbol.for('dsh-ebbing-context.ptc-direct-root.v1')), undefined)
})

await check('PTC 非访问器 root 吞掉赋值：赋值落地校验必须拒绝包装', async () => {
  const h = makePtcHarness()
  const originalGet = h.root.get
  const originalGetAll = h.root.getAll
  const swallowing = new Proxy(h.root, {
    set(target, property, value) {
      if (property === 'get' || property === 'getAll') return true
      return Reflect.set(target, property, value)
    },
  })
  h.agent.ctx.tools.selectBaseRoot = () => swallowing
  const enabled = h.ptcHybrid.enable(h.agent, h.prompt)
  assert.equal(enabled, false)
  assert.equal(h.ptcHybrid.lastFailure, 'ptc-root-unavailable')
  assert.equal(h.override, null)
  assert.equal(h.root.get, originalGet, '赋值被吞掉时原方法必须保持原样')
  assert.equal(h.root.getAll, originalGetAll)
  assert.equal(Object.getOwnPropertyDescriptor(h.root, Symbol.for('dsh-ebbing-context.ptc-direct-root.v1')), undefined)
})

await check('PTC 原 root 缺 run_code：拒绝注入，保留原直接工具', async () => {
  const h = makePtcHarness()
  const projectLookup = { name: 'project_lookup' }
  h.root.getAll = () => [projectLookup]
  h.root.get = (name) => (name === 'project_lookup' ? projectLookup : undefined)
  const enabled = h.ptcHybrid.enable(h.agent, h.prompt)
  assert.equal(enabled, false)
  assert.equal(h.ptcHybrid.lastFailure, 'ptc-root-unavailable')
  assert.equal(h.override, null)
  assert.deepEqual(h.root.getAll(h.agent), [projectLookup])
  assert.equal(h.ptcHybrid.isActive(h.agent), false)
  assert.equal(Object.getOwnPropertyDescriptor(h.root, Symbol.for('dsh-ebbing-context.ptc-direct-root.v1')), undefined)
})

await check('PTC 迁移旧 pass-through root：父 root 不存在时恢复记录并拒绝', async () => {
  const h = makePtcHarness()
  const legacyRunCode = { name: 'run_code' }
  const legacyRoot = {
    include() { return () => {} },
    register() { return () => {} },
    get(name) { return name === 'run_code' ? legacyRunCode : undefined },
    getAll() { return [legacyRunCode] },
  }
  h.addLegacyRoot(legacyRoot)
  let undoRootCalls = 0
  h.agent[Symbol.for('dsh-ebbing-context.ptc-hybrid.v1')] = {
    root: legacyRoot,
    undoRoot: () => { undoRootCalls += 1 },
    promptUndo: null,
    active: false,
  }
  const originalSelect = h.agent.ctx.tools.selectBaseRoot
  h.agent.ctx.tools.selectBaseRoot = (scope) => {
    const root = originalSelect(scope)
    return root === legacyRoot ? legacyRoot : undefined
  }
  const migrated = h.ptcHybrid.migrateLegacyRoot(h.agent, h.agent.ctx.tools)
  assert.equal(migrated, false)
  assert.equal(h.agent.ctx.tools.roots.get(h.agent).registry, legacyRoot, '父 root 不存在时必须恢复旧记录')
  assert.equal(h.agent[Symbol.for('dsh-ebbing-context.ptc-hybrid.v1')].root, legacyRoot)
  assert.equal(undoRootCalls, 0, '没有可用父 root 时不能执行旧根卸载')
})

await check('自定义接口异常：restrict 无效果或单查隐藏时不能判 works', async () => {
  const noop = makePtcHarness()
  noop.gate.start()
  noop.agent.ctx.tools.restrict = () => () => {}
  const noopMode = await noop.gate.ensure(noop.agent)
  assert.equal(noopMode.works, false)
  assert.equal(noopMode.reason, 'host-hide-unavailable')
  assert.equal(noop.ptcHybrid.isActive(noop.agent), false)
  assert.equal(noop.gate.works(noop.agent), false)
  assert.equal(noop.override, null)

  const hideGet = makePtcHarness()
  const originalGet = hideGet.agent.ctx.tools.get
  hideGet.agent.ctx.tools.get = function (name, scope) {
    if (name === 'compress') return undefined
    return originalGet.call(hideGet.agent.ctx.tools, name, scope)
  }
  hideGet.gate.start()
  const hiddenMode = await hideGet.gate.ensure(hideGet.agent)
  assert.equal(hiddenMode.works, false, '最终 getAll 有而单查 get 没有时不能宣称直接可调用')
  assert.notEqual(hiddenMode.reason, 'works')
  assert.equal(hideGet.ptcHybrid.isActive(hideGet.agent), false)
  assert.equal(hideGet.gate.works(hideGet.agent), false)
  assert.equal(hideGet.override, null)
})

await check('PTC 最终读回必须稳定同一对象：稳定包装可调度、每次克隆与缺单查拒绝', async () => {
  const stable = makePtcHarness()
  const st = stable.agent.ctx.tools
  const stableAll = st.getAll.bind(st)
  const stableCache = new Map()
  const stableWrap = (tool) => {
    if (!tool || tool.name === 'run_code') return tool
    if (!stableCache.has(tool)) stableCache.set(tool, { ...tool, origin: tool })
    return stableCache.get(tool)
  }
  st.getAll = (scope) => stableAll(scope).map(stableWrap)
  st.get = (name, scope) => stableWrap(stable.root.get(name, scope))
  stable.ctx.tools.getAll = st.getAll
  stable.ctx.tools.get = st.get
  stable.gate.start()
  const stableMode = await stable.gate.ensure(stable.agent)
  const stableStepDeclares = (() => {
    const list = st.getAll(stable.agent)
    const one = st.get('compress', stable.agent)
    return !!one && list.includes(one)
  })()
  assert.equal(stableMode.works, true, '稳定复用的包装对象仍应可启用')
  assert.equal(stableStepDeclares, true, '稳定包装对象必须与 getAll 最终项严格相同并可被声明')
  stable.gate.stop()

  const cloned = makePtcHarness()
  const ct = cloned.agent.ctx.tools
  const clonedAll = ct.getAll.bind(ct)
  ct.getAll = (scope) => clonedAll(scope).map((tool) => (
    !tool || tool.name === 'run_code' ? tool : { ...tool, origin: tool }))
  ct.get = (name, scope) => {
    const tool = cloned.root.get(name, scope)
    return !tool || tool.name === 'run_code' ? tool : { ...tool, origin: tool }
  }
  cloned.ctx.tools.getAll = ct.getAll
  cloned.ctx.tools.get = ct.get
  cloned.gate.start()
  const clonedMode = await cloned.gate.ensure(cloned.agent)
  assert.equal(clonedMode.works, false, '每次新建包装的对象不能被判为可调度')
  assert.equal(clonedMode.reason, 'probe-failed')
  assert.equal(cloned.ptcHybrid.isActive(cloned.agent), false)
  assert.equal(cloned.override, null)
  cloned.gate.stop()

  const missing = makePtcHarness()
  delete missing.agent.ctx.tools.get
  delete missing.ctx.tools.get
  missing.gate.start()
  const missingMode = await missing.gate.ensure(missing.agent)
  assert.equal(missingMode.works, false, '缺单查 get 时不能跳过硬验')
  assert.equal(missingMode.reason, 'probe-failed')
  assert.equal(missing.ptcHybrid.isActive(missing.agent), false)
  assert.equal(missing.override, null)
  missing.gate.stop()
})

console.log(`mode 测试全部通过（${passed} 项）`)
