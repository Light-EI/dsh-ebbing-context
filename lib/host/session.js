// 宿主适配层：会话日志与当前投影的公开读口。
//
// 核心层只调用这里的函数，不直接判断宿主有哪些读口。旧接口只在本层兜底，
// 新宿主优先走当前公开口；具体版本的删除条件见 docs/兼容性手册.md §5.0。

// 同步事件源：现行宿主公开 `snapshotEvents()`；没有它的旧宿主/测试夹具退回 `log`。
export function readSessionEvents(session) {
  if (!session) return null
  if (typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {}
  }
  return Array.isArray(session.log) ? session.log : null
}

// 会话投影：先取当前 `getProjections`，旧名 `snapshot` 只在缺失时兜底；
// 两者都不给可用值才退到弃用的 `stateOf`。取值服务先走 `ctx.get()`（拓扑安全），
// 取不到再看直接属性。`values[key]` 是 wire view，原样返回由调用方按 key 解释。
export function readProjection(ctx, session, key) {
  let projections = null
  if (ctx && typeof ctx.get === 'function') {
    try {
      projections = ctx.get('sessionProjections') || null
    } catch {}
  }
  if (!projections && ctx) {
    try {
      projections = ctx.sessionProjections || null
    } catch {}
  }
  if (!projections) return null
  const read = typeof projections.getProjections === 'function'
    ? projections.getProjections
    : typeof projections.snapshot === 'function' ? projections.snapshot : null
  if (read) {
    try {
      const snapshot = read.call(projections, session, [key])
      const meta = snapshot && snapshot.meta ? snapshot.meta[key] : null
      const failed = !!(snapshot && (snapshot.error !== undefined || (meta && meta.error === true)))
      if (!failed) {
        const value = snapshot && snapshot.values ? snapshot.values[key] : undefined
        if (value !== undefined) return value
      }
    } catch {}
  }
  try {
    const value = typeof projections.stateOf === 'function' ? projections.stateOf(session, key) : undefined
    return value === undefined ? null : value
  } catch {
    return null
  }
}

// `turnOutline` 的投影形状跨宿主发生过变化（数组 wire view / 旧 `{ turns }`）。
// 本层统一归一化成 `{ turn, seq }[]`，只读条目中的这两个数字。
export function readTurnOutline(ctx, session) {
  try {
    const value = readProjection(ctx, session, 'turnOutline')
    const turns = Array.isArray(value) ? value : value && Array.isArray(value.turns) ? value.turns : null
    if (!turns || !turns.length) return null
    const starts = []
    for (const entry of turns) {
      if (!entry || typeof entry.turn !== 'number' || typeof entry.seq !== 'number') continue
      starts.push({ turn: entry.turn, seq: entry.seq })
    }
    if (!starts.length) return null
    starts.sort((a, b) => a.seq - b.seq)
    return starts
  } catch {
    return null
  }
}
