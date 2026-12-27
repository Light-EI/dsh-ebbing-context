// 0.4.0-alpha.1 起宿主的新适配器：请求结束只走 `agent/request-finish`。
// 成功/max-tokens/已取消一律直接 next；只有未取消的 error/aborted 且
// `reason.failure.code === CONTEXT_WINDOW_EXCEEDED` 才交给核心处理。
// 本适配器不注册旧 `agent/request-error`。
import { CONTEXT_WINDOW_EXCEEDED, makeRequestFailureHandler } from './request-failure-hook.js'

export const REQUEST_FAILURE_EVENT = 'agent/request-finish'
const ERROR_LOG_EVENT = 'request-finish-handler'

export function selectFinishRequestOverflow(payload) {
  if (payload && payload.signal && payload.signal.aborted) return null
  const reason = payload && payload.reason
  if (!reason || (reason.kind !== 'error' && reason.kind !== 'aborted')) return null
  const failure = reason.failure
  if (!failure || failure.code !== CONTEXT_WINDOW_EXCEEDED) return null
  return {
    overflow: true,
    agent: payload.agent,
    turn: typeof payload.turn === 'number' ? payload.turn : null,
    logEvent: 'request-finish',
    signal: payload.signal || null,
  }
}

export function attachFinishRequestFailure(ctx, onFailure, log) {
  return ctx.on(REQUEST_FAILURE_EVENT, makeRequestFailureHandler(selectFinishRequestOverflow, onFailure, log, ERROR_LOG_EVENT))
}
