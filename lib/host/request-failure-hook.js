// 请求失败适配器的共用执行骨架。
// 事件名与载荷解析留在各代适配器里；这里只保证：
//   1. 适配器和核心处理器的异常不拖垮宿主请求收尾；
//   2. `next()` 在 try 之外只调用一次（即使同步抛错也不二次调用）。
export const CONTEXT_WINDOW_EXCEEDED = 'CONTEXT_WINDOW_EXCEEDED'

export async function runRequestFailureHook(payload, next, select, onFailure, log, errorEvent) {
  try {
    const failure = select(payload)
    if (failure) await onFailure(failure)
  } catch (error) {
    try {
      if (typeof log === 'function') {
        log(errorEvent || 'request-finish-handler', { error: String((error && error.message) || error) })
      }
    } catch {}
  }
  return next()
}

export function makeRequestFailureHandler(select, onFailure, log, errorEvent) {
  return (payload, next) => runRequestFailureHook(payload, next, select, onFailure, log, errorEvent)
}
