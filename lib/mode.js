// 模型零痕迹模式闸门：判断一个 agent 所在会话是否真的能使用本插件。
//
// 判据不是 preset 名字，而是模型真正会看到的东西：
//   · tools/assemble 里有没有 compress + context_map；
//   · 系统提示里有没有 ebbing-context 段（complete persona 会整段拿掉）；
//   · requireSessionQuery 时有没有会话搜索工具。
//
// 宿主的能力差异（有没有 when、能否 restrict、能否先抓工具快照）由 lib/host/tools.js
// 适配层判断；本模块是核心状态机，只决定何时探测、何时走按步可见性、何时装/撤 restriction。
//
// 探测在 agent/created（及其后的 change 事件）做；失败/过期时 pre-step、收尾、超窗也会补探。
// when / prompt section 只读 cache，不在条件里做探测、不抛错。探测失败按“不支持”处理：
// 隐藏工具、清空提示，绝不阻断会话，并保留下一次重试。

import {
  toolVisibilityOf,
  canReadToolIndex,
  readToolIndexNames,
  hasTool,
  canRestrictAgentTools,
  restrictAgentTools,
  isRestrictUnavailable,
} from './host/index.js'

export const MODE_DENY = ['compress', 'context_map']
export const MODE_TOOLS = ['compress', 'context_map']
export const MODE_PROMPT_SECTION = 'ebbing-context'
// 压缩可逆只依赖“按事件号读回”：session_event_read 在 session-query 的
// openAt:never 下仍可用；session_event_search 只是检索加分项，启用了全文搜索
// 才工作。不要把“搜索索引关闭”误判成“读不回原文”。
export const MODE_SESSION_TOOLS = ['session_event_read']

const REASON_TEXT = {
  works: '可用',
  'ptc-presentation': 'PTC 会话当前未启用 EC（工具入口或注入条件不满足）',
  'ptc-root-unavailable': 'PTC 宿主缺少可用的直接工具注入接口，或当前根无法安全包装/恢复',
  'ptc-tool-conflict': 'PTC 根直接提供了同名 compress/context_map 工具，且不属于 EC（同名冲突）',
  'ptc-externally-restricted': 'PTC 会话中 EC 工具被其他插件或预设的 restriction 隐藏',
  'ptc-prompt-override-failed': 'PTC 提示覆盖无法安装（agent 的 systemPrompt 服务不可用或注册失败）',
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

// 带 ctx 的完整 agent 对象才是真正的身份；只带 id 的短生命周期代理
// （命令、测试、宿主回调）按 id 指向同一会话。两个不同的完整对象同 id
// 视为新身份，不能让新对象继承旧对象的可用缓存。
function distinctAgentObject(candidate, cached) {
  return !!(candidate && cached && typeof candidate === 'object' && typeof cached === 'object'
    && candidate !== cached && candidate.ctx)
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
export function createModeGate({ ctx, config, log, ptcHybrid }) {
  return new ModeGate(ctx, config, log, ptcHybrid)
}

class ModeGate {
  constructor(ctx, config, log, ptcHybrid) {
    this.ctx = ctx
    this.config = config
    this.log = log
    this.ptcHybrid = ptcHybrid || null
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

    const visibility = toolVisibilityOf(this.ctx)
    this.supportsWhen = visibility.supportsWhen
    this.supportsRestrict = visibility.supportsRestrict
    this.usesLegacy = this.available && !this.supportsWhen
    return this.available
  }

  /** 没有 systemPrompt 就是 Host 接口不全：一律按不可用收住，绝不 fail-open。 */
  works(agentOrId) {
    if (!this.available) return false
    const id = agentIdOf(agentOrId)
    if (!id) return false
    const entry = this.entries.get(id)
    if (distinctAgentObject(agentOrId, entry && entry.agent)) return false
    return entry?.works === true
  }

  reason(agentOrId) {
    if (!this.available) return 'system-prompt-missing'
    const id = agentIdOf(agentOrId)
    const entry = id && this.entries.get(id)
    if (!entry) return 'unknown'
    if (distinctAgentObject(agentOrId, entry.agent)) return 'pending'
    return entry.reason || 'unknown'
  }

  needsProbe(agentOrId) {
    if (!this.available) return false
    const id = agentIdOf(agentOrId)
    if (!id) return false
    const entry = this.entries.get(id)
    if (distinctAgentObject(agentOrId, entry && entry.agent)) return true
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
    return canRestrictAgentTools(agent)
  }

  /** prompt section 用：支持时返回原文，不支持/未判定时返回空串。 */
  promptText(context, full) {
    if (!this.available) return ''
    const scoped = context && (
      context.agent && typeof context.agent === 'object'
        ? context.agent
        : context.scope && typeof context.scope === 'object' ? context.scope : null
    )
    const allowed = scoped ? this.works(scoped) : this.works(agentIdFromContext(context))
    return allowed ? full() : ''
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
    if (entry && distinctAgentObject(agentOrId, entry.agent)) return
    if (entry) {
      entry.disposed = true
      entry.hybridArmed = false
    }
    if (this.ptcHybrid && typeof this.ptcHybrid.forget === 'function') {
      const previous = this.suppressChange
      this.suppressChange = true
      try { this.ptcHybrid.forget(agentOrId) } catch {}
      finally { this.suppressChange = previous }
    }
    if (entry) this.liftRestriction(entry)
    this.entries.delete(id)
  }

  /** 同 id 的迟到销毁事件是否属于已经被新完整对象替换的旧对象。 */
  isOtherAgent(agentOrId) {
    const id = agentIdOf(agentOrId)
    if (!id) return false
    const entry = this.entries.get(id)
    return !!(entry && distinctAgentObject(agentOrId, entry.agent))
  }

  /** 插件卸载时撤掉所有 scoped restriction，别把 alpha.4 的 agent 永久锁在隐藏状态。 */
  stop() {
    this.stopped = true
    this.scheduled = false
    if (this.ptcHybrid && typeof this.ptcHybrid.stop === 'function') {
      try { this.ptcHybrid.stop() } catch {}
    }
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
    this.ctx.on('system-prompt/change', () => {
      if (!this.suppressChange) this.invalidate()
    })
    this.ctx.on('loader/volatile-update', () => this.invalidate())

    // 插件热加载/重载时已经活着的 agent 不会再发 agent/created；补一次。
    for (const agent of this.liveAgents()) void this.ensure(agent)
  }

  invalidate() {
    if (this.stopped || !this.available) return
    this.generation += 1
    // 世界变了就立即 fail-close：只标 stale 会让旧工具在重探 await 期间继续
    // 可调用，这在外部 restriction 接管时不是“零痕迹”。下一次探测成功后再
    // 恢复；不支持时保持隐藏。
    for (const entry of this.entries.values()) {
      entry.stale = true
      entry.works = false
      entry.reason = 'pending'
      if (entry.ptcHybrid || entry.hybridArmed) {
        this.disablePtcHybrid(entry.agent, entry)
        entry.ptcHybrid = false
        entry.hybridArmed = false
      }
    }
    if (this.usesLegacy && this.supportsRestrict) {
      for (const entry of this.entries.values()) {
        if (entry.agent) this.applyRestriction(entry.agent, entry)
      }
    }
    this.scheduleReprobe()
  }

  scheduleReprobe() {
    if (this.stopped || !this.available || this.scheduled) return
    this.scheduled = true
    const run = () => {
      this.scheduled = false
      if (this.stopped) return
      const seen = new Set()
      // 先处理已经登记过的 agent：测试桩/极小装配可能没有 agents.list()，
      // 但 pending entry 仍应能重探，而不是永久卡在 pending。
      for (const entry of this.entries.values()) {
        if (entry.disposed || !entry.agent) continue
        const id = agentIdOf(entry.agent)
        if (!id || seen.has(id)) continue
        seen.add(id)
        void this.ensure(entry.agent, undefined, { force: true })
      }
      for (const agent of this.liveAgents()) {
        const id = agentIdOf(agent)
        if (!id || seen.has(id)) continue
        seen.add(id)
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
    if (entry && distinctAgentObject(agent, entry.agent)) {
      // 同一个 id 的新对象是新的 agent 身份；旧 cache 的 works/提示/注入不能
      // 继承给新对象。先清理旧对象，再从头探测新对象。
      this.forget(entry.agent)
      entry = undefined
    }
    if (!entry) {
      entry = {
        works: false,
        reason: 'pending',
        stale: true,
        promise: null,
        undo: null,
        hideFailed: false,
        ptcHybrid: false,
        hybridArmed: false,
        disposed: false,
        agent,
      }
      this.entries.set(id, entry)
    } else {
      entry.agent = agent
    }
    if (entry.disposed) return Promise.resolve({ works: false, reason: 'pending' })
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
      if (entry.ptcHybrid || entry.hybridArmed) {
        this.cleanupPtcHybrid(agent, entry)
      }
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
    const mode = await this.probe(agent, entry, generation)
    if (this.stopped) return { works: false, reason: 'stopped' }
    if (entry.disposed) {
      this.cleanupPtcHybrid(agent, entry)
      return { works: false, reason: 'pending' }
    }
    if (!id || this.entries.get(id) !== entry) {
      this.cleanupPtcHybrid(agent, entry)
      return { works: false, reason: 'pending' }
    }
    if (generation !== this.generation) {
      // 探测期间世界变了：这次结论不可信。按不支持先把表面收住，microtask 再重探。
      entry.works = false
      entry.reason = 'pending'
      entry.stale = true
      this.cleanupPtcHybrid(agent, entry)
      if (this.usesLegacy && this.supportsRestrict) this.applyRestriction(agent, entry)
      this.scheduleReprobe()
      return { works: false, reason: 'pending' }
    }
    if (!mode.works) this.cleanupPtcHybrid(agent, entry)
    entry.works = mode.works === true
    entry.reason = mode.reason
    entry.stale = false
    return mode
  }

  async probe(agent, entry, generation) {
    if (this.stopped) return { works: false, reason: 'stopped' }
    if (entry.disposed) return { works: false, reason: 'pending' }
    const id = agentIdOf(agent)
    // 每次探测重新验证隐藏手段；上一轮的失败不能永久粘住。
    entry.hideFailed = false

    // legacy 宿主：restriction 只影响工具，不影响 sections。工具名在同步窗口内抓快照，
    // 然后立刻把 restriction 装回去，再 await assemble——避免 lift 跨 await 的瞬态窗口。
    let toolNames = null
    let ecRegistrationsVisible = false
    let ecRegistrationStatus = null
    const canSnapshot = this.usesLegacy && this.supportsRestrict && canReadToolIndex(this.ctx)
    if (canSnapshot) {
      const hadRestriction = !!entry.undo
      if (hadRestriction) this.liftRestriction(entry)
      try {
        toolNames = readToolIndexNames(this.ctx, agent)
        ecRegistrationStatus = this.ecRegistrationsStatus(agent)
        ecRegistrationsVisible = ecRegistrationStatus.visible
      } finally {
        if (hadRestriction) this.applyRestriction(agent, entry)
      }
      // 支持 getAll 的宿主读不出同步快照时，不能退回名称/assembly 判定：
      // 首次和已有 restriction 的重探都必须按可重试失败清理。
      if (toolNames === null) {
        this.cleanupPtcHybrid(agent, entry)
        if (this.usesLegacy && this.supportsRestrict) this.applyRestriction(agent, entry)
        return { works: false, reason: 'probe-failed' }
      }
    } else if (this.usesLegacy && this.supportsRestrict) {
      this.liftRestriction(entry)
      ecRegistrationStatus = this.ecRegistrationsStatus(agent)
      ecRegistrationsVisible = ecRegistrationStatus.visible
    }
    if (entry.ptcHybrid && !ecRegistrationsVisible) {
      this.disablePtcHybrid(agent, entry)
      entry.ptcHybrid = false
      entry.hybridArmed = false
      toolNames = readToolIndexNames(this.ctx, agent)
    }
    if (entry.ptcHybrid) toolNames = this.addSdkRead(toolNames, agent)

    let mode
    try {
      // 只带 scope：working-directory 的 assemble 监听在 context.agent 为空时
      // 直接 next()，不会触发 ensure/写 workspace-root。判据只看 scope 上的
      // 工具注册面与 sections，不需要 agent/session。
      let assembly = await this.prompt.assemble({ scope: agent })
      if (entry.disposed) {
        this.cleanupPtcHybrid(agent, entry)
        return { works: false, reason: 'pending' }
      }
      if (this.stopped) {
        this.cleanupPtcHybrid(agent, entry)
        return { works: false, reason: 'stopped' }
      }
      if (generation !== this.generation || (id && this.entries.get(id) !== entry)) {
        // 异步装配期间发生外部限制/提示变化或 agent 被同 id 新对象替换：
        // 旧快照不能产生任何注入副作用。
        this.cleanupPtcHybrid(agent, entry)
        return { works: false, reason: 'pending' }
      }
      mode = this.judge(assembly, toolNames)
      mode = this.checkPtcToolOwnership(
        mode, agent, toolNames, !!(entry.ptcHybrid || entry.hybridArmed),
      )
      if (this.ptcHybrid && mode.reason === 'ptc-presentation') {
        const blockedReason = this.ptcBlockReason(
          agent, assembly, toolNames, ecRegistrationsVisible, ecRegistrationStatus,
        )
        if (blockedReason) mode = { works: false, reason: blockedReason }
      }
      if (entry.ptcHybrid && !mode.works) {
        this.cleanupPtcHybrid(agent, entry)
      }
      if (this.canTryPtcHybrid(mode, assembly, agent, ecRegistrationsVisible, toolNames)) {
        if (this.enablePtcHybrid(agent, entry)) {
          entry.hybridArmed = true
          this.applyRestriction(agent, entry)
          toolNames = readToolIndexNames(this.ctx, agent)
          if (toolNames === null) {
            this.cleanupPtcHybrid(agent, entry)
            if (this.usesLegacy && this.supportsRestrict) this.applyRestriction(agent, entry)
            return { works: false, reason: 'probe-failed' }
          }
          toolNames = this.addSdkRead(toolNames, agent)
          assembly = await this.prompt.assemble({ scope: agent })
          if (entry.disposed) {
            this.cleanupPtcHybrid(agent, entry)
            return { works: false, reason: 'pending' }
          }
          if (this.stopped) {
            this.cleanupPtcHybrid(agent, entry)
            return { works: false, reason: 'stopped' }
          }
          if (generation !== this.generation || (id && this.entries.get(id) !== entry)) {
            this.cleanupPtcHybrid(agent, entry)
            return { works: false, reason: 'pending' }
          }
          // invalidate() 在 await 期间可能已经撤掉直接注入；这时不能被旧 assembly
          // 的结论重新“激活”一个已经清空的 root。
          if (entry.hybridArmed !== true) {
            this.cleanupPtcHybrid(agent, entry)
            return { works: false, reason: 'pending' }
          }
          let forced = this.judge(assembly, toolNames)
          forced = this.checkPtcToolOwnership(forced, agent, toolNames, true)
          if (forced.works) {
            entry.ptcHybrid = true
            entry.hybridArmed = false
            mode = forced
          } else {
            this.cleanupPtcHybrid(agent, entry)
            // 保留第二次判定的具体原因（缺读回、归属冲突、隐藏/缺失等），
            // 不再统一降回 ptc-presentation 掩盖真正失败点。
            mode = forced
          }
        } else {
          const failure = this.ptcHybrid && this.ptcHybrid.lastFailure
          if (failure) mode = { works: false, reason: failure }
        }
      }
    } catch (error) {
      this.cleanupPtcHybrid(agent, entry)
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
    if (entry.disposed) {
      this.cleanupPtcHybrid(agent, entry)
      return { works: false, reason: 'pending' }
    }
    if (id && this.entries.get(id) !== entry) {
      this.cleanupPtcHybrid(agent, entry)
      return { works: false, reason: 'pending' }
    }
    if (!mode.works) this.cleanupPtcHybrid(agent, entry)
    // 两种隐藏机制都不可用时，不能把“工具仍可见、execute 再拒”当作零痕迹；
    // 显式失败并给原因码，/context-status 才能告诉用户宿主缺了什么。
    if (mode.works && (!this.canHide(agent) || entry.hideFailed)) {
      this.safeLog('mode-hide-unavailable', { agent: id })
      this.cleanupPtcHybrid(agent, entry)
      mode = { works: false, reason: 'host-hide-unavailable' }
    }
    if (this.usesLegacy && this.supportsRestrict) {
      if (mode.works && !entry.ptcHybrid) this.liftRestriction(entry)
      else this.applyRestriction(agent, entry)
      if (mode.works && entry.hideFailed) {
        mode = { works: false, reason: entry.reason || 'host-hide-unavailable' }
      }
      // restriction 可能在注入前就已装好；最终启用前仍必须确认它对继承注册面真实生效。
      if (mode.works && entry.ptcHybrid) {
        const tools = this.ctx && this.ctx.tools
        let leaked = true
        if (tools && typeof tools.getRegistration === 'function') {
          try {
            leaked = MODE_TOOLS.some((name) => Boolean(tools.getRegistration(name, agent)))
          } catch {
            leaked = true
          }
        }
        if (leaked) {
          this.liftRestriction(entry)
          this.cleanupPtcHybrid(agent, entry)
          entry.hideFailed = true
          entry.works = false
          entry.reason = 'host-hide-unavailable'
          entry.stale = false
          mode = { works: false, reason: 'host-hide-unavailable' }
          this.safeLog('mode-restrict-failed', {
            agent: id,
            error: 'tools.restrict 未隐藏 EC 的 PTC SDK 注册',
          })
        }
      }
    }
    return mode
  }

  canTryPtcHybrid(mode, assembly, agent, ecRegistrationsVisible = false, toolNames = null) {
    if (!this.ptcHybrid || !this.usesLegacy || !this.supportsRestrict) return false
    if (!mode || mode.reason !== 'ptc-presentation') return false
    if (!this.canHide(agent)) return false
    // 别的插件/preset 已经 restrict 掉 EC 工具时，不能靠直接注入绕过它。
    if (!ecRegistrationsVisible) return false
    // 宿主提供可逆的直接工具注入读口时，保留原 root 的全部直接工具；只要它
    // 仍提供 PTC 的程序入口就能启用。若原 root 自己已直接提供
    // compress/context_map，我们无法判断那是 EC 还是同名覆盖，不能注入重名工具。
    if (typeof this.ptcHybrid.canInject !== 'function' || !this.ptcHybrid.canInject(agent)) return false
    if (!Array.isArray(toolNames) || !toolNames.includes('run_code')) return false
    if (toolNames.includes('compress') || toolNames.includes('context_map')) return false
    // complete persona 会把 EC 的提示段整段拿掉；不能把“工具能看见”当成可强制参与。
    const sections = Array.isArray(assembly && assembly.sections)
      ? assembly.sections.map(section => section && section.name).filter(Boolean)
      : []
    return sections.includes(MODE_PROMPT_SECTION)
  }

  checkPtcToolOwnership(mode, agent, toolNames, active = false) {
    if (!mode || (!mode.works && !active) || !this.ptcHybrid
      || typeof this.ptcHybrid.directToolStatus !== 'function') return mode
    if (mode.works && (!Array.isArray(toolNames) || !toolNames.includes('run_code'))) return mode
    const present = Array.isArray(toolNames)
      ? MODE_TOOLS.filter((name) => toolNames.includes(name))
      : []
    if (mode.works && !present.length) return mode
    let status
    try {
      status = this.ptcHybrid.directToolStatus(agent)
    } catch {
      status = null
    }
    if (!status || status.known !== true) return { works: false, reason: 'probe-failed' }
    for (const name of MODE_TOOLS) {
      if (mode.works && !present.includes(name)) continue
      const state = status.statuses.get(name)
      if (state === 'unknown') return { works: false, reason: 'probe-failed' }
      if (mode.works) {
        if (state === 'owned') continue
        return { works: false, reason: 'ptc-tool-conflict' }
      }
      if (state === 'foreign' || state === 'hidden') {
        return { works: false, reason: 'ptc-tool-conflict' }
      }
    }
    return mode
  }

  /**
   * 仅用于把 ptc-presentation 细分成人能行动的原因；旧测试桩没有 ptcHybrid
   * 时保持 ptc-presentation，不改变它们。
   */
  ptcBlockReason(agent, assembly, toolNames, ecRegistrationsVisible = false, ecRegistrationStatus = null) {
    if (!this.ptcHybrid || typeof this.ptcHybrid.canInject !== 'function') return null
    const sections = Array.isArray(assembly && assembly.sections)
      ? assembly.sections.map(section => section && section.name).filter(Boolean)
      : []
    if (!sections.includes(MODE_PROMPT_SECTION)) return 'prompt-suppressed'
    if (!this.ptcHybrid.canInject(agent)) return 'ptc-root-unavailable'
    if (!ecRegistrationsVisible) {
      if (ecRegistrationStatus && ecRegistrationStatus.known === false) return 'probe-failed'
      if (ecRegistrationStatus && ecRegistrationStatus.foreign) return 'ptc-tool-conflict'
      return 'ptc-externally-restricted'
    }
    if (!this.canHide(agent)) return 'host-hide-unavailable'
    const present = Array.isArray(toolNames)
      ? MODE_TOOLS.filter((name) => toolNames.includes(name))
      : []
    if (present.length && typeof this.ptcHybrid.directToolStatus === 'function') {
      let status
      try {
        status = this.ptcHybrid.directToolStatus(agent)
      } catch {
        status = null
      }
      if (!status || status.known !== true) return 'probe-failed'
      for (const name of present) {
        const state = status.statuses.get(name)
        if (state === 'unknown') return 'probe-failed'
        if (state !== 'owned') return 'ptc-tool-conflict'
      }
    }
    return null
  }

  /**
   * 注册面核验一次完成：不仅要读到名字，还要确认定义就是 EC 注册的对象。
   * 读失败 known:false（调用方应按可重试探测失败处理），近层第三方同名记 foreign。
   */
  ecRegistrationsStatus(agent) {
    const unavailable = { known: false, visible: false, foreign: false }
    const tools = this.ctx && this.ctx.tools
    if (!tools || typeof tools.getRegistration !== 'function') return unavailable
    if (this.ptcHybrid && typeof this.ptcHybrid.registrationStatus === 'function') {
      let status
      try {
        status = this.ptcHybrid.registrationStatus(agent)
      } catch {
        return unavailable
      }
      if (!status || status.known !== true) return unavailable
      let visible = true
      let foreign = false
      for (const name of MODE_TOOLS) {
        const state = status.statuses.get(name)
        if (state === 'foreign') foreign = true
        if (state !== 'owned') visible = false
      }
      return { known: true, visible, foreign }
    }
    try {
      const visible = MODE_TOOLS.every((name) => {
        const tool = tools.getRegistration(name, agent)
        return !!(tool && tool.name === name)
      })
      return { known: true, visible, foreign: false }
    } catch {
      return unavailable
    }
  }

  /**
   * 在 EC 自己的 restriction 暂时撤下时，确认两个工具在继承注册面里仍可见。
   * 旧宿主没有 getRegistration 读口时无法判断是否被外部 restrict，按不可用处理。
   */
  ecRegistrationsVisible(agent) {
    return this.ecRegistrationsStatus(agent).visible
  }

  enablePtcHybrid(agent, entry) {
    if (!this.ptcHybrid || typeof this.ptcHybrid.enable !== 'function') return false
    const previous = this.suppressChange
    this.suppressChange = true
    try {
      return this.ptcHybrid.enable(agent, this.prompt) === true
    } catch (error) {
      entry.hideFailed = true
      this.safeLog('ptc-hybrid-enable-failed', {
        agent: agentIdOf(agent),
        error: String((error && error.message) || error),
      })
      return false
    } finally {
      this.suppressChange = previous
    }
  }

  disablePtcHybrid(agent, entry) {
    if (!this.ptcHybrid || typeof this.ptcHybrid.disable !== 'function') return
    const previous = this.suppressChange
    this.suppressChange = true
    try {
      this.ptcHybrid.disable(agent)
    } catch (error) {
      this.safeLog('ptc-hybrid-disable-failed', {
        agent: agentIdOf(agent),
        error: String((error && error.message) || error),
      })
    } finally {
      this.suppressChange = previous
    }
  }

  cleanupPtcHybrid(agent, entry) {
    if (!entry) return
    if (entry.ptcHybrid || entry.hybridArmed) this.disablePtcHybrid(agent, entry)
    entry.ptcHybrid = false
    entry.hybridArmed = false
  }

  addSdkRead(toolNames, agent) {
    if (!Array.isArray(toolNames)) return toolNames
    const read = this.sdkSessionTool(agent)
    return read && !toolNames.includes(read) ? [...toolNames, read] : toolNames.slice()
  }

  /**
   * 工具执行/提醒共用的读回判据：native root 的 scoped get 优先，
   * 其次认公开 getRegistration 读到的 PTC SDK 绑定。两者缺一都返回 false。
   */
  sessionReadable(agent) {
    try {
      if (hasTool(this.ctx, 'session_event_read', agent)) return true
      return !!this.sdkSessionTool(agent)
    } catch {
      return false
    }
  }

  /**
   * PTC 的 session_event_read 仍是 SDK 绑定，不在根条目列表里。注入只把
   * EC 两个工具变成直接条目；判断“会话读回工具在不在”时，用公开的
   * getRegistration 读取同步限制后的注册面。它同时覆盖 PTC SDK binding
   * 与外部 restriction，失败按缺失。
   */
  sdkSessionTool(agent) {
    try {
      // getRegistration 看到的是注册面，不等于 native root 真的暴露了工具。
      // 只有本会话确实启用了 PTC 直接注入（run_code 以 SDK binding 形式提供
      // session_event_read）时，注册面上的这个绑定才对模型可用。
      if (!this.ptcHybrid || typeof this.ptcHybrid.isActive !== 'function'
        || !this.ptcHybrid.isActive(agent)) return null
      const tools = this.ctx && this.ctx.tools
      if (!tools || typeof tools.getRegistration !== 'function') return null
      const tool = tools.getRegistration('session_event_read', agent)
      return tool && tool.name === 'session_event_read' ? 'session_event_read' : null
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
    const previous = this.suppressChange
    this.suppressChange = true
    try {
      const undo = restrictAgentTools(agent, MODE_DENY)
      entry.undo = undo
      // PTC 直接注入后，EC 两项必须在 native root 可见、同时在 SDK 注册面不可见。
      // 自定义/异常 restrict 若返回了函数却没有真正隐藏，就不能继续宣称零痕迹。
      if (entry.ptcHybrid && this.ctx && this.ctx.tools && typeof this.ctx.tools.getRegistration === 'function') {
        const leaked = MODE_TOOLS.some((name) => {
          try { return Boolean(this.ctx.tools.getRegistration(name, agent)) } catch { return true }
        })
        if (leaked) {
          try { undo() } catch {}
          entry.undo = null
          throw new Error('tools.restrict 未隐藏 EC 的 PTC SDK 注册')
        }
      }
      entry.hideFailed = false
    } catch (error) {
      if (isRestrictUnavailable(error)) {
        entry.hideFailed = true
        entry.works = false
        entry.reason = 'host-hide-unavailable'
        entry.stale = false
        this.safeLog('mode-restrict-unavailable', { agent: agentIdOf(agent) })
        if (entry.ptcHybrid) this.cleanupPtcHybrid(agent, entry)
        return
      }
      entry.hideFailed = true
      entry.works = false
      entry.reason = 'host-hide-unavailable'
      entry.stale = false
      if (entry.ptcHybrid) this.cleanupPtcHybrid(agent, entry)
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
