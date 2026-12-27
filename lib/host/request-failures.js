// 请求失败事件按宿主代际分派：
//   · 合法 0.4.x：只用新的 agent/request-finish 适配器；
//   · 其它（含合法 <0.4、拿不到版本、无法解析、尚未核对的新代）：保守桥接同时接两代。
//
// 运行版本来自宿主公开的 profileContext.runtimeVersion（rc.5 及更早没有此字段）。
// 不能从“0.3.x 有 runtimeVersion”推它只有旧事件：是否提供这个可选字段由启动器决定
// （CLI 从 alpha.1 起提供，webworker 至今不提供），而宿主升级指南把 request-finish
// 归在 0.3.x 线。对一个不发事件的旧事件名挂号没有成本，按版本猜错却会静默漏掉超窗。
import { attachFinishRequestFailure } from './request-finish.js'
import { attachBridgeRequestFailures } from './request-bridge.js'

// 与宿主 plugin-compatibility 使用的 semver.valid 口径一致地接受可选的 v 前缀；
// 其它无法解析的值视为“不知道版本”，走保守桥接而不是误判成旧宿主。
const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function versionKind(runtimeVersion) {
  if (typeof runtimeVersion !== 'string') return 'unknown'
  const match = VERSION_RE.exec(runtimeVersion.trim())
  if (!match) return 'unknown'
  const major = Number(match[1])
  const minor = Number(match[2])
  return major === 0 && minor === 4 ? 'finish' : 'unknown'
}

export function requestFailureProfile(ctx) {
  let runtimeVersion = null
  try {
    const profileContext = ctx && typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    if (profileContext && typeof profileContext.runtimeVersion === 'string') runtimeVersion = profileContext.runtimeVersion
  } catch {}
  const kind = versionKind(runtimeVersion)
  if (kind === 'unknown') return { adapter: 'bridge', runtimeVersion: runtimeVersion || null }
  return { adapter: kind, runtimeVersion }
}

export function attachRequestFailures(ctx, onFailure, log) {
  const { adapter } = requestFailureProfile(ctx)
  if (adapter === 'finish') return attachFinishRequestFailure(ctx, onFailure, log)
  return attachBridgeRequestFailures(ctx, onFailure, log)
}
