// 版本信息拿不到时的保守桥接：同时接两代请求事件。
// 这不是新宿主的主路径；新宿主有 runtimeVersion，会直接选 request-finish 适配器。
import { attachLegacyRequestFailure } from './request-error.js'
import { attachFinishRequestFailure } from './request-finish.js'

export function attachBridgeRequestFailures(ctx, onFailure, log) {
  attachLegacyRequestFailure(ctx, onFailure, log)
  attachFinishRequestFailure(ctx, onFailure, log)
}
