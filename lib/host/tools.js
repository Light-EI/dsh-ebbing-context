// 宿主适配层：工具注册表的可见性机制。
//
// 有的宿主按步 `register(..., { when })` 即可隐藏；其余宿主没有 when，只能用
// `agent.ctx.tools.restrict({ deny })` 在当前 agent 作用域隐藏。核心只问这里
// “有哪些机制 / 能不能抓工具名 / 能不能装 restriction”。

export function toolVisibilityOf(ctx) {
  const tools = ctx && ctx.tools
  const hasGetAll = !!(tools && typeof tools.getAll === 'function')
  const hasResolve = !!(tools && typeof tools.resolve === 'function')
  return {
    supportsWhen: !hasGetAll && hasResolve,
    supportsRestrict: !!(tools && typeof tools.restrict === 'function'),
    canReadToolIndex: hasGetAll,
  }
}

export function canReadToolIndex(ctx) {
  return !!(ctx && ctx.tools && typeof ctx.tools.getAll === 'function')
}

export function readToolIndexNames(ctx, agent) {
  if (!ctx || !ctx.tools || typeof ctx.tools.getAll !== 'function') return null
  try {
    const entries = ctx.tools.getAll(agent)
    if (!Array.isArray(entries)) return null
    return entries.map((tool) => tool && tool.name).filter(Boolean)
  } catch {
    return null
  }
}

export function canRestrictAgentTools(agent) {
  const target = agent && agent.ctx && agent.ctx.tools
  return !!(target && typeof target.restrict === 'function')
}

// 按作用域读一个工具：有的旧宿主 get 缺 root 会抛错，一律按“没有这个工具”处理，
// 保持会话搜索闸门的 fail-soft。
export function hasTool(ctx, name, scope) {
  if (!ctx || !ctx.tools || typeof ctx.tools.get !== 'function') return false
  try {
    return !!(scope === undefined ? ctx.tools.get(name) : ctx.tools.get(name, scope))
  } catch {
    return false
  }
}

// 模块私有标记：不复用可被宿主异常碰巧撞上的字符串 code。
const RESTRICT_UNAVAILABLE = Symbol('host-tool-restrict-unavailable')

export function restrictAgentTools(agent, deny) {
  const target = agent && agent.ctx && agent.ctx.tools
  if (!target || typeof target.restrict !== 'function') {
    const error = new Error('宿主没有提供 agent 作用域的 tools.restrict')
    error[RESTRICT_UNAVAILABLE] = true
    throw error
  }
  const undo = target.restrict({ deny })
  if (typeof undo !== 'function') {
    const error = new Error('宿主 tools.restrict 没有返回撤销函数')
    error[RESTRICT_UNAVAILABLE] = true
    throw error
  }
  return undo
}

export function isRestrictUnavailable(error) {
  return !!(error && error[RESTRICT_UNAVAILABLE] === true)
}
