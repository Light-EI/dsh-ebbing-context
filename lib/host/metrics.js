// 宿主适配层：上下文窗口、已用量、输出预留与输入上限预算的读取优先级。
// 核心只拿归一化后的数值，不直接判断 tokenMeter / 投影 / requestHeader 的形状。
import { readProjection } from './session.js'

function reserveOf(session, config) {
  try {
    const header = session && session.requestHeader ? session.requestHeader() : undefined
    const mt = header && header.config && header.config.maxTokens
    if (typeof mt === 'number' && mt > 0) return mt
  } catch {}
  const fallback = config && config.reservedTokens
  return typeof fallback === 'number' && fallback > 0 ? fallback : 0
}

// 输出预留：优先读这条路由真实用的 maxTokens，读不到用配置兜底。
export function readReservedTokens(session, config) {
  return reserveOf(session, config)
}

// 窗口来源的唯一回退链。`accept` 保留两条历史路径的差异：
// 提醒/用量只接受正数；地图预算容忍 0/负/非有限数并交给后面的公式（不改变旧行为）。
function firstWindow(ctx, session, accept) {
  try {
    const rc = session && session.requestContext ? session.requestContext() : undefined
    if (rc && typeof rc.contextWindow === 'number' && accept(rc.contextWindow)) return rc.contextWindow
  } catch {}
  try {
    const tm = ctx && ctx.tokenMeter
    if (tm && typeof tm.contextPressure === 'function') {
      const p = tm.contextPressure(session)
      if (p && typeof p.contextWindow === 'number' && accept(p.contextWindow)) return p.contextWindow
    }
  } catch {}
  try {
    const s = readProjection(ctx, session, 'contextPressure')
    if (s && typeof s.contextWindow === 'number' && accept(s.contextWindow)) return s.contextWindow
  } catch {}
  return null
}

// 预算公式只留这一处：核心的提醒/用量与地图兜底预算共用。
export function budgetFromWindow(window, session, config) {
  return Math.max(Math.floor(window * 0.1), window - reserveOf(session, config))
}

// 总窗口：requestContext → tokenMeter.contextPressure → 投影，返回正数或 null。
export function readContextWindow(ctx, session) {
  return firstWindow(ctx, session, (value) => value > 0)
}

// 已用量：tokenMeter.measure().totalTokens → 投影 projectedTokens / pressureTokens，取不到 null。
export function readUsedTokens(ctx, session) {
  try {
    const tm = ctx && ctx.tokenMeter
    if (tm && typeof tm.measure === 'function') {
      const m = tm.measure(session)
      if (m && typeof m.totalTokens === 'number' && m.totalTokens >= 0) return m.totalTokens
    }
  } catch {}
  try {
    const s = readProjection(ctx, session, 'contextPressure')
    if (s && typeof s.projectedTokens === 'number') return s.projectedTokens
    if (s && typeof s.pressureTokens === 'number') return s.pressureTokens
  } catch {}
  return null
}

// 地图/回退路径用：直接给出“实际输入上限预算”，保持原有来源顺序与阈值判断。
export function readInputBudget(ctx, session, config) {
  const window = firstWindow(ctx, session, () => true)
  return window === null ? null : budgetFromWindow(window, session, config)
}

// 压缩账本的区间节点用量：meter.measure().nodes 是宿主账本形状，只在这里解释。
// 兼容旧行为：meter 或 measure 缺失、nodes 缺失都返回 0，不抛错；measure 抛错仍向上抛。
export function readMeasuredRangeTokens(ctx, session, seqs) {
  const meter = ctx && ctx.tokenMeter
  if (!meter || typeof meter.measure !== 'function') return 0
  const m = meter.measure(session)
  const prices = new Map((m.nodes || []).map((n) => [n.seq, n.tokens]))
  let total = 0
  for (const seq of seqs) total += prices.get(seq) || 0
  return total
}

// `compaction/summary.shadowedTokenCount` 是宿主的影子价协议字段，宿主要求写入节点的
// heuristicTokens（固定估算价），不是路由计价用的 `tokens`（带图片/文件的路由价）。
// 旧宿主没有 heuristicTokens 时退回它当时的唯一价格 `tokens`，保持对旧日志的兼容。
export function readMeasuredRangeHeuristicTokens(ctx, session, seqs) {
  const meter = ctx && ctx.tokenMeter
  if (!meter || typeof meter.measure !== 'function') return 0
  const m = meter.measure(session)
  const prices = new Map((m.nodes || []).map((n) => [
    n.seq,
    typeof n.heuristicTokens === 'number' ? n.heuristicTokens : n.tokens,
  ]))
  let total = 0
  for (const seq of seqs) total += prices.get(seq) || 0
  return total
}
