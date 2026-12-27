// 宿主适配层：路由、子代理身份与系统提示接收者。
// 这些字段/方法的优先级按宿主自身口径演进；核心只读归一化结果。

// 当前路由（provider/model）：记录下来的模型选择优先，最近一次请求实际路由次之，
// agent.options 只作回退。取不到返回 null，由调用方回退固定价。
export function routeOf(agent, session) {
  try {
    const model = agent && agent.model
    const current = model && typeof model.current === 'function' ? model.current() : null
    if (current && (typeof current.provider === 'string' || typeof current.model === 'string')) {
      return { provider: current.provider, model: current.model }
    }
  } catch {}
  try {
    const rc = session && typeof session.requestContext === 'function' ? session.requestContext() : null
    if (rc && (typeof rc.provider === 'string' || typeof rc.model === 'string')) {
      return { provider: rc.provider, model: rc.model }
    }
  } catch {}
  const options = (agent && agent.options) || null
  if (!options) return null
  return { provider: options.provider, model: options.model }
}

// 是否子代理：
//   · 宿主还提供 `agents.roots()` 时，运行期根身份优先（根集合非空时按 id 判）；
//   · 根集合拿不到/为空时看会话头的 origin 与深度（运行期 options.subagentDepth 取最大）；
//   · 两者都没有时按根处理，宁可主会话多写标记，也不让主会话静默。
export function isSubagent(ctx, agent) {
  try {
    const id = agent && agent.id
    if (!id) return false
    const agents = ctx.agents || (typeof ctx.get === 'function' ? ctx.get('agents') : null)
    if (agents && typeof agents.roots === 'function') {
      const roots = agents.roots()
      if (Array.isArray(roots) && roots.length > 0) {
        return !roots.some((root) => root === agent || (root && id && root.id === id))
      }
      // roots() 为空/返回值异常时不能直接断成“根”：继续看持久化会话头。正常根会话
      // header.delegationDepth=0 / origin 非 subagent，结果仍是根；只有确实带子代理
      // 痕迹的旧会话会被认出来，符合“运行期根非空时优先、不可用才往下走”的口径。
    }
    const session =
      (agent && agent.session) ||
      (id && ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(id) : null)
    const header = session && session.header
    if (header && header.origin === 'subagent') return true
    let depth = 0
    if (header && typeof header.delegationDepth === 'number' && Number.isSafeInteger(header.delegationDepth)) {
      depth = header.delegationDepth
    }
    const runtimeDepth = agent && agent.options ? agent.options.subagentDepth : undefined
    if (typeof runtimeDepth === 'number' && Number.isSafeInteger(runtimeDepth)) depth = Math.max(depth, runtimeDepth)
    return depth > 0
  } catch {
    return false
  }
}

// 系统提示的 text 收到组装上下文：有 session 时以 session.id 为准（老宿主只带 agent 时退回）。
export function promptAudience(ctx, context) {
  const session = context && context.session
  const agent = context && context.agent
  if (session) return isSubagent(ctx, { id: session.id, session, options: agent && agent.options })
  if (agent) return isSubagent(ctx, agent)
  // 零痕迹探测只传 `{ scope: agent }`。模型请求装配通常带 session/agent，
  // 但 scope-only 的只读查询也应该按同一个 Agent 判根/子代理，不能静默落回根文案。
  const scope = context && context.scope
  return isSubagent(ctx, scope && typeof scope === 'object' ? scope : null)
}
