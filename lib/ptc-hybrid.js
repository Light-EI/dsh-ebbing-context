// PTC 直接工具注入：打开插件时让当前 PTC root 对 EC 所属 agent 额外列出
// compress / context_map，关闭时把 root 的原方法按原属性描述符还原。
//
// 宿主没有“给自定义 root 追加直接工具”的公开注册接口：一个作用域只能选
// 一个 root，setRoot() 的 disposer 卸载后不会回退父 root。setHosts() 能包
// root，但会覆盖宿主自己的 exec-host-policy host，因此不用它。这里改为对
// 当前选中的 root 对象做可逆方法包装：插件的启停不改变 root 选择，也不留
// pass-through root；原 root 的 run_code、自定义根额外提供的直接工具，以及
// 宿主的 host 层（例如远程执行参数改写）都照常工作。
//
// ToolsService.selectBaseRoot(scope) 是宿主内部读口，不是公开 Service API；
// 只有 selectBaseRoot/getRegistration/restrict 可用、root 可包装的宿主才启用
// 本路径（roots 私有字段只用于迁移旧 wrapper）。缺接口时保持 no-op，不退回
// 会永久占住一个作用域 root 的旧实现。EC 插件自身 HMR 时，旧模块先还原方法，
// 新模块再包装；跨模块重叠由 root 状态里的 token 与停止标记挡住。

const ROOT_STATE = Symbol.for('dsh-ebbing-context.ptc-direct-root.v1')
const AGENT_STATE = Symbol.for('dsh-ebbing-context.ptc-direct-agent.v1')
const LEGACY_AGENT_STATE = Symbol.for('dsh-ebbing-context.ptc-hybrid.v1')
const DIRECT_NAMES = new Set(['compress', 'context_map'])

export const PTC_HYBRID_PROMPT = [
  '`run_code` remains the program entry for the PTC SDK bindings.',
  'In this session, `compress` and `context_map` are also directly callable tools; call them directly when appropriate.',
  'Any other tools already listed directly remain directly callable; all remaining tools are callable from inside `run_code`.',
].join(' ')

function ownDescriptor(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key)
    ? Object.getOwnPropertyDescriptor(target, key)
    : undefined
}

function methodDescriptor(target, key) {
  let current = target
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key)
    if (descriptor) return descriptor
    current = Object.getPrototypeOf(current)
  }
  return undefined
}

function isStableDataMethod(target, key) {
  const descriptor = methodDescriptor(target, key)
  if (!descriptor || typeof descriptor.value !== 'function') return false
  // 访问器属性无法证明 setter/getter 真把赋值落到可恢复的位置；拒绝，
  // 避免 setter 忽略赋值或内部变量保存导致停用后仍留下包装。
  return !Object.prototype.hasOwnProperty.call(descriptor, 'get')
    && !Object.prototype.hasOwnProperty.call(descriptor, 'set')
}

function toolsForScope(state, scope) {
  if (!state.agents.has(scope)) return null
  const token = state.agents.get(scope)
  if (state.toolSets instanceof Map && state.toolSets.has(token)) return state.toolSets.get(token)
  return state.tools || null
}

function distinctAgentObject(candidate, cached) {
  return !!(candidate && cached && candidate !== cached && candidate.ctx)
}

// 宿主执行策略可能派生副本，origin 指向被派生的定义；只沿有限链追到
// 本模块注入的原始对象，不能仅凭名字或任意 origin 授权。
function resolvesToDefinition(candidate, own) {
  let current = candidate
  const seen = new Set()
  for (let steps = 0; steps < 64; steps += 1) {
    if (current === own) return true
    if (!current || typeof current !== 'object' || seen.has(current)) return false
    seen.add(current)
    current = current.origin
  }
  return false
}

function directToolsOf(tools) {
  const next = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool && typeof tool.name === 'string' && DIRECT_NAMES.has(tool.name)) {
      next.set(tool.name, tool)
    }
  }
  return next
}

function activeRootState(root) {
  try {
    const state = root && root[ROOT_STATE]
    return state && state.root === root ? state : null
  } catch {
    return null
  }
}

/** Wrap one root's two lookup methods in place. Exact undo is descriptor based. */
function createRootState(root) {
  if (!root || typeof root.get !== 'function' || typeof root.getAll !== 'function') return null
  if (!isStableDataMethod(root, 'get') || !isStableDataMethod(root, 'getAll')) return null
  const state = {
    root,
    originalGet: root.get,
    originalGetAll: root.getAll,
    ownGet: ownDescriptor(root, 'get'),
    ownGetAll: ownDescriptor(root, 'getAll'),
    wrappedGet: null,
    wrappedGetAll: null,
    agents: new Map(),
    toolSets: new Map(),
    tools: new Map(), // 旧模块 shape 的兼容回退；新 agent 按 token 使用 toolSets
  }
  state.wrappedGet = function wrappedGet(name, scope) {
    const found = state.originalGet.call(this, name, scope)
    if (found !== undefined) return found
    const tools = toolsForScope(state, scope)
    return DIRECT_NAMES.has(name) && tools ? tools.get(name) : undefined
  }
  state.wrappedGetAll = function wrappedGetAll(scope) {
    const list = state.originalGetAll.call(this, scope)
    const tools = toolsForScope(state, scope)
    if (!Array.isArray(list) || !tools) return list
    const names = new Set()
    for (const tool of list) {
      if (tool && typeof tool.name === 'string') names.add(tool.name)
    }
    const extra = []
    for (const [name, tool] of tools) {
      if (!names.has(name)) extra.push(tool)
    }
    return extra.length ? [...list, ...extra] : list
  }
  try {
    root.get = state.wrappedGet
    root.getAll = state.wrappedGetAll
    // Proxy/setter 可能吞掉赋值；确认两个包装都真的落地后才登记 root state。
    if (root.get !== state.wrappedGet || root.getAll !== state.wrappedGetAll) {
      restoreRootState(state)
      return null
    }
    Object.defineProperty(root, ROOT_STATE, {
      value: state,
      enumerable: false,
      configurable: true,
      writable: false,
    })
  } catch {
    restoreRootState(state)
    return null
  }
  return state
}

function restoreRootState(state) {
  if (!state || !state.root) return
  const root = state.root
  try {
    if (root.get === state.wrappedGet) {
      if (state.ownGet) Object.defineProperty(root, 'get', state.ownGet)
      else delete root.get
    }
    if (root.getAll === state.wrappedGetAll) {
      if (state.ownGetAll) Object.defineProperty(root, 'getAll', state.ownGetAll)
      else delete root.getAll
    }
  } catch {}
  try {
    if (root[ROOT_STATE] === state) delete root[ROOT_STATE]
  } catch {}
}

class PtcHybrid {
  constructor(ctx, log, getTools) {
    this.ctx = ctx
    this.log = log
    this.getTools = getTools
    this.entries = new Map()
    this.stopped = false
    this.token = Symbol('ebbing-context.ptc-injection')
    this.lastFailure = null
  }

  toolsNow() {
    try {
      const tools = typeof this.getTools === 'function' ? this.getTools() : []
      return Array.isArray(tools) ? tools.filter(tool => tool && DIRECT_NAMES.has(tool.name)) : []
    } catch {
      return []
    }
  }

  promptFor(agent) {
    return agent && agent.ctx && agent.ctx.systemPrompt
  }

  canInject(agent) {
    if (this.stopped) return false
    const tools = agent && agent.ctx && agent.ctx.tools
    return !!(tools
      && typeof tools.selectBaseRoot === 'function'
      && typeof tools.getRegistration === 'function'
      && typeof tools.restrict === 'function')
  }

  /** Remove an old pass-through root left by the unreleased wrapper version. */
  migrateLegacyRoot(agent, tools) {
    const old = agent && agent[LEGACY_AGENT_STATE]
    if (!old) return true
    if (old.promptUndo) {
      try { old.promptUndo() } catch {}
      old.promptUndo = null
    }
    let current
    try {
      current = tools.selectBaseRoot(agent)
    } catch {
      return false
    }
    if (!old.root || current !== old.root) {
      try { delete agent[LEGACY_AGENT_STATE] } catch {}
      return true
    }
    const roots = tools && tools.roots
    const record = roots && typeof roots.get === 'function' ? roots.get(agent) : undefined
    if (!record || record.registry !== old.root
      || typeof roots.delete !== 'function' || typeof roots.set !== 'function') {
      // The legacy wrapper is still the selected root but the host does not
      // expose the record we need to remove it. Refuse rather than inject over
      // a root that would remain selected after the plugin is disabled.
      return false
    }
    // setRoot() leaves an unavailable record after its disposer. Delete the
    // agent-scope record after checking a parent root really exists, otherwise
    // a legacy session would lose its working PTC root entirely.
    roots.delete(agent)
    let parent
    try {
      parent = tools.selectBaseRoot(agent)
    } catch {
      parent = null
    }
    if (!parent) {
      roots.set(agent, record)
      return false
    }
    try { if (typeof old.undoRoot === 'function') old.undoRoot() } catch {}
    try { delete agent[LEGACY_AGENT_STATE] } catch {}
    return true
  }

  enable(agent, prompt) {
    this.lastFailure = null
    if (!this.canInject(agent)) {
      this.lastFailure = 'ptc-root-unavailable'
      return false
    }
    const id = agent && agent.id
    const tools = agent.ctx.tools
    if (!id || !this.migrateLegacyRoot(agent, tools)) {
      this.lastFailure = 'ptc-root-unavailable'
      return false
    }

    let root
    try {
      root = tools.selectBaseRoot(agent)
    } catch {
      this.lastFailure = 'ptc-root-unavailable'
      return false
    }
    if (!root || typeof root.get !== 'function' || typeof root.getAll !== 'function') {
      this.lastFailure = 'ptc-root-unavailable'
      return false
    }

    let entry = this.entries.get(id)
    if (entry && (distinctAgentObject(agent, entry.agent) || entry.root !== root)) {
      this.detachEntry(entry, { notify: false })
      entry = null
    }

    let state = activeRootState(root)
    let base
    try {
      base = state
        ? state.originalGetAll.call(root, agent)
        : root.getAll(agent)
    } catch {
      this.lastFailure = 'ptc-root-unavailable'
      return false
    }
    if (!Array.isArray(base)) {
      this.lastFailure = 'ptc-root-unavailable'
      return false
    }
    const names = new Set(base.map(tool => tool && tool.name).filter(Boolean))
    if (!names.has('run_code')) {
      this.lastFailure = 'ptc-root-unavailable'
      return false
    }
    if (names.has('compress') || names.has('context_map')) {
      this.lastFailure = 'ptc-tool-conflict'
      return false
    }

    // 已确认启用时只刷新本模块给该 agent 的定义，不再走可能失败的安装步骤。
    if (entry && entry.active === true) {
      const activeState = entry.state || state
      if (activeState && activeState.agents.get(agent) === entry.token) {
        if (!(activeState.toolSets instanceof Map)) activeState.toolSets = new Map()
        activeState.toolSets.set(this.token, directToolsOf(this.toolsNow()))
      }
      return true
    }

    // 读取提示服务本身也可能抛错（getter）。在第一次改 root 之前预检，
    // 避免代理对象/服务异常把直接工具留在 root 上。
    let target
    try {
      target = this.promptFor(agent)
      if (!target || typeof target.section !== 'function') {
        this.lastFailure = 'ptc-prompt-override-failed'
        return false
      }
    } catch (error) {
      this.lastFailure = 'ptc-prompt-override-failed'
      this.safeLog('ptc-hybrid-prompt-failed', {
        agent: id,
        error: String((error && error.message) || error),
      })
      return false
    }

    let stage = 'root'
    try {
      if (!state) {
        state = createRootState(root)
        if (!state) {
          this.lastFailure = 'ptc-root-unavailable'
          return false
        }
      }
      if (!(state.toolSets instanceof Map)) state.toolSets = new Map()
      state.toolSets.set(this.token, directToolsOf(this.toolsNow()))
      state.agents.set(agent, this.token)

      if (!entry) {
        entry = {
          agent,
          root,
          state,
          token: this.token,
          promptUndo: null,
          active: false,
        }
        this.entries.set(id, entry)
      } else {
        entry.root = root
        entry.state = state
        entry.token = this.token
      }

      if (!entry.promptUndo) {
        stage = 'prompt'
        const previous = agent[AGENT_STATE]
        if (previous && previous.promptUndo && previous.promptUndo !== entry.promptUndo) {
          try { previous.promptUndo() } catch {}
        }
        let order = 800
        try {
          if (prompt && typeof prompt.getSectionOrder === 'function') {
            order = prompt.getSectionOrder('PTC_ONLY')
          }
        } catch {}
        entry.promptUndo = target.section({
          name: 'tools:ptc-only',
          order,
          interpolate: false,
          text: PTC_HYBRID_PROMPT,
        })
      }

      stage = 'commit'
      const changed = entry.active !== true
      entry.active = true
      try {
        agent[AGENT_STATE] = {
          root,
          token: this.token,
          promptUndo: entry.promptUndo,
          state,
        }
      } catch {}
      this.lastFailure = null
      if (changed) {
        this.safeLog('ptc-hybrid-enabled', { agent: id })
        this.notifyTools(agent)
      }
      return true
    } catch (error) {
      if (entry && this.entries.get(id) === entry) {
        this.detachEntry(entry, { notify: false })
      } else if (state && state.agents.get(agent) === this.token) {
        state.agents.delete(agent)
        if (state.toolSets instanceof Map && ![...state.agents.values()].includes(this.token)) {
          state.toolSets.delete(this.token)
        }
        if (state.agents.size === 0) restoreRootState(state)
      }
      this.lastFailure = stage === 'prompt' ? 'ptc-prompt-override-failed' : 'ptc-root-unavailable'
      this.safeLog(stage === 'prompt' ? 'ptc-hybrid-prompt-failed' : 'ptc-hybrid-enable-failed', {
        agent: id,
        error: String((error && error.message) || error),
      })
      return false
    }
  }

  /** Undo only this agent's injection; shared roots keep their wrapper for others. */
  detachEntry(entry, { notify = true } = {}) {
    if (!entry) return false
    let changed = false
    const { agent, state } = entry
    if (state && state.agents.get(agent) === entry.token) {
      state.agents.delete(agent)
      if (state.toolSets instanceof Map && ![...state.agents.values()].includes(entry.token)) {
        state.toolSets.delete(entry.token)
      }
      changed = true
    }
    if (state && state.agents.size === 0) {
      restoreRootState(state)
      changed = true
    }
    if (entry.promptUndo) {
      try { entry.promptUndo() } catch {}
      entry.promptUndo = null
      changed = true
    }
    try {
      const current = agent && agent[AGENT_STATE]
      if (current && current.token === entry.token) delete agent[AGENT_STATE]
    } catch {}
    entry.active = false
    if (state && state.agents.size === 0) entry.state = null
    if (changed && notify) this.notifyTools(agent)
    return changed
  }

  disable(agent) {
    if (this.stopped) return
    const id = agent && agent.id
    const entry = id && this.entries.get(id)
    if (!entry) return
    if (distinctAgentObject(agent, entry.agent)) return
    if (entry.active !== true) return
    const wasActive = entry.active === true
    this.detachEntry(entry, { notify: true })
    if (wasActive) this.safeLog('ptc-hybrid-disabled', { agent: id })
  }

  isActive(agent) {
    const id = agent && agent.id
    if (!id || !agent || typeof agent !== 'object') return false
    const entry = this.entries.get(id)
    return !!(entry && !distinctAgentObject(agent, entry.agent) && entry.active === true)
  }

  toolsChanged() {
    const tools = directToolsOf(this.toolsNow())
    const states = new Set()
    for (const entry of this.entries.values()) {
      if (entry.state && entry.active) states.add(entry.state)
    }
    for (const state of states) {
      // 只更新本模块 token 的定义。root 共享时，新旧模块各自有 token，
      // 旧模块的 toolsChanged 不能再覆盖新模块 agent 正在使用的定义。
      if (![...state.agents.values()].includes(this.token)) continue
      if (!(state.toolSets instanceof Map)) state.toolSets = new Map()
      state.toolSets.set(this.token, tools)
    }
  }

  /**
   * 同一份快照内核对两层的直接工具：base root 上必须是本模块注入的对象，
   * 最终 host 视图里可以是该对象本身或沿有限、防环的 origin 链派生出的副本。
   * 读失败/不完整返回 known:false，调用方必须 fail-closed 并可重试。
   */
  directToolStatus(agent) {
    const unknown = { known: false, statuses: new Map() }
    const own = new Map()
    for (const tool of this.toolsNow()) {
      if (tool && DIRECT_NAMES.has(tool.name)) own.set(tool.name, tool)
    }
    let root
    let tools
    let baseList
    let finalList
    try {
      tools = agent && agent.ctx && agent.ctx.tools
      if (!tools || typeof tools.selectBaseRoot !== 'function'
        || typeof tools.getAll !== 'function' || typeof tools.get !== 'function') {
        return unknown
      }
      root = tools.selectBaseRoot(agent)
      if (!root || typeof root.getAll !== 'function') return unknown
      baseList = root.getAll(agent)
      finalList = tools.getAll(agent)
    } catch {
      return unknown
    }
    if (!Array.isArray(baseList) || !Array.isArray(finalList)) return unknown
    const statuses = new Map()
    for (const name of DIRECT_NAMES) {
      const ownDef = own.get(name)
      if (!ownDef) {
        statuses.set(name, 'unknown')
        continue
      }
      const baseEntry = baseList.find(tool => tool && tool.name === name)
      if (!baseEntry) {
        statuses.set(name, 'absent')
        continue
      }
      if (baseEntry !== ownDef) {
        statuses.set(name, 'foreign')
        continue
      }
      const finalEntry = finalList.find(tool => tool && tool.name === name)
      if (!finalEntry) {
        statuses.set(name, 'hidden')
        continue
      }
      let matched
      try {
        matched = resolvesToDefinition(finalEntry, ownDef)
      } catch {
        return unknown
      }
      if (!matched) {
        statuses.set(name, 'foreign')
        continue
      }
      // 读回不能只信 getAll：执行路径还认单查 get(name, agent)。两者不仅都要
      // 追到 EC 的定义，还必须是同一个对象——宿主 ToolStep 按对象引用检查声明，
      // 每次新建的包装对象即便 origin 链正确，也无法被声明与调度。
      let finalSingle
      try {
        finalSingle = tools.get(name, agent)
      } catch {
        return unknown
      }
      if (!finalSingle) {
        statuses.set(name, 'hidden')
        continue
      }
      if (finalSingle !== finalEntry) {
        statuses.set(name, 'unknown')
        continue
      }
      let singleMatched
      try {
        singleMatched = resolvesToDefinition(finalSingle, ownDef)
      } catch {
        return unknown
      }
      if (!singleMatched) {
        statuses.set(name, 'foreign')
        continue
      }
      statuses.set(name, 'owned')
    }
    return { known: true, statuses }
  }

  /** 兼容入口：三态；只有确认 owned 才返回 true。 */
  ownsDirectTool(agent, name) {
    if (!DIRECT_NAMES.has(name)) return null
    const status = this.directToolStatus(agent)
    if (!status.known) return null
    const state = status.statuses.get(name)
    if (state === 'unknown') return null
    return state === 'owned'
  }

  /** 核验两项注册确实属于 EC，而不是近层第三方同名工具。 */
  registrationStatus(agent) {
    const unknown = { known: false, statuses: new Map() }
    const own = new Map()
    for (const tool of this.toolsNow()) {
      if (tool && DIRECT_NAMES.has(tool.name)) own.set(tool.name, tool)
    }
    if (own.size < DIRECT_NAMES.size) return unknown
    let tools
    try {
      tools = agent && agent.ctx && agent.ctx.tools
    } catch {
      return unknown
    }
    if (!tools || typeof tools.getRegistration !== 'function') return unknown
    const statuses = new Map()
    for (const name of DIRECT_NAMES) {
      const ownDef = own.get(name)
      if (!ownDef) {
        statuses.set(name, 'unknown')
        continue
      }
      let registration
      try {
        registration = tools.getRegistration(name, agent)
      } catch {
        return unknown
      }
      if (!registration || registration.name !== name) statuses.set(name, 'absent')
      else if (registration === ownDef) statuses.set(name, 'owned')
      else statuses.set(name, 'foreign')
    }
    return { known: true, statuses }
  }

  hasScopedTool(agent, name) {
    try {
      if (!this.isActive(agent)) return false
      const tool = agent && agent.ctx && agent.ctx.tools
        && typeof agent.ctx.tools.getRegistration === 'function'
        ? agent.ctx.tools.getRegistration(name, agent)
        : undefined
      return !!(tool && tool.name === name)
    } catch {
      return false
    }
  }

  /** Plugin unload/reload: remove EC only, restoring each root's exact methods. */
  stop() {
    if (this.stopped) return
    this.stopped = true
    for (const entry of this.entries.values()) this.detachEntry(entry, { notify: true })
    this.entries.clear()
  }

  /** Agent disposal: drop this agent's injection and any legacy wrapper record. */
  forget(agentOrId) {
    const id = typeof agentOrId === 'string' ? agentOrId : agentOrId && agentOrId.id
    const entry = id && this.entries.get(id)
    if (entry && distinctAgentObject(agentOrId, entry.agent)) return
    if (entry) {
      this.detachEntry(entry, { notify: false })
      this.entries.delete(id)
    }
    const owner = entry?.agent || agentOrId
    try {
      if (owner && (typeof owner === 'object' || typeof owner === 'function')) {
        const current = owner[AGENT_STATE]
        if (!current || current.token === this.token) delete owner[AGENT_STATE]
        delete owner[LEGACY_AGENT_STATE]
      }
    } catch {}
  }

  notifyTools(agent) {
    try {
      const service = this.ctx && this.ctx.tools
      const ctx = (service && service.ctx) || (agent && agent.ctx && agent.ctx.tools && agent.ctx.tools.ctx)
      if (ctx && typeof ctx.emit === 'function') {
        ctx.emit('tools/change')
        return
      }
    } catch {}
    try {
      if (this.ctx && typeof this.ctx.emit === 'function') this.ctx.emit('tools/change')
    } catch {}
  }

  safeLog(event, data) {
    try {
      if (typeof this.log === 'function') this.log(event, data)
    } catch {}
  }
}

export function createPtcHybrid({ ctx, log, getTools }) {
  return new PtcHybrid(ctx, log, getTools)
}
