// 模型零痕迹模式闸门：判断一个 agent 所在会话是否真的能使用本插件。
//
// 判据不是 preset 名字，而是模型真正会看到的东西：
//   · tools/assemble 里有没有 compress + context_map；
//   · 系统提示里有没有 ebbing-context 段（complete persona 会整段拿掉）；
//   · requireSessionQuery 时有没有会话搜索工具。
//
// 实现分两条宿主路径：
//   · 0.2.2-rc.4/rc.5：tools.register(def, { when }) —— when:false 同时排除模型声明、PTC SDK 与 dispatch；
//   · 0.2.3-alpha.1 起（alpha.1/alpha.2/alpha.3/alpha.4、0.3.0-*），以及 0.2.2-rc.4 之前的旧宿主：没有 when，用
//     agent.ctx.tools.restrict() 把全局工具在该 agent 作用域隐藏。
//
// 探测在 agent/created（及其后的 change 事件）做；失败/过期时 pre-step、收尾、超窗也会补探。
// when / prompt section 只读 cache，不在条件里做探测、不抛错。探测失败按“不支持”处理：
// 隐藏工具、清空提示，绝不阻断会话，并保留下一次重试。

export const MODE_DENY = ['compress', 'context_map']
export const MODE_TOOLS = ['compress', 'context_map']
export const MODE_PROMPT_SECTION = 'ebbing-context'
// 压缩可逆只依赖“按事件号读回”：session_event_read 在 session-query 的
// openAt:never 下仍可用；session_event_search 只是检索加分项，启用了全文搜索
// 才工作。不要把“搜索索引关闭”误判成“读不回原文”。
export const MODE_SESSION_TOOLS = ['session_event_read']

const REASON_TEXT = {
  works: '可用',
  'ptc-presentation': 'PTC 只有 run_code，工具没有直接暴露',
  'prompt-suppressed': '系统提示被 complete persona 覆盖',
  'tools-missing': '工具注册表里没有 compress/context_map',
  'session-query-missing': '缺少会话读回工具 session_event_read',
  'system-prompt-missing': '宿主没有 systemPrompt 服务，无法做零痕迹探测',
  'host-executor-missing': '宿主没有可用的工具执行器（executor）',
  'host-registry-missing': '宿主没有可用的工具注册表 root（native/PTC）',
  'host-hide-unavailable': '宿主没有可用的工具隐藏接口（when/restrict）',
  'probe-failed': '能力探测失败',
  pending: '尚未判定',
  unknown: '尚未判定',
  stopped: '插件已卸载',
}

export function modeReasonText(reason) {
  return REASON_TEXT[reason] || String(reason || '尚未判定')
}

export function agentIdOf(value) {
  if (typeof value === 'string' && value.length > 0) return value
  if (!value || typeof value !== 'object') return null
  if (typeof value.id === 'string' && value.id.length > 0) return value.id
  const session = value.session
  if (session && typeof session.id === 'string' && session.id.length > 0) return session.id
  return null
}

/**
 * Host 组合的空转观测：agentLoop/llm 不是 EC 的硬 inject（否则缺了会连
 * /context-status 都注册不了），但缺了 EC 不会有会话可服务。返回人读的
 * 缺失列表；不抛错、不改状态。
 */
export function hostMissing(ctx) {
  const missing = []
  for (const name of ['agentLoop', 'llm']) {
    try {
      if (!ctx || typeof ctx.get !== 'function' || !ctx.get(name)) missing.push(name)
    } catch {
      missing.push(name)
    }
  }
  return missing
}

export function agentIdFromContext(context) {
  if (!context || typeof context !== 'object') return null
  const direct = agentIdOf(context.agent)
  if (direct) return direct
  const session = context.session
  if (session && typeof session.id === 'string' && session.id.length > 0) return session.id
  const scope = context.scope
  if (scope && typeof scope.id === 'string' && scope.id.length > 0) return scope.id
  return null
}

/**
 * @param {object} options
 * @param {object} options.ctx Cordis 根上下文。
 * @param {object} options.config 运行时配置（requireSessionQuery 会被读取）。
 * @param {(event: string, data?: object) => void} [options.log]
 */
export function createModeGate({ ctx, config, log }) {
  return new ModeGate(ctx, config, log)
}

class ModeGate {
  constructor(ctx, config, log) {
    this.ctx = ctx
    this.config = config
    this.log = log
    this.entries = new Map()
    this.suppressChange = false
    this.scheduled = false
    this.stopped = false
    this.started = false
    this.generation = 0
    this.prompt = null
    this.available = false
    this.supportsWhen = false
    this.supportsRestrict = false
    this.usesLegacy = false
    this.refreshPrompt()
  }

  /** 配置热更新/插件重载时重读 systemPrompt 服务，避免一直用构造时的旧实例。 */
  refreshPrompt() {
    let prompt = null
    try {
      prompt = this.ctx && typeof this.ctx.get === 'function' ? this.ctx.get('systemPrompt') : null
    } catch {
      prompt = null
    }
    this.prompt = prompt
    this.available = !!(prompt && typeof prompt.assemble === 'function')

    const tools = this.ctx && this.ctx.tools
    const hasGetAll = !!(tools && typeof tools.getAll === 'function')
    const hasResolve = !!(tools && typeof tools.resolve === 'function')
    this.supportsWhen = !hasGetAll && hasResolve
    this.supportsRestrict = !!(tools && typeof tools.restrict === 'function')
    this.usesLegacy = this.available && !this.supportsWhen
    return this.available
  }

  /** 没有 systemPrompt 就是 Host 接口不全：一律按不可用收住，绝不 fail-open。 */
  works(agentOrId) {
    if (!this.available) return false
    const id = agentIdOf(agentOrId)
    if (!id) return false
    return this.entries.get(id)?.works === true
  }

  reason(agentOrId) {
    if (!this.available) return 'system-prompt-missing'
    const id = agentIdOf(agentOrId)
    return (id && this.entries.get(id)?.reason) || 'unknown'
  }

  needsProbe(agentOrId) {
    if (!this.available) return false
    const id = agentIdOf(agentOrId)
    if (!id) return false
    const entry = this.entries.get(id)
    return !entry || entry.stale === true
      || entry.reason === 'probe-failed'
      || entry.reason === 'pending'
      || entry.reason === 'unknown'
  }

  /** 0.2.2-rc.4/rc.5 的按步可见性；没有 when 的路径（含 0.3.0-rc.4）返回 undefined，走 restrict。 */
  toolOptions() {
    if (!this.supportsWhen) return undefined
    if (!this.available) return { when: () => false }
    return { when: ({ agent }) => this.works(agent) }
  }

  /** 零痕迹必须有隐藏手段：when 按步生效，旧宿主只能 restrict 到 agent 作用域。 */
  canHide(agent) {
    if (this.supportsWhen) return true
    const target = agent && agent.ctx && agent.ctx.tools
    return !!(target && typeof target.restrict === 'function')
  }

  /** prompt section 用：支持时返回原文，不支持/未判定时返回空串。 */
  promptText(context, full) {
    if (!this.available) return ''
    const id = agentIdFromContext(context)
    return id && this.works(id) ? full() : ''
  }

  /** 工具 execute 的兜底；正常情况下工具已被隐藏，不应该走到这里。 */
  blocked(agentOrId) {
    if (!this.available) return 'system-prompt-missing'
    if (this.works(agentOrId)) return null
    return this.reason(agentOrId)
  }

  forget(agentOrId) {
    const id = agentIdOf(agentOrId)
    if (!id) return
    const entry = this.entries.get(id)
    if (entry) this.liftRestriction(entry)
    this.entries.delete(id)
  }

  /** 插件卸载时撤掉所有 scoped restriction，别把 alpha.4 的 agent 永久锁在隐藏状态。 */
  stop() {
    this.stopped = true
    this.scheduled = false
    for (const entry of this.entries.values()) this.liftRestriction(entry)
    this.entries.clear()
  }

  start() {
    if (this.started || this.stopped || !this.available
      || !this.ctx || typeof this.ctx.on !== 'function') return
    this.started = true
    this.ctx.on('agent/created', async (payload) => {
      try {
        await this.ensure(payload && payload.agent)
      } catch {
        // ensure() 自己兜底；这里是最后一道防线：绝不让探测失败拖垮 agent 创建。
      }
    })
    this.ctx.on('tools/change', () => {
      if (!this.suppressChange) this.invalidate()
    })
    this.ctx.on('system-prompt/change', () => this.invalidate())
    this.ctx.on('loader/volatile-update', () => this.invalidate())

    // 插件热加载/重载时已经活着的 agent 不会再发 agent/created；补一次。
    for (const agent of this.liveAgents()) void this.ensure(agent)
  }

  invalidate() {
    if (this.stopped || !this.available) return
    this.generation += 1
    for (const entry of this.entries.values()) entry.stale = true
    this.scheduleReprobe()
  }

  scheduleReprobe() {
    if (this.stopped || !this.available || this.scheduled) return
    this.scheduled = true
    const run = () => {
      this.scheduled = false
      if (this.stopped) return
      for (const agent of this.liveAgents()) {
        void this.ensure(agent, undefined, { force: true })
      }
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(run)
    else Promise.resolve().then(run)
  }

  liveAgents() {
    try {
      const agents = this.ctx && this.ctx.agents
      return agents && typeof agents.list === 'function' ? agents.list() : []
    } catch {
      return []
    }
  }

  // `_signal` 保留形参只为兼容既有调用点（测试用 ensure(agent, undefined, {force})）；
  // scope-only 探测不把步 signal 传给 assemble，allow 判定不应受某一步取消影响。
  ensure(agent, _signal, options = {}) {
    if (this.stopped) return Promise.resolve({ works: false, reason: 'stopped' })
    if (!this.available) return Promise.resolve({ works: false, reason: 'system-prompt-missing' })
    const id = agentIdOf(agent)
    if (!id) return Promise.resolve({ works: false, reason: 'probe-failed' })

    let entry = this.entries.get(id)
    if (!entry) {
      entry = { works: false, reason: 'pending', stale: true, promise: null, undo: null, hideFailed: false }
      this.entries.set(id, entry)
    }
    if (entry.promise) return entry.promise
    if (!options.force && !entry.stale
      && entry.reason !== 'pending' && entry.reason !== 'unknown' && entry.reason !== 'probe-failed') {
      return Promise.resolve({ works: entry.works, reason: entry.reason })
    }

    const generation = this.generation
    const promise = this.probeAndApply(agent, entry, generation).catch((error) => {
      // probeAndApply 正常应自兜；这里是最后一道防线：探测失败也绝不拒绝，
      // 否则 agent/created 的 await 会把创建拖垮，pre-step 的 void 会留下未处理拒绝。
      this.safeLog('mode-probe-failed', {
        agent: id,
        error: String((error && error.message) || error),
      })
      entry.works = false
      entry.reason = 'probe-failed'
      entry.stale = false
      if (this.usesLegacy && this.supportsRestrict) this.applyRestriction(agent, entry)
      return { works: false, reason: 'probe-failed' }
    })
    entry.promise = promise
    promise.finally(() => {
      if (entry.promise === promise) entry.promise = null
      // invalidate 可能发生在探测 await 期间；上一轮 scheduleReprobe 的微任务
      // 会看到旧 promise 而直接返回，所以探测收尾后要再补一次。
      if (entry.stale && !this.stopped) this.scheduleReprobe()
    })
    return promise
  }

  async probeAndApply(agent, entry, generation) {
    if (this.stopped) return { works: false, reason: 'stopped' }
    const id = agentIdOf(agent)
    const mode = await this.probe(agent, entry)
    if (this.stopped) return { works: false, reason: 'stopped' }
    if (!id || this.entries.get(id) !== entry) {
      return { works: false, reason: 'pending' }
    }
    if (generation !== this.generation) {
      // 探测期间世界变了：这次结论不可信。按不支持先把表面收住，microtask 再重探。
      entry.works = false
      entry.reason = 'pending'
      entry.stale = true
      if (this.usesLegacy && this.supportsRestrict) this.applyRestriction(agent, entry)
      this.scheduleReprobe()
      return { works: false, reason: 'pending' }
    }
    entry.works = mode.works === true
    entry.reason = mode.reason
    entry.stale = false
    return mode
  }

  async probe(agent, entry) {
    if (this.stopped) return { works: false, reason: 'stopped' }
    const id = agentIdOf(agent)
    // 每次探测重新验证隐藏手段；上一轮的失败不能永久粘住。
    entry.hideFailed = false

    // legacy 宿主：restriction 只影响工具，不影响 sections。工具名在同步窗口内抓快照，
    // 然后立刻把 restriction 装回去，再 await assemble——避免 lift 跨 await 的瞬态窗口。
    let toolNames = null
    const canSnapshot = this.usesLegacy && this.supportsRestrict
      && this.ctx && this.ctx.tools && typeof this.ctx.tools.getAll === 'function'
    if (canSnapshot) {
      const hadRestriction = !!entry.undo
      if (hadRestriction) this.liftRestriction(entry)
      try {
        toolNames = this.snapshotToolNames(agent)
      } finally {
        if (hadRestriction) this.applyRestriction(agent, entry)
      }
      // 已有 restriction 却读不出工具快照：不能拿受限的 assembly 冒充“工具缺失”。
      if (hadRestriction && toolNames === null) return { works: false, reason: 'probe-failed' }
    } else if (this.usesLegacy && this.supportsRestrict) {
      this.liftRestriction(entry)
    }

    let mode
    try {
      // 只带 scope：working-directory 的 assemble 监听在 context.agent 为空时
      // 直接 next()，不会触发 ensure/写 workspace-root。判据只看 scope 上的
      // 工具注册面与 sections，不需要 agent/session。
      const assembly = await this.prompt.assemble({ scope: agent })
      mode = this.judge(assembly, toolNames)
    } catch (error) {
      // 执行器/注册表缺失是 Host 组合缺口，不是瞬态探测失败；原因码分开，
      // /context-status 才能告诉用户该补什么，而不是让人反复重试。
      const code = error && (error.code || error.name)
      const reason = code === 'TOOL_EXECUTOR_UNAVAILABLE'
        ? 'host-executor-missing'
        : code === 'TOOL_REGISTRY_UNAVAILABLE'
          ? 'host-registry-missing'
          : 'probe-failed'
      mode = { works: false, reason }
    }

    if (this.stopped) return { works: false, reason: 'stopped' }
    if (id && this.entries.get(id) !== entry) return { works: false, reason: 'pending' }
    // 两种隐藏机制都不可用时，不能把“工具仍可见、execute 再拒”当作零痕迹；
    // 显式失败并给原因码，/context-status 才能告诉用户宿主缺了什么。
    if (mode.works && (!this.canHide(agent) || entry.hideFailed)) {
      this.safeLog('mode-hide-unavailable', { agent: id })
      mode = { works: false, reason: 'host-hide-unavailable' }
    }
    if (this.usesLegacy && this.supportsRestrict) {
      if (mode.works) this.liftRestriction(entry)
      else this.applyRestriction(agent, entry)
    }
    return mode
  }

  snapshotToolNames(agent) {
    try {
      const entries = this.ctx.tools.getAll(agent)
      if (!Array.isArray(entries)) return null
      return entries.map((tool) => tool && tool.name).filter(Boolean)
    } catch {
      return null
    }
  }

  judge(assembly, toolNames = null) {
    const tools = new Set(Array.isArray(toolNames)
      ? toolNames
      : Array.isArray(assembly && assembly.tools)
        ? assembly.tools.map((tool) => tool && tool.name).filter(Boolean)
        : [])
    const sections = new Set(Array.isArray(assembly && assembly.sections)
      ? assembly.sections.map((section) => section && section.name).filter(Boolean)
      : [])

    const hasTools = MODE_TOOLS.every((name) => tools.has(name))
    if (!hasTools) {
      return { works: false, reason: tools.has('run_code') ? 'ptc-presentation' : 'tools-missing' }
    }
    if (!sections.has(MODE_PROMPT_SECTION)) {
      return { works: false, reason: 'prompt-suppressed' }
    }
    if (this.config.requireSessionQuery && !MODE_SESSION_TOOLS.every((name) => tools.has(name))) {
      return { works: false, reason: 'session-query-missing' }
    }
    return { works: true, reason: 'works' }
  }

  applyRestriction(agent, entry) {
    if (this.stopped || !this.supportsRestrict || !entry || entry.undo) return
    const id = agentIdOf(agent)
    if (id && this.entries.get(id) !== entry) return
    const target = agent && agent.ctx && agent.ctx.tools
    if (!target || typeof target.restrict !== 'function') {
      entry.hideFailed = true
      entry.works = false
      entry.reason = 'host-hide-unavailable'
      entry.stale = false
      this.safeLog('mode-restrict-unavailable', { agent: agentIdOf(agent) })
      return
    }
    const previous = this.suppressChange
    this.suppressChange = true
    try {
      const undo = target.restrict({ deny: MODE_DENY })
      if (typeof undo === 'function') entry.undo = undo
      entry.hideFailed = false
    } catch (error) {
      entry.hideFailed = true
      entry.works = false
      entry.reason = 'host-hide-unavailable'
      entry.stale = false
      this.safeLog('mode-restrict-failed', {
        agent: agentIdOf(agent),
        error: String((error && error.message) || error),
      })
    } finally {
      this.suppressChange = previous
    }
  }

  liftRestriction(entry) {
    if (!entry || !entry.undo) return
    const undo = entry.undo
    entry.undo = null
    const previous = this.suppressChange
    this.suppressChange = true
    try {
      undo()
    } catch (error) {
      this.safeLog('mode-restrict-lift-failed', { error: String((error && error.message) || error) })
    } finally {
      this.suppressChange = previous
    }
  }

  safeLog(event, data) {
    try {
      if (typeof this.log === 'function') this.log(event, data)
    } catch {}
  }
}
