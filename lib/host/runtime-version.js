// 宿主公开的运行时版本（profileContext.runtimeVersion）解析。
// 口径与宿主 plugin-compatibility 使用的 semver.valid 一致：允许可选 v 前缀；
// 解析失败返回 null，由调用方决定走哪条保守路径。
const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function parseRuntimeVersion(runtimeVersion) {
  if (typeof runtimeVersion !== 'string') return null
  const match = VERSION_RE.exec(runtimeVersion.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  }
}
