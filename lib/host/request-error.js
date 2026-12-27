// 旧宿主适配器：请求失败走 `agent/request-error`，失败码在 `payload.failure.code`。
// 保留到 peer 下限不再支持 0.3.0 及更早的 request-error 宿主为止。
import { CONTEXT_WINDOW_EXCEEDED, makeRequestFailureHandler } from './request-failure-hook.js'

export const REQUEST_FAILURE_EVENT = 'agent/request-error'
const ERROR_LOG_EVENT = 'request-error-handler'

// 旧宿主在每次 request-error 上都先补探零痕迹 mode（即使非超窗、已取消），
// 再判断是否属于超窗失败；这里用 overflow:false 的事件把前一步保留下来。
export function selectLegacyRequestFailure(payload) {
  const agent = payload && payload.agent
  const turn = typeof (payload && payload.turn) === 'number' ? payload.turn : null
  const logEvent = 'request-error'
  const signal = payload && payload.signal ? payload.signal : null
  if (payload && payload.signal && payload.signal.aborted) {
    return { overflow: false, agent, turn, logEvent, signal }
  }
  const failure = payload && payload.failure
  if (!failure || failure.code !== CONTEXT_WINDOW_EXCEEDED) {
    return { overflow: false, agent, turn, logEvent, signal }
  }
  return {
    overflow: true,
    agent,
    turn,
    logEvent,
    signal,
  }
}

export function attachLegacyRequestFailure(ctx, onFailure, log) {
  return ctx.on(REQUEST_FAILURE_EVENT, makeRequestFailureHandler(selectLegacyRequestFailure, onFailure, log, ERROR_LOG_EVENT))
}
