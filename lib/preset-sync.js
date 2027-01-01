// 可选：把 EC 可用的官方 preset 镜像成官方配置 + compaction-basic.auto=false。
//
// 为什么不是直接读 current.config：profile 覆盖行是整份替换，写回 current+auto
// 会把该 preset 冻结在当前快照；镜像 inherited 才能跟上 DSH 更新。代价是覆盖
// 用户对这些 preset 的手改——所以这个功能默认关闭，且文案必须写明。
//
// 目标按宿主代际收窄：0.4.1-alpha.1 起宿主移除了内置创造 preset，保留
// preset-standard（宿主显示为「传统」，默认关闭）与 preset-ptc（智能体模式，默认）；
// 0.4.0 线是 preset-standard + preset-cordis + preset-ptc。更早宿主与版本未知/非法
// 时沿用旧双目标（standard + cordis）：PTC 直接注入依赖 0.4.0 起才有的 getRegistration/selectBaseRoot，
// 不在 EC 尚不能工作的 PTC 上关掉原生自动压缩兜底。
// 这个模块只碰当前受管目标的 compaction-basic 子行；自定义 preset 行不在 targets
// 里，不会被碰。写前保存的 prior 只用于停用/卸载还原，不会改写用户其它配置行。
//
// home patch 是所有 profile 共享的；它一旦提到目标行，写 profile 覆盖就会和 home
// 层抢同一行，prior 也会跨 profile 串。这里只做 fail-closed：检测到就跳过，不写
// 全局、不还原、不删 prior；完整支持 home target 需要宿主公开 target 读口。
//
// prior 必须落盘：正常“用几天后重启 DSH，再停用/卸载”时，新进程的 sync 会因
// 当前配置已等于镜像而跳过；如果 prior 只在内存里，restore 就空转，覆盖行永久
// 留下。状态文件放在 DSH_HOME/logs/ebbing-context-state/，按 profile patch 路径
// 哈希分文件，避免多个 profile 互相覆盖。首选权威文件是 `<path>.v2`，旧路径
// 继续镜像写出供降级；读取优先 `.v2`，缺失/损坏才回退旧路径，防止旧版卸载
// 还原删掉旧 prior 时把新版的 PTC 原配置基线一起丢掉。

import { createHash } from 'node:crypto'
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseRuntimeVersion } from './host/runtime-version.js'

const STANDARD_TARGET = { rowId: 'preset-standard', presetId: 'standard' }
const CORDIS_TARGET = { rowId: 'preset-cordis', presetId: 'cordis' }
const PTC_TARGET = { rowId: 'preset-ptc', presetId: 'ptc' }
const MANAGED_ROW_IDS = new Set([STANDARD_TARGET.rowId, CORDIS_TARGET.rowId, PTC_TARGET.rowId])
const STATE_PRIMARY_SUFFIX = '.v2'
const STATE_BACKUP_SUFFIX = '.bak'
const STATE_TEMP_SUFFIX = '.ec-tmp'
// 冲突候选必须封顶：历史旧版本反复改写带来再多不同基线，也不能让状态文件
// 随运行增长。达到上限后保留现有候选与旧路径原样并停止自动写回，等待人工处理。
const MAX_CANDIDATES = 4
const PRESET_OWNERS = Symbol.for('dsh-ebbing-context.preset-sync-owners.v1')
const SUPERSEDED = Symbol('preset-sync-superseded')
const STALE_PRIOR = Symbol('preset-sync-stale-prior')
const CONFLICT_PRESERVE = Symbol('preset-sync-conflict-preserve')
const LOCK_SNAPSHOT = Symbol('preset-sync-lock-snapshot')

function supersededError() {
  const error = new Error('preset-sync: controller superseded')
  error[SUPERSEDED] = true
  return error
}

function isSupersededError(error) {
  return !!(error && error[SUPERSEDED] === true)
}

function stalePriorError(reason) {
  const error = new Error(`preset-sync: stale prior (${reason})`)
  error[STALE_PRIOR] = true
  error.staleReason = reason
  return error
}

function isStalePriorError(error) {
  return !!(error && error[STALE_PRIOR] === true)
}

function conflictPreserveError() {
  const error = new Error('preset-sync: conflicting prior candidates preserved')
  error[CONFLICT_PRESERVE] = true
  return error
}

function isConflictPreserveError(error) {
  return !!(error && error[CONFLICT_PRESERVE] === true)
}

function lockSnapshotError() {
  const error = new Error('preset-sync: lock snapshot only')
  error[LOCK_SNAPSHOT] = true
  return error
}

function isLockSnapshotError(error) {
  return !!(error && error[LOCK_SNAPSHOT] === true)
}

function candidateFrom(saved, source, mirror) {
  const candidate = {
    config: deepClone(saved.config),
    hadOverride: saved.hadOverride,
    source,
  }
  if (mirror && typeof mirror === 'object') candidate.mirror = deepClone(mirror)
  return candidate
}

function sameCandidateBaseline(a, b) {
  return !!(a && b && isDeepStrictEqual(a.config, b.config) && a.hadOverride === b.hadOverride)
}

/** 旧路径行只保留 config/hadOverride；用内容指纹确认“仍是上次待清理的同一份副本”。 */
function legacyFingerprint(saved) {
  return createHash('sha256')
    .update(JSON.stringify({ config: saved.config, hadOverride: saved.hadOverride }))
    .digest('hex')
}

function readLegacyCleanup(value) {
  const cleanup = new Map()
  if (!value || typeof value !== 'object') return cleanup
  for (const rowId of MANAGED_ROW_IDS) {
    const fingerprint = value[rowId]
    if (typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint)) {
      cleanup.set(rowId, fingerprint)
    }
  }
  return cleanup
}

function isConflictEntry(saved) {
  return !!(saved && (saved.conflict === true
    || (Array.isArray(saved.candidates) && saved.candidates.length > 1)))
}

/** 只有全部候选都带镜像证据、且恰好一个镜像等于当前配置时，才认该候选为最近基线。 */
function resolveConflictCandidate(current, saved) {
  const candidates = Array.isArray(saved && saved.candidates) ? saved.candidates : []
  if (candidates.length < 2) return null
  if (!candidates.every((candidate) => candidate && candidate.mirror && typeof candidate.mirror === 'object')) {
    return null
  }
  const matches = candidates.filter((candidate) => isDeepStrictEqual(current, candidate.mirror))
  if (matches.length !== 1) return null
  return matches[0]
}

function legacySafeEntry(saved) {
  return !!(saved
    && saved.verify !== true
    && saved.conflict !== true
    && !(Array.isArray(saved.candidates) && saved.candidates.length > 1))
}

export const LEGACY_TARGETS = [STANDARD_TARGET, CORDIS_TARGET]
export const PTC_CAPABLE_TARGETS = [STANDARD_TARGET, CORDIS_TARGET, PTC_TARGET]
export const MODERN_TARGETS = [STANDARD_TARGET, PTC_TARGET]

function atLeast(version, major, minor, patch) {
  if (version.major !== major) return version.major > major
  if (version.minor !== minor) return version.minor > minor
  return version.patch >= patch
}

/**
 * 当前宿主仍受管的官方 preset 目标。
 * 合法 >=0.4.1：standard + ptc（cordis 已移除）；合法 >=0.4.0 且 <0.4.1：
 * standard + cordis + ptc；合法 <0.4.0 或拿不到/非法版本：旧双目标
 * standard + cordis，不给尚不能启用 PTC 直接注入的宿主关掉 PTC 自动压缩。
 */
export function presetTargetsForHost(runtimeVersion) {
  const version = parseRuntimeVersion(runtimeVersion)
  if (!version) return LEGACY_TARGETS
  if (atLeast(version, 0, 4, 1)) return MODERN_TARGETS
  if (atLeast(version, 0, 4, 0)) return PTC_CAPABLE_TARGETS
  return LEGACY_TARGETS
}

export const TARGET_ROW_ID = 'compaction-basic'
export const TARGET_CONFIG = { auto: false }
const STATE_VERSION = 1

function deepClone(value) {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value))
  }
}

function errorText(error) {
  return String(error && error.message ? error.message : error)
}

/**
 * 递归给 preset 的 plugin 列表里的目标行打补丁。
 * @param rows - preset config.plugins（或嵌套 group 的 config）
 * @param targetId - 目标行 id
 * @param patch - 合并进目标行 config 的键值
 * @param depth - 防环/防畸形嵌套
 * @param hits - 被改到的行
 * @returns 被改到的行
 */
export function patchTargetRows(rows, targetId = TARGET_ROW_ID, patch = TARGET_CONFIG, depth = 0, hits = []) {
  if (!Array.isArray(rows) || depth > 8) return hits
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.id === targetId) {
      // 目标行本身若是 group（config 是数组），不把它整份换成 {auto:false}。
      if (Array.isArray(row.config)) continue
      const base = row.config && typeof row.config === 'object' ? row.config : {}
      row.config = { ...base, ...patch }
      hits.push(row)
      continue
    }
    if (Array.isArray(row.config)) patchTargetRows(row.config, targetId, patch, depth + 1, hits)
    if (Array.isArray(row.plugins)) patchTargetRows(row.plugins, targetId, patch, depth + 1, hits)
  }
  return hits
}

function defaultStateFile(editor) {
  const home = process.env.DSH_HOME || process.env.HOME || process.env.USERPROFILE || tmpdir()
  const doc = editor && typeof editor.documentPath === 'string' && editor.documentPath
    ? editor.documentPath
    : 'unknown-profile'
  const key = createHash('sha256').update(doc).digest('hex').slice(0, 16)
  return join(home, 'logs', 'ebbing-context-state', `preset-sync-${key}.json`)
}

function validPrior(record) {
  if (!record || typeof record !== 'object' || !record.prior || typeof record.prior !== 'object') return false
  for (const [rowId, saved] of Object.entries(record.prior)) {
    if (!MANAGED_ROW_IDS.has(rowId)) continue
    if (typeof rowId !== 'string' || !saved || typeof saved !== 'object') return false
    if (typeof saved.hadOverride !== 'boolean') return false
    if (!saved.config || typeof saved.config !== 'object') return false
  }
  return true
}

function primaryStateFile(file) {
  return typeof file === 'string' && file.length > 0 ? `${file}${STATE_PRIMARY_SUFFIX}` : undefined
}

function backupStateFile(file) {
  const primary = primaryStateFile(file)
  return primary ? `${primary}${STATE_BACKUP_SUFFIX}` : undefined
}

/**
 * 读一个 prior 文件。返回 status 供调用方区分“没有文件”和“有但坏了/读不了”；
 * 后者绝不能当成空 prior 去收养当前配置。
 */
function readPriorFile(file, log) {
  const empty = new Map()
  if (!file) return { prior: empty, status: 'absent', legacyCleanup: new Map(), backupCleanup: false }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { prior: empty, status: 'absent', legacyCleanup: new Map(), backupCleanup: false }
    }
    // 读失败不等于“没有 prior”：共享冲突/杀毒扫描/EACCES 时如果继续收养，
    // 会把仍然有效的状态文件覆盖成 hadOverride:true，之后停用/卸载不再还原。
    log('preset-sync-state-read-failed', { file, error: errorText(error) })
    return { prior: empty, status: 'unreadable', legacyCleanup: new Map(), backupCleanup: false }
  }
  try {
    const record = JSON.parse(text)
    if (!record || record.v !== STATE_VERSION || !validPrior(record)) {
      log('preset-sync-state-invalid', { file })
      return { prior: empty, status: 'invalid', legacyCleanup: new Map(), backupCleanup: false }
    }
    const prior = new Map()
    for (const [rowId, saved] of Object.entries(record.prior)) {
      if (!MANAGED_ROW_IDS.has(rowId)) {
        // 历史/手工构造的 prior 不能成为改写自定义 preset 的入口。只认本插件
        // 会管理的三个官方行 id；其它行忽略，后续持久化也不会再写回。
        log('preset-sync-prior-row-ignored', { file, rowId })
        continue
      }
      const entry = { config: deepClone(saved.config), hadOverride: saved.hadOverride }
      // mirror 是本次成功写入的目标配置，用来在只剩 .v2 时判断当前配置是否仍是
      // EC 的镜像；旧版写出的 .v2 没有这个字段，按当前 inherited 可计算时再判断。
      if (saved.mirror && typeof saved.mirror === 'object') entry.mirror = deepClone(saved.mirror)
      // 待核验/基线冲突必须随 prior 落盘：其他行清理或重启不能把它变回可信。
      if (saved.verify === true) entry.verify = true
      if (saved.conflict === true) entry.conflict = true
      // 来源不明、只在旧路径出现的行：保留原文件内容供旧版/人工恢复，不能因
      // 新版不认识就把旧路径安全子集清掉。它是未决候选，不是可信 prior。
      if (saved.legacyPreserve === true) entry.legacyPreserve = true
      if (Array.isArray(saved.candidates)) {
        const candidates = []
        let oversized = saved.candidates.length > MAX_CANDIDATES
        for (const candidate of saved.candidates) {
          if (!candidate || typeof candidate !== 'object'
            || !candidate.config || typeof candidate.config !== 'object'
            || typeof candidate.hadOverride !== 'boolean') continue
          const parsed = {
            config: deepClone(candidate.config),
            hadOverride: candidate.hadOverride,
            source: typeof candidate.source === 'string' ? candidate.source : 'unknown',
          }
          if (candidate.mirror && typeof candidate.mirror === 'object') {
            parsed.mirror = deepClone(candidate.mirror)
          }
          if (candidates.length < MAX_CANDIDATES) candidates.push(parsed)
          else oversized = true
        }
        if (candidates.length) entry.candidates = candidates
        if (oversized) {
          entry.candidateOverflow = true
          log('preset-sync-candidates-overflow', { file, rowId, limit: MAX_CANDIDATES })
        }
      }
      prior.set(rowId, entry)
    }
    return {
      prior,
      status: 'ok',
      legacyCleanup: readLegacyCleanup(record.legacyCleanup),
      backupCleanup: record.backupCleanup === true,
    }
  } catch (error) {
    log('preset-sync-state-invalid', { file, error: errorText(error) })
    return { prior: empty, status: 'invalid', legacyCleanup: new Map(), backupCleanup: false }
  }
}

function loadPrior(file, log) {
  if (!file) {
    return {
      prior: new Map(), uncertain: false, unreadable: false,
      primaryStatus: 'absent', legacyStatus: 'absent', candidatesAdded: false, candidateOverflow: false,
      legacyCleanup: new Map(), backupCleanup: false, legacyReadFailed: false,
    }
  }
  const primaryFile = primaryStateFile(file)
  const backupFile = backupStateFile(file)
  const originalPrimary = readPriorFile(primaryFile, log)
  const backup = originalPrimary.status === 'ok'
    ? { prior: new Map(), status: 'skipped' }
    : readPriorFile(backupFile, log)
  let primary = originalPrimary
  let primaryStatus = originalPrimary.status
  if (originalPrimary.status !== 'ok' && backup.status === 'ok') {
    if (originalPrimary.status !== 'absent') {
      log('preset-sync-state-primary-unusable', { file: primaryFile, status: originalPrimary.status })
    }
    log('preset-sync-state-backup-used', {
      file: primaryFile,
      backup: backupFile,
      previousStatus: originalPrimary.status,
    })
    primary = backup
    primaryStatus = 'backup'
  } else if (originalPrimary.status !== 'ok' && originalPrimary.status !== 'absent') {
    log('preset-sync-state-primary-unusable', { file: primaryFile, status: originalPrimary.status })
  }
  const legacy = readPriorFile(file, log)
  const hasOverflow = (prior) => Array.from(prior.values())
    .some((saved) => saved.candidateOverflow === true)
  const legacyOverflow = legacy.status === 'ok' && hasOverflow(legacy.prior)
  if (primary.status === 'ok') {
    const prior = primary.prior
    const legacyCleanup = new Map(primary.legacyCleanup || [])
    let candidatesAdded = false
    let candidateOverflow = hasOverflow(prior) || legacyOverflow
    const addCandidate = (rowId, saved, candidate, front = false) => {
      if (!Array.isArray(saved.candidates)) saved.candidates = []
      const existing = saved.candidates.find((item) => sameCandidateBaseline(item, candidate))
      if (existing) {
        if (!existing.mirror && candidate.mirror) {
          existing.mirror = deepClone(candidate.mirror)
          candidatesAdded = true
        }
        return
      }
      if (saved.candidates.length >= MAX_CANDIDATES) {
        saved.candidateOverflow = true
        candidateOverflow = true
        log('preset-sync-candidates-overflow', { file: primaryFile, rowId, limit: MAX_CANDIDATES })
        return
      }
      if (front) saved.candidates.unshift(candidate)
      else saved.candidates.push(candidate)
      candidatesAdded = true
    }
    if (legacy.status === 'ok') {
      for (const [rowId, saved] of prior) {
        const old = legacy.prior.get(rowId)
        if (!old) {
          // 旧路径只写过它自己管理的行；主文件多出来的行可能是旧版本从未托管
          // 的历史快照，逐行保留待核验，不能因旧路径已重建就信任。
          saved.verify = true
          legacyCleanup.delete(rowId)
          continue
        }
        // 这一行仍在权威 prior 中，旧路径内容由下面的逐行比对处理，不再属于
        // “已从 prior 移除、只剩旧副本待清理”的清理标记。
        legacyCleanup.delete(rowId)
        const sameBaseline = isDeepStrictEqual(saved.config, old.config)
          && saved.hadOverride === old.hadOverride
        if (!sameBaseline) {
          saved.verify = true
          saved.conflict = true
          const primaryCandidate = candidateFrom(saved, 'primary', saved.mirror)
          addCandidate(rowId, saved, primaryCandidate, true)
          const legacyCandidate = candidateFrom(old, 'legacy', old.mirror)
          addCandidate(rowId, saved, legacyCandidate)
          if (saved.legacyPreserve === true) {
            // 旧路径是“原样保留”的唯一现场：同 id 被旧版改成 B 后，必须把 B
            // 作为当前保留值，而不是继续拿 .v2 里的历史 A 覆盖旧路径。
            saved.config = deepClone(old.config)
            saved.hadOverride = old.hadOverride
          }
          continue
        }
        if (!saved.mirror && old.mirror) saved.mirror = deepClone(old.mirror)
        else if (saved.mirror && old.mirror && !isDeepStrictEqual(saved.mirror, old.mirror)) {
          saved.verify = true
        }
        if (old.verify === true) saved.verify = true
        if (old.conflict === true) saved.conflict = true
        if (Array.isArray(saved.candidates) && saved.candidates.length > 1) {
          saved.verify = true
          saved.conflict = true
        }
      }
      for (const [rowId, old] of legacy.prior) {
        if (prior.has(rowId)) continue
        const fingerprint = legacyFingerprint(old)
        if (legacyCleanup.get(rowId) === fingerprint) {
          // 这是我们已从 prior 移除、但上次旧路径更新失败/进程中断留下的同一
          // 份旧副本；精确内容匹配才允许清理，不能被旧版后来改写的新值命中。
          continue
        }
        legacyCleanup.delete(rowId)
        if (primaryStatus === 'backup') {
          // 主文件损坏/缺失时备份可能比旧路径少一行（旧版只写安全子集，或上次保存
          // 先写主文件后未及更新旧路径）。旧路径独有的安全行必须并入，不能因备份
          // 较旧而丢掉仍然有效的 prior；反向备份独有的行已在上面标为待核验。
          prior.set(rowId, deepClone(old))
          continue
        }
        // 健康的权威文件与旧路径行集合不一致：旧路径独有行可能是旧版降级后
        // 新写的用户基线（M1），也可能是未识别来源。没有 mirror 证据时不能
        // 自动覆盖或删除，作为单候选冲突保留在 .v2，并让旧路径继续保存它。
        prior.set(rowId, {
          config: deepClone(old.config),
          hadOverride: old.hadOverride,
          verify: true,
          conflict: true,
          candidates: [{
            config: deepClone(old.config),
            hadOverride: old.hadOverride,
            source: 'legacy',
          }],
          legacyPreserve: true,
        })
        log('preset-sync-legacy-row-preserved', { file: primaryFile, rowId })
      }
      for (const rowId of [...legacyCleanup.keys()]) {
        if (!legacy.prior.has(rowId)) legacyCleanup.delete(rowId)
      }
      for (const rowId of prior.keys()) legacyCleanup.delete(rowId)
    } else {
      if (legacy.status === 'absent') {
        legacyCleanup.clear()
      } else {
        // 旧路径读不出来时不能证明清理标记对应的内容已经消失；只保留不在
        // 权威 prior 中的标记，等待下次可读时核对。
        for (const rowId of [...legacyCleanup.keys()]) {
          if (prior.has(rowId)) legacyCleanup.delete(rowId)
        }
      }
      for (const saved of prior.values()) saved.verify = true
    }
    return {
      prior,
      uncertain: false,
      unreadable: false,
      primaryStatus,
      legacyStatus: legacy.status,
      candidatesAdded,
      candidateOverflow,
      legacyCleanup,
      backupCleanup: primary.backupCleanup === true,
      legacyReadFailed: legacy.status === 'unreadable',
    }
  }
  if (legacy.status === 'ok') {
    return {
      prior: legacy.prior,
      uncertain: false,
      unreadable: false,
      primaryStatus,
      legacyStatus: legacy.status,
      candidatesAdded: false,
      candidateOverflow: legacyOverflow,
      legacyCleanup: new Map(),
      backupCleanup: false,
      legacyReadFailed: legacy.status === 'unreadable',
    }
  }
  if (primary.status === 'absent' && legacy.status === 'absent'
    && (backup.status === 'absent' || backup.status === 'skipped')) {
    return {
      prior: new Map(),
      uncertain: false,
      unreadable: false,
      primaryStatus,
      legacyStatus: legacy.status,
      candidatesAdded: false,
      candidateOverflow: false,
      legacyCleanup: new Map(),
      backupCleanup: false,
      legacyReadFailed: false,
    }
  }
  return {
    prior: new Map(),
    uncertain: true,
    unreadable: primary.status === 'unreadable' || legacy.status === 'unreadable'
      || backup.status === 'unreadable',
    primaryStatus,
    legacyStatus: legacy.status,
    candidatesAdded: false,
    candidateOverflow: false,
    legacyCleanup: new Map(),
    backupCleanup: false,
    legacyReadFailed: legacy.status === 'unreadable',
  }
}

function fsyncDirectoryBestEffort(directory) {
  let fd
  try {
    fd = openSync(directory, 'r')
    fsyncSync(fd)
  } catch {
    // Windows 上目录 fsync 可能不支持；文件本身已 fsync，尽力刷新目录项。
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function writePriorFile(file, payload, log) {
  if (!file) return true
  let tmp = null
  try {
    if (payload === null) {
      try {
        unlinkSync(file)
        fsyncDirectoryBestEffort(dirname(file))
      } catch (error) {
        if (error && error.code !== 'ENOENT') throw error
      }
      return true
    }
    mkdirSync(dirname(file), { recursive: true })
    // 固定临时文件名：闪退/断电最多留下每个目标一个临时文件，下次写入复用并截断，
    // 不会像按 pid 命名那样随每次崩溃无限累积。
    tmp = `${file}${STATE_TEMP_SUFFIX}`
    const fd = openSync(tmp, 'w', 0o600)
    try {
      writeFileSync(fd, payload, { encoding: 'utf8' })
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, file)
    tmp = null
    fsyncDirectoryBestEffort(dirname(file))
    return true
  } catch (error) {
    if (tmp) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
    // 状态写不进去不能让压缩主链失败；没落盘时至少留一条可查的日志。
    log('preset-sync-state-write-failed', { file, error: errorText(error) })
    return false
  }
}

function backupExistingPrior(primary, log) {
  const backupFile = `${primary}${STATE_BACKUP_SUFFIX}`
  try {
    const text = readFileSync(primary, 'utf8')
    let record
    try {
      record = JSON.parse(text)
    } catch {
      return true // 现有主文件已坏，不能拿它覆盖仍然有效的备份
    }
    if (!record || record.v !== STATE_VERSION || !validPrior(record)) return true
    return writePriorFile(backupFile, text, log)
  } catch (error) {
    if (error && error.code === 'ENOENT') return true
    log('preset-sync-state-backup-failed', { file: primary, error: errorText(error) })
    return false
  }
}

function removePriorFile(file, log) {
  if (!file) return true
  try {
    unlinkSync(file)
    fsyncDirectoryBestEffort(dirname(file))
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return true
    log('preset-sync-state-write-failed', { file, error: errorText(error) })
    return false
  }
}

function savePrior(file, prior, log, cleanup = new Map()) {
  if (!file) return true
  const primary = primaryStateFile(file)
  const backup = backupStateFile(file)
  const currentLegacy = readPriorFile(file, () => {})
  if (currentLegacy.status === 'unreadable') {
    // 读不到旧路径时不知道里面是否还有唯一配置；任何替换/删除都可能把它
    // 抹掉。保留两份文件，等读取恢复后再重新核对完整行集合。
    log('preset-sync-legacy-read-failed', { file, phase: 'save' })
    return false
  }
  const currentLegacyRows = currentLegacy.status === 'ok' ? currentLegacy.prior : new Map()
  let candidateOverflow = false
  const addCandidate = (rowId, saved, candidate) => {
    if (!Array.isArray(saved.candidates)) saved.candidates = []
    if (saved.candidates.some((item) => sameCandidateBaseline(item, candidate))) return
    if (saved.candidates.length >= MAX_CANDIDATES) {
      saved.candidateOverflow = true
      candidateOverflow = true
      log('preset-sync-candidates-overflow', { file: primary, rowId, limit: MAX_CANDIDATES })
      return
    }
    saved.candidates.push(candidate)
  }
  // 旧路径可能由降级后的旧版本独立写入。覆盖它之前，先把它独有的行作为
  // 未决候选并回权威 prior；匹配清理标记的同一份旧副本才允许继续清除。
  if (currentLegacy.status === 'ok') {
    for (const [rowId, old] of currentLegacyRows) {
      const saved = prior.get(rowId)
      if (saved && saved.legacyPreserve === true) {
        const sameBaseline = saved.hadOverride === old.hadOverride
          && isDeepStrictEqual(saved.config, old.config)
        if (!sameBaseline) {
          // 保留的是“此刻旧路径里的 B”，不是 .v2 历史候选 A。把 A 和 B 都
          // 留在有界 candidates 里，旧路径继续写 B，并停止自动覆盖该行。
          addCandidate(rowId, saved, candidateFrom(saved, 'primary', saved.mirror))
          addCandidate(rowId, saved, candidateFrom(old, 'legacy', old.mirror))
          saved.config = deepClone(old.config)
          saved.hadOverride = old.hadOverride
          saved.verify = true
          saved.conflict = true
          saved.legacyPreserve = true
          log('preset-sync-legacy-row-preserved', { file: primary, rowId })
        }
        continue
      }
      if (saved) continue
      const fingerprint = legacyFingerprint(old)
      if (cleanup.get(rowId) === fingerprint) continue
      cleanup.delete(rowId)
      prior.set(rowId, {
        config: deepClone(old.config),
        hadOverride: old.hadOverride,
        verify: true,
        conflict: true,
        candidates: [{
          config: deepClone(old.config),
          hadOverride: old.hadOverride,
          source: 'legacy',
        }],
        legacyPreserve: true,
      })
      log('preset-sync-legacy-row-preserved', { file: primary, rowId })
    }
  }
  if (candidateOverflow) return false
  const desiredLegacy = {}
  for (const [rowId, saved] of prior) {
    if (saved.legacyPreserve === true) {
      // legacyPreserve 只保住“旧路径此刻仍有的那一行”；旧版已经删掉/还原它后，
      // 不能凭 .v2 里的候选把它重新写回旧路径，否则会复活已被消费的旧值。
      if (currentLegacy.status !== 'ok' || !currentLegacyRows.has(rowId)) continue
      const current = currentLegacyRows.get(rowId)
      desiredLegacy[rowId] = {
        config: deepClone(current.config),
        hadOverride: current.hadOverride,
      }
      continue
    }
    if (!legacySafeEntry(saved)) continue
    desiredLegacy[rowId] = {
      config: deepClone(saved.config),
      hadOverride: saved.hadOverride,
    }
  }
  // 写主文件前记录“旧路径里将被覆盖/删除的行”的精确身份。若随后崩溃或
  // 旧路径更新失败，下次加载只清理指纹仍相同的旧副本；旧版后来改写的新值
  // 指纹不同，会被当作未决数据保全。
  const cleanupNext = new Map(cleanup)
  if (currentLegacy.status === 'ok') {
    for (const [rowId, old] of currentLegacyRows) {
      const desired = desiredLegacy[rowId]
      if (desired && desired.hadOverride === old.hadOverride
        && isDeepStrictEqual(desired.config, old.config)) {
        cleanupNext.delete(rowId)
      } else {
        cleanupNext.set(rowId, legacyFingerprint(old))
      }
    }
    for (const rowId of [...cleanupNext.keys()]) {
      if (!currentLegacyRows.has(rowId)) cleanupNext.delete(rowId)
    }
  } else if (currentLegacy.status === 'absent') {
    cleanupNext.clear()
  }
  const record = { v: STATE_VERSION, prior: Object.fromEntries(prior) }
  if (cleanupNext.size > 0) record.legacyCleanup = Object.fromEntries(cleanupNext)
  const payload = `${JSON.stringify(record)}\n`
  const emptyPayload = `${JSON.stringify({ v: STATE_VERSION, prior: {} })}\n`

  if (prior.size === 0) {
    // 空 prior 先写空权威文件遮蔽旧路径与备份，再清理旧路径。删除失败时
    // 必须原子写空中和它；两者都失败就保留空主文件和清理标记，报告失败重试。
    const maskRecord = { v: STATE_VERSION, prior: {}, backupCleanup: true }
    if (cleanupNext.size > 0) maskRecord.legacyCleanup = Object.fromEntries(cleanupNext)
    const maskPayload = `${JSON.stringify(maskRecord)}\n`
    if (!writePriorFile(primary, maskPayload, log)) return false
    let legacyClean = removePriorFile(file, log)
    if (!legacyClean) legacyClean = writePriorFile(file, emptyPayload, log)
    if (!legacyClean) {
      log('preset-sync-legacy-unsafe', { file })
      cleanup.clear()
      for (const [rowId, fingerprint] of cleanupNext) cleanup.set(rowId, fingerprint)
      return false
    }
    cleanup.clear()
    // 空主文件必须留到过期备份也删掉之后；否则重启会从仅剩的 .bak 回退，
    // 把用户已选择的新配置覆盖回旧镜像。清理进度写在空主文件里跨重启重试。
    if (!removePriorFile(backup, log)) return false
    if (!removePriorFile(primary, log)) return false
    return true
  }
  // 首选文件带独立后缀：旧版卸载还原只会处理旧路径，热升级时即使它把旧
  // prior 删掉，本版仍能恢复 PTC 等新增目标的原配置。只有权威文件写成功
  // 才更新旧路径，避免两份状态在失败时一旧一新、下次优先读错。
  // 覆盖权威文件前先保存上一份有效主文件为单一 .bak；写入本身用固定临时文件
  // + fsync + rename，断电/闪退后最多丢最后一次写入，不会把唯一候选留在半截文件里。
  backupExistingPrior(primary, log)
  if (!writePriorFile(primary, payload, log)) return false
  // 旧路径给不认识 verify/conflict/candidates 的 0.2.39 读取；正常只写已确认
  // 可持续托管的安全行；来源不明的 legacyPreserve 行按原值保留，避免吞掉旧版
  // 后来独立写入的基线。绝不把其它待核验旧值重新交给旧版去重放。
  let legacyClean = false
  if (Object.keys(desiredLegacy).length === 0) {
    legacyClean = removePriorFile(file, log)
  } else {
    legacyClean = writePriorFile(file, `${JSON.stringify({ v: STATE_VERSION, prior: desiredLegacy })}\n`, log)
  }
  if (!legacyClean) {
    // 旧路径仍可能保留 pre-T843 的 verify/conflict 行；写入安全子集失败时
    // 必须删除或用空 prior 中和，不能让旧版随后重放未经核验的值。
    legacyClean = removePriorFile(file, log)
    if (!legacyClean) legacyClean = writePriorFile(file, emptyPayload, log)
  }
  if (!legacyClean) {
    log('preset-sync-legacy-unsafe', { file })
    cleanup.clear()
    for (const [rowId, fingerprint] of cleanupNext) cleanup.set(rowId, fingerprint)
    return false
  }
  cleanup.clear()
  if (cleanupNext.size > 0) {
    // 旧路径已安全更新，清掉刚才为崩溃恢复记录的清理标记。若这一步失败，
    // 证据与旧路径都已安全，返回失败让调度器再试；重启加载也会过滤陈旧标记。
    const cleanRecord = `${JSON.stringify({ v: STATE_VERSION, prior: Object.fromEntries(prior) })}\n`
    if (!writePriorFile(primary, cleanRecord, log)) return false
  }
  return true
}

function readRows(editor, log) {
  try {
    const rows = editor.configuration()
    if (!Array.isArray(rows)) {
      log('preset-sync-read-failed', { error: `configuration() returned ${typeof rows}` })
      return null
    }
    return rows
  } catch (error) {
    log('preset-sync-read-failed', { error: errorText(error) })
    return null
  }
}

function entryOf(rows, rowId) {
  return rows.find((item) => item && item.entry && item.entry.options && item.entry.options.id === rowId)
}

/**
 * 创建串行执行器：enable 与 disable 可能紧挨着发生，写入/还原不能交错。
 * @param editor - host configEditor service
 * @param log - (event, detail) => void
 * @param stateFile - 测试可注入的 prior 文件；默认按 profile patch 路径派生
 * @param home - 测试/宿主可注入的 DSH_HOME；用于识别 home patch
 * @param runtimeVersion - 宿主公开的 profileContext.runtimeVersion；决定仍存在的官方 preset 目标
 * @returns 同步、还原、卸载三个操作
 */
export function createPresetSync({ editor, log = () => {}, stateFile = undefined, home = undefined, runtimeVersion = undefined }) {
  const file = stateFile === undefined ? defaultStateFile(editor) : stateFile
  const homeFile = typeof home === 'string' && home.length > 0 ? join(home, 'cordis.patch.yml') : undefined
  const targets = presetTargetsForHost(runtimeVersion)
  const activeRowIds = new Set(targets.map((target) => target.rowId))
  // 同一 profile 的较新 controller 会认领所有权；旧 module 实例（热升级时
  // Node 缓存中仍可由旧卸载任务持有）不能再还原/写配置或删 prior。
  let owners = globalThis[PRESET_OWNERS]
  if (!(owners instanceof Map)) {
    owners = new Map()
    globalThis[PRESET_OWNERS] = owners
  }
  const ownerKey = typeof editor?.documentPath === 'string' && editor.documentPath.length > 0
    ? `doc:${editor.documentPath}`
    : (typeof file === 'string' && file.length > 0 ? `file:${file}` : null)
  let ownerToken = null
  if (ownerKey) {
    const current = owners.get(ownerKey)
    const token = current && Number.isFinite(current.token) ? current.token : 0
    ownerToken = token + 1
    owners.set(ownerKey, { token: ownerToken })
  }
  const isCurrent = () => !ownerKey || owners.get(ownerKey)?.token === ownerToken
  let supersededLogged = false
  const noteSuperseded = (phase) => {
    if (supersededLogged) return
    supersededLogged = true
    log('preset-sync-superseded', { phase, owner: ownerKey })
  }
  // 同一时刻只记一次“当前护栏状态”，避免每轮 sync 都刷同一条；状态变化时重新记。
  let homeGuardNotice = null
  const noteHomeGuard = (event, detail) => {
    if (homeGuardNotice === event) return
    homeGuardNotice = event
    log(event, detail)
  }
  // home patch 是所有 profile 共享的；它一旦提到目标行，写 profile 覆盖就会和 home 层
  // 抢同一行，还原 prior 也会跨 profile 串。这里只做 fail-closed：不写、不还原。
  // 用子串检测而不是 YAML 解析：命中只可能是“更保守地跳过”，不会把 home 行误当成 profile 行。
  const blockedByHomePatch = (extraRowIds = []) => {
    if (!homeFile) {
      // configEditor 存在但 profileContext.home 取不到：无法判断 home 层，保持旧行为，
      // 但必须留下可诊断日志；不静默降级。
      noteHomeGuard('preset-sync-home-unknown', { reason: 'profileContext.home missing' })
      return false
    }
    let text
    try {
      text = readFileSync(homeFile, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        homeGuardNotice = null
        return false
      }
      noteHomeGuard('preset-sync-home-patch-unreadable', { file: homeFile, error: errorText(error) })
      return true
    }
    const blocked = targets.some((target) => text.includes(target.rowId))
      || extraRowIds.some((rowId) => text.includes(rowId))
    if (!blocked) {
      homeGuardNotice = null
      return false
    }
    noteHomeGuard('preset-sync-home-patch-unsupported', { file: homeFile })
    return true
  }
  // rowId -> { config: 改前完整 config, hadOverride: 改前是否已有 profile 覆盖 }
  const loaded = loadPrior(file, log)
  const prior = loaded.prior
  // 回滚读取旧路径失败时暂存的待决回滚；任何后续持久化前必须先完成
  // 核对所有权与旧路径，不能只跳过当次 persist 就让下一目标覆盖外部新值。
  const pendingRollbacks = new Map()
  const legacyCleanup = loaded.legacyCleanup instanceof Map ? loaded.legacyCleanup : new Map()
  // 状态文件坏掉/版本不认识时不能把“当前配置”当成用户原配置；收养按现状保真，
  // 宁可留一行覆盖，也不静默删用户配置。日志已经由 loadPrior 记过。
  let priorUncertain = loaded.uncertain
  let priorUnreadable = loaded.unreadable
  if (priorUncertain) log('preset-sync-prior-uncertain', { file, unreadable: priorUnreadable })
  const restoreRetiredLogged = new Set()
  const conflictPreservedLogged = new Set()
  let editorUnsupportedLogged = false
  let candidateOverflow = loaded.candidateOverflow === true
  let primaryStatus = loaded.primaryStatus
  let legacyReadFailed = loaded.legacyReadFailed === true
  let backupCleanup = loaded.backupCleanup === true
  let candidatesDirty = loaded.candidatesAdded === true && !candidateOverflow
  let overflowBlockedLogged = false
  let stateWriteFailed = legacyCleanup.size > 0 || backupCleanup || legacyReadFailed
  let chain = Promise.resolve()

  const enqueue = (run) => {
    const next = chain.then(run)
    // run 自己记录错误；这条 catch 只保证队列继续前进。
    chain = next.catch(() => {})
    return next
  }

  const logOverflowBlocked = (phase) => {
    if (overflowBlockedLogged) return
    overflowBlockedLogged = true
    log('preset-sync-candidates-overflow', {
      file: file ? primaryStateFile(file) : null,
      limit: MAX_CANDIDATES,
      phase,
    })
  }

  const persist = () => {
    if (candidateOverflow) {
      // 达到候选上限：保留现有权威/旧路径原样，不能通过持久化把另一份候选删掉。
      logOverflowBlocked('persist')
      return false
    }
    const ok = savePrior(file, prior, log, legacyCleanup)
    if (ok) {
      candidatesDirty = false
      stateWriteFailed = false
    } else {
      stateWriteFailed = true
      // 保存前重读旧路径时也可能需要追加第 5 份候选。loadPrior 的溢出标志
      // 在控制器里；保存期发现的溢出同样必须立即转成“停止自动写入”，
      // 不能只是丢一次持久化失败、让下一次调用误以为还能继续。
      if (Array.from(prior.values()).some((saved) => saved.candidateOverflow === true)) {
        candidateOverflow = true
        logOverflowBlocked('save')
      }
    }
    return ok
  }

  /** 新基线/重新基线/选定冲突候选必须先有可恢复证据，再允许提交镜像。 */
  const persistBeforeCommit = (rowId) => {
    if (persist()) return
    log('preset-sync-prior-save-failed', { rowId, phase: 'before-edit-commit' })
    throw new Error('preset-sync: prior state could not be saved before config commit')
  }

  /** 删除已还原/已判陈旧的行前，记下它最后可能留在旧路径的精确内容。 */
  const dropPriorRow = (rowId, saved = prior.get(rowId)) => {
    if (saved) legacyCleanup.set(rowId, legacyFingerprint(saved))
    prior.delete(rowId)
  }

  // 从旧版状态文件升级时的权威副本写回必须等 home 护栏放行后再做；
  // 护栏命中时不能为迁移而新建/改动状态文件。
  const migrateLegacyPrior = () => {
    if (file && prior.size > 0 && primaryStatus !== 'ok') persist()
    else if (candidatesDirty) persist()
  }

  const reloadPriorState = () => {
    const fresh = loadPrior(file, log)
    prior.clear()
    for (const [rowId, saved] of fresh.prior) prior.set(rowId, saved)
    legacyCleanup.clear()
    for (const [rowId, fingerprint] of fresh.legacyCleanup || []) legacyCleanup.set(rowId, fingerprint)
    priorUncertain = fresh.uncertain
    priorUnreadable = fresh.unreadable
    primaryStatus = fresh.primaryStatus
    candidateOverflow = fresh.candidateOverflow === true
    candidatesDirty = fresh.candidatesAdded === true && !candidateOverflow
    legacyReadFailed = fresh.legacyReadFailed === true
    backupCleanup = fresh.backupCleanup === true
    stateWriteFailed = legacyCleanup.size > 0 || backupCleanup || legacyReadFailed
    if (priorUncertain) log('preset-sync-prior-uncertain', { file, unreadable: priorUnreadable })
  }

  /**
   * 旧路径读失败时不能拿不完整的内存集合覆盖/删除它。每次动作前先探测；
   * 可读后重新加载两份完整状态，再继续本次动作。
   */
  const ensureLegacyReadable = (phase) => {
    if (!file) return true
    if (!legacyReadFailed) {
      const probe = readPriorFile(file, () => {})
      if (probe.status === 'unreadable') legacyReadFailed = true
    }
    if (!legacyReadFailed) return true
    reloadPriorState()
    if (!legacyReadFailed) return true
    log('preset-sync-legacy-read-failed', { file, phase })
    return false
  }

  const logConflictPreserved = (rowId, saved) => {
    if (conflictPreservedLogged.has(rowId)) return
    conflictPreservedLogged.add(rowId)
    log('preset-sync-conflict-preserved', {
      rowId,
      candidateSources: Array.isArray(saved && saved.candidates)
        ? saved.candidates.map((candidate) => candidate && candidate.source ? candidate.source : 'unknown')
        : [],
      stateFile: file ? primaryStateFile(file) : null,
    })
  }

  /**
   * 待核验行必须在编辑锁内用历史 mirror 证据核对。没有 mirror 就无法证明
   * current 是 EC 写出的镜像，不能拿当前 inherited 重算来替代旧证据。
   */
  const isLockedMirror = (current, saved) => !!(
    saved && saved.mirror && typeof saved.mirror === 'object'
    && isDeepStrictEqual(current, saved.mirror)
  )

  /** 在编辑锁内取 current/inherited 快照但立即抛错中止提交，不写配置。 */
  const inspectLocked = async (entry) => {
    let snapshot = null
    try {
      await editor.edit(entry, (current, inherited) => {
        if (!isCurrent()) {
          noteSuperseded('inspect-superseded')
          throw supersededError()
        }
        snapshot = {
          current: deepClone(current && typeof current === 'object' ? current : {}),
          inherited: deepClone(inherited),
        }
        throw lockSnapshotError()
      })
    } catch (error) {
      if (isSupersededError(error)) throw error
      if (!isLockSnapshotError(error)) {
        if (!isCurrent()) {
          noteSuperseded('inspect-failed-superseded')
          throw supersededError()
        }
        throw error
      }
    }
    if (!isCurrent()) {
      noteSuperseded('inspect-after-superseded')
      throw supersededError()
    }
    if (!snapshot) throw new Error('preset-sync: lock snapshot unavailable')
    return snapshot
  }

  /**
   * 把一行回滚到 previous；若旧路径已被其它写入者改动，则保全外部新值。
   * 返回 false 只表示候选超限、不能再安全落盘，调用方必须停写。
   */
  const applyRollback = (rowId, previous, precommitBaseline, legacyRow) => {
    if (legacyRow && precommitBaseline && !sameCandidateBaseline(legacyRow, precommitBaseline)) {
      const saved = previous ? deepClone(previous) : null
      const candidates = saved && Array.isArray(saved.candidates)
        ? deepClone(saved.candidates)
        : []
      if (saved && candidates.length === 0) {
        candidates.push(candidateFrom(saved, 'primary', saved.mirror))
      }
      if (!candidates.some((candidate) => sameCandidateBaseline(candidate, legacyRow))) {
        if (candidates.length >= MAX_CANDIDATES) {
          candidateOverflow = true
          logOverflowBlocked('rollback-legacy-external')
          stateWriteFailed = true
          return false
        }
        candidates.push(candidateFrom(legacyRow, 'legacy', legacyRow.mirror))
      }
      const preserved = saved || {}
      preserved.config = deepClone(legacyRow.config)
      preserved.hadOverride = legacyRow.hadOverride
      preserved.verify = true
      preserved.conflict = true
      preserved.candidates = candidates
      preserved.legacyPreserve = true
      delete preserved.mirror
      prior.set(rowId, preserved)
      return true
    }
    if (previous) {
      prior.set(rowId, deepClone(previous))
      return true
    }
    const current = prior.get(rowId)
    if (!current || current.legacyPreserve === true) return true
    if (precommitBaseline && sameCandidateBaseline(current, precommitBaseline)) {
      // 只撤销本事务写出的、仍保持同一内容的兼容行；若旧版/其它写入者
      // 已改成别的值，不把外部新证据一起删掉。
      legacyCleanup.set(rowId, legacyFingerprint(precommitBaseline))
      prior.delete(rowId)
    }
    return true
  }

  /**
   * 完成上次因旧路径读取失败而暂存的行级回滚。失败时保留 pending 并停写；
   * 只有本批撤销/外部候选保全全部成功落盘后，才清掉待决项。
   */
  const resolvePendingRollbacks = (phase) => {
    if (!pendingRollbacks.size) return true
    const applied = []
    for (const [rowId, pending] of pendingRollbacks) {
      if (!isCurrent()) return false
      const legacy = readPriorFile(file, () => {})
      if (legacy.status === 'unreadable') {
        stateWriteFailed = true
        log('preset-sync-rollback-deferred', { rowId, phase, reason: 'legacy-unreadable' })
        return false
      }
      const legacyRow = legacy.status === 'ok' ? legacy.prior.get(rowId) : null
      if (!applyRollback(rowId, pending.previous, pending.precommitBaseline, legacyRow)) {
        log('preset-sync-rollback-deferred', { rowId, phase, reason: 'candidates-overflow' })
        return false
      }
      applied.push(rowId)
    }
    if (applied.length && !persist()) return false
    for (const rowId of applied) pendingRollbacks.delete(rowId)
    return true
  }

  const sync = () => enqueue(async () => {
    let retry = false
    let failed = false
    let reason
    try {
      if (!isCurrent()) {
        noteSuperseded('sync')
        return { retry: false, superseded: true }
      }
      if (!ensureLegacyReadable('sync')) return { retry: true, failed: true, reason: 'state-unreadable' }
      if (candidateOverflow) {
        logOverflowBlocked('sync')
        return { retry: false, failed: true, reason: 'candidates-overflow' }
      }
      if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
        if (!editorUnsupportedLogged) {
          editorUnsupportedLogged = true
          log('preset-sync-editor-unsupported', { hasEditor: Boolean(editor) })
        }
        return { retry: false, failed: true, reason: 'editor-unsupported' }
      }
      if (blockedByHomePatch()) {
        return {
          retry: false,
          failed: true,
          reason: homeGuardNotice === 'preset-sync-home-patch-unreadable'
            ? 'home-patch-unreadable'
            : 'home-patch-unsupported',
        }
      }
      const rows = readRows(editor, log)
      if (!rows) return { retry: true, failed: true, reason: 'configuration-unreadable' }
      if (!resolvePendingRollbacks('sync')) {
        return { retry: true, failed: true, reason: 'state-write-failed' }
      }
      migrateLegacyPrior()
      if (stateWriteFailed) persist()
      const pending = []
      for (const target of targets) {
        const row = entryOf(rows, target.rowId)
        if (!row) {
          retry = true
          log('preset-sync-target-missing', { rowId: target.rowId })
          continue
        }
        const inherited = row.inherited
        if (!inherited || typeof inherited !== 'object' || !Array.isArray(inherited.plugins)) {
          retry = true
          log('preset-sync-inherited-invalid', { rowId: target.rowId })
          continue
        }
        const desired = deepClone(inherited)
        const hits = patchTargetRows(desired.plugins)
        if (hits.length === 0) {
          retry = true
          log('preset-sync-row-missing', { rowId: target.rowId, target: TARGET_ROW_ID })
          continue
        }
        // 只有“读不出来”（共享冲突/权限）才跳过写入等下次读回；格式损坏仍按
        // B3 的收养语义自愈：按当前行现状记 prior 并写回，不删覆盖行。
        if (priorUnreadable && !prior.has(target.rowId)) {
          retry = true
          log('preset-sync-prior-uncertain-skip', { rowId: target.rowId })
          continue
        }
        if (isDeepStrictEqual(row.entry.options.config, desired)) {
          // 当前配置已经是镜像，但没有 prior。不能断言“本来是官方配置”：用户或其他
          // 插件可能本来就写了一个恰好相同的覆盖行（本机 preset-live 就是）。按现状
          // 保真记 prior；只有明确记录过 hadOverride:false 才在还原时删覆盖行。
          // 这条分支也是状态文件损坏/丢失时的唯一退路：宁可保留覆盖行，也不静默删配置。
          const saved = prior.get(target.rowId)
          if (!saved) {
            prior.set(target.rowId, {
              config: deepClone(row.entry.options.config),
              hadOverride: !isDeepStrictEqual(row.entry.options.config, inherited),
              mirror: deepClone(row.entry.options.config),
            })
            persist()
            log('preset-sync-adopted', {
              rowId: target.rowId,
              presetId: target.presetId,
              hadOverride: prior.get(target.rowId).hadOverride,
              priorUncertain,
            })
            continue
          }
          if (saved.verify === true || isConflictEntry(saved)) {
            // “等于当前目标”不能替代历史镜像证据：待核验行不得在这里改写 mirror。
            // 用一次中止提交的锁内快照取得 current/inherited；仍等于目标就不写配置。
            let snapshot
            try {
              snapshot = await inspectLocked(row.entry)
            } catch (error) {
              if (isSupersededError(error)) return { retry: false, superseded: true }
              retry = true
              log('preset-sync-lock-snapshot-failed', { rowId: target.rowId, error: errorText(error) })
              continue
            }
            const liveInherited = snapshot.inherited
            if (!liveInherited || typeof liveInherited !== 'object' || !Array.isArray(liveInherited.plugins)) {
              retry = true
              log('preset-sync-inherited-invalid', { rowId: target.rowId })
              continue
            }
            const liveDesired = deepClone(liveInherited)
            if (patchTargetRows(liveDesired.plugins).length === 0) {
              retry = true
              log('preset-sync-row-missing', { rowId: target.rowId, target: TARGET_ROW_ID })
              continue
            }
            if (!isDeepStrictEqual(snapshot.current, liveDesired)) {
              // 锁内已经不再等于目标：交给正常编辑循环，在锁内重新核对后再写入。
              pending.push({ target, row })
              continue
            }
            if (isConflictEntry(saved)) {
              const pick = resolveConflictCandidate(snapshot.current, saved)
              if (!pick) {
                logConflictPreserved(target.rowId, saved)
                persist()
                failed = true
                reason = 'conflict-preserved'
                continue
              }
              prior.set(target.rowId, {
                config: deepClone(pick.config),
                hadOverride: pick.hadOverride,
                mirror: deepClone(liveDesired),
              })
              persist()
              log('preset-sync-conflict-resolved', {
                rowId: target.rowId,
                source: typeof pick.source === 'string' ? pick.source : 'unknown',
              })
              continue
            }
            if (isLockedMirror(snapshot.current, saved)) {
              saved.mirror = deepClone(liveDesired)
              delete saved.verify
              delete saved.conflict
              delete saved.candidates
              persist()
              log('preset-sync-pending-verified', { rowId: target.rowId })
            } else {
              prior.set(target.rowId, {
                config: deepClone(snapshot.current),
                hadOverride: !isDeepStrictEqual(snapshot.current, liveInherited),
                mirror: deepClone(liveDesired),
              })
              persist()
              log('preset-sync-pending-rebaselined', { rowId: target.rowId, conflict: false })
            }
            continue
          }
          if (!saved.mirror || !isDeepStrictEqual(saved.mirror, row.entry.options.config)) {
            saved.mirror = deepClone(row.entry.options.config)
            persist()
          }
          continue
        }
        pending.push({ target, row })
      }

      for (const { target, row } of pending) {
        if (!isCurrent()) {
          noteSuperseded('sync-before-edit')
          return { retry: false, superseded: true }
        }
        const previous = prior.has(target.rowId) ? deepClone(prior.get(target.rowId)) : null
        let precommitBaseline = null
        let precommitSaved = false
        const rollbackRow = () => {
          // 失败回滚不只撤销内存里的预写：旧路径可能已经被另一个独立编辑器
          // 视图（例如降级后的旧版）改写过。先核对旧路径是否仍等于本事务实际
          // 预写的 baseline；不同就保留外部新值，与旧候选一起转成待核验冲突，
          // 不能让恢复 previous 后的持久化把它覆盖掉。
          if (precommitSaved && precommitBaseline && file) {
            const legacy = readPriorFile(file, () => {})
            if (legacy.status === 'unreadable') {
              // 读不到旧路径时无法证明预写副本仍归本事务；保留整行回滚信息，
              // 立即停止本批写入，后续动作持久化前必须先完成归属核对。
              pendingRollbacks.set(target.rowId, {
                previous: deepClone(previous),
                precommitBaseline: deepClone(precommitBaseline),
              })
              stateWriteFailed = true
              log('preset-sync-rollback-deferred', {
                rowId: target.rowId,
                phase: 'edit-failed',
                reason: 'legacy-unreadable',
              })
              return false
            }
            const legacyRow = legacy.status === 'ok' ? legacy.prior.get(target.rowId) : null
            if (!applyRollback(target.rowId, previous, precommitBaseline, legacyRow)) {
              pendingRollbacks.set(target.rowId, {
                previous: deepClone(previous),
                precommitBaseline: deepClone(precommitBaseline),
              })
              log('preset-sync-rollback-deferred', {
                rowId: target.rowId,
                phase: 'edit-failed',
                reason: 'candidates-overflow',
              })
              return false
            }
            return true
          }
          return applyRollback(target.rowId, previous, precommitBaseline, null)
        }
        const capturePrecommit = () => {
          precommitBaseline = deepClone(prior.get(target.rowId))
        }
        let appliedMirror = null
        let rebaselined = false
        let conflictSource = null
        try {
          await editor.edit(row.entry, (current, inherited) => {
            // 宿主 edit 可能在锁上等待很久；等锁期间新 controller 可能已经接管。
            // 失效后不能再把当前（可能已是镜像）记成改前基线，也不能写回配置。
            if (!isCurrent()) {
              noteSuperseded('sync-edit-superseded')
              throw supersededError()
            }
            if (!inherited || typeof inherited !== 'object' || !Array.isArray(inherited.plugins)) {
              throw new Error('preset-sync: inherited.plugins is not an array inside the config lock')
            }
            const desired = deepClone(inherited)
            if (patchTargetRows(desired.plugins).length === 0) {
              throw new Error(`preset-sync: ${TARGET_ROW_ID} disappeared inside the config lock`)
            }
            const existing = prior.get(target.rowId)
            if (!existing) {
              // current/inherited 由宿主在锁内现算；prior 存的是真正改前的完整配置。
              prior.set(target.rowId, {
                config: deepClone(current && typeof current === 'object' ? current : {}),
                hadOverride: !isDeepStrictEqual(current, inherited),
              })
              capturePrecommit()
              persistBeforeCommit(target.rowId)
              precommitSaved = true
            } else if (isConflictEntry(existing)) {
              const pick = resolveConflictCandidate(current, existing)
              if (!pick) throw conflictPreserveError()
              conflictSource = typeof pick.source === 'string' ? pick.source : 'unknown'
              prior.set(target.rowId, {
                config: deepClone(pick.config),
                hadOverride: pick.hadOverride,
              })
              capturePrecommit()
              persistBeforeCommit(target.rowId)
              precommitSaved = true
            } else if (existing.verify === true && !isLockedMirror(current, existing)) {
              // 待核验行在锁内已不是 EC 镜像：用户或旧版本改过，不能继续用旧 A
              // 作基线。把锁内 current 记为重新启用的新基线，再写镜像。
              prior.set(target.rowId, {
                config: deepClone(current && typeof current === 'object' ? current : {}),
                hadOverride: !isDeepStrictEqual(current, inherited),
              })
              rebaselined = true
              capturePrecommit()
              persistBeforeCommit(target.rowId)
              precommitSaved = true
            }
            appliedMirror = deepClone(desired)
            return desired
          })
          if (!isCurrent()) {
            noteSuperseded('sync-after-edit')
            return { retry: false, superseded: true }
          }
          const saved = prior.get(target.rowId)
          if (saved && appliedMirror) {
            saved.mirror = appliedMirror
            if (saved.verify === true || saved.conflict === true || saved.candidates) {
              // 已在锁内核对并成功写入；该行重新成为持续托管的基线。
              delete saved.verify
              delete saved.conflict
              delete saved.candidates
            }
            persist()
          }
          if (conflictSource) {
            log('preset-sync-conflict-resolved', {
              rowId: target.rowId,
              source: conflictSource,
            })
          }
          if (rebaselined) {
            log('preset-sync-pending-rebaselined', {
              rowId: target.rowId,
              conflict: previous && previous.conflict === true,
            })
          }
          log('preset-sync-applied', { rowId: target.rowId, presetId: target.presetId })
        } catch (error) {
          if (isSupersededError(error)) return { retry: false, superseded: true }
          // 失去所有权的旧 controller 连失败回滚也不能动共享 prior：新 controller
          // 可能已经读取了这条 prior 并接管（否则旧提交失败会删掉继任者的快照）。
          if (!isCurrent()) {
            noteSuperseded('sync-edit-failed')
            return { retry: false, superseded: true }
          }
          if (isConflictPreserveError(error)) {
            if (rollbackRow()) persist()
            else break
            logConflictPreserved(target.rowId, previous || prior.get(target.rowId))
            failed = true
            reason = 'conflict-preserved'
            continue
          }
          retry = true
          // 一个目标失败不阻止另一个；失败后把 prior 恢复成编辑前的完整快照，
          // 包括刚补的基线、pending 标记和旧 mirror，避免把未提交的改动记成事实。
          if (rollbackRow()) persist()
          else break
          log('preset-sync-edit-failed', { rowId: target.rowId, error: errorText(error) })
        }
      }
    } catch (error) {
      retry = true
      failed = true
      reason = 'unexpected'
      log('preset-sync-unexpected', { error: errorText(error) })
    }
    if (stateWriteFailed) {
      retry = true
      failed = true
      reason = reason || 'state-write-failed'
    }
    return { retry, failed: failed || retry || Boolean(reason), ...(reason ? { reason } : {}) }
  })

  const restore = () => enqueue(async () => {
    let retry = false
    try {
      if (!isCurrent()) {
        noteSuperseded('restore')
        return { retry: false, superseded: true }
      }
      if (!ensureLegacyReadable('restore')) return { retry: true }
      if (candidateOverflow) {
        logOverflowBlocked('restore')
        return { retry: false }
      }
      if (!prior.size && pendingRollbacks.size === 0) {
        if (!stateWriteFailed) return { retry: false }
        // 最后一行已还原但空状态落盘失败：即使内存 prior 已空，也要在下次
        // restore 继续重试清理，否则磁盘旧 prior 会在重启/权限恢复后复活。
        if (blockedByHomePatch([])) return { retry: false }
        persist()
        return { retry: stateWriteFailed }
      }
      if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
        log('preset-sync-restore-unavailable', { rows: [...prior.keys()] })
        return { retry: false }
      }
      const rows = readRows(editor, log)
      // configuration() 抛错/返回非数组不等于目标行退役；这时保留 prior 并重试，
      // 不能把 PTC 等旧代际 prior 误判成 retired 后停手。
      if (!rows) return { retry: true }
      if (!prior.size && pendingRollbacks.size === 0) return { retry: false }
      // restore 不只还原“当前代际的目标”：版本字段丢失/宿主降级后，旧 prior 里的
      // preset-ptc 仍可能存在于 profile；这种行不还原会留下 auto=false。先按当前
      // 配置找出仍存在的 prior 行，home 护栏也把它们纳入检查。真正缺失的行再按
      // “当前目标缺失 → retry；已退役 → 跳过并保留 prior”处理。
      const presentPriorRowIds = [...new Set([...prior.keys(), ...pendingRollbacks.keys()])]
        .filter((rowId) => Boolean(entryOf(rows, rowId)))
      if (blockedByHomePatch(presentPriorRowIds)) return { retry: false }
      if (!resolvePendingRollbacks('restore')) return { retry: true }
      migrateLegacyPrior()
      if (stateWriteFailed) persist()
      for (const [rowId, saved] of [...prior.entries()]) {
        if (!isCurrent()) {
          noteSuperseded('restore-before-edit')
          return { retry: false, superseded: true }
        }
        if (!MANAGED_ROW_IDS.has(rowId)) continue
        const row = entryOf(rows, rowId)
        if (!row) {
          if (!activeRowIds.has(rowId)) {
            // 行已不存在且不在当前目标：可能是 0.4.1+ 已移除的 preset-cordis。
            // 只跳过它，不重试、不删除 prior：状态文件保留原貌，旧宿主上仍可继续用于还原。
            if (!restoreRetiredLogged.has(rowId)) {
              restoreRetiredLogged.add(rowId)
              log('preset-sync-restore-target-retired', {
                rowId,
                runtimeVersion: typeof runtimeVersion === 'string' ? runtimeVersion : null,
              })
            }
            continue
          }
          // 不能因为一次读空/目标行暂时不在就删 prior：configuration() 可能瞬时
          // 抛错被 readRows 吞成 []，或者目标行只是晚到；删了跨重启还原就永久失效。
          log('preset-sync-restore-target-missing', { rowId })
          retry = true
          continue
        }
        let conflictSource = null
        try {
          if (priorUncertain) log('preset-sync-restore-uncertain', { rowId })
          // 原来没有覆盖：写回锁内最新 inherited，让官方配置重新生效（也会删空覆盖行）。
          // 原来已有覆盖：恢复用户/上一插件的原配置；不猜它是不是 auto:false。
          await editor.edit(row.entry, (current, inherited) => {
            if (!isCurrent()) {
              noteSuperseded('restore-edit-superseded')
              throw supersededError()
            }
            if (isConflictEntry(saved)) {
              const pick = resolveConflictCandidate(current, saved)
              if (!pick) throw conflictPreserveError()
              conflictSource = typeof pick.source === 'string' ? pick.source : 'unknown'
              return pick.hadOverride ? deepClone(pick.config) : deepClone(inherited)
            }
            if (saved.verify === true) {
              // 待核验行若在锁内已不是上次写入的镜像（旧版本已还原后用户改过、
              // 或锁内被改），必须终止这次提交；返回 current 会让宿主把它当作
              // 一次成功写入，掩盖“根本没有写回 prior”的事实。
              if (!isLockedMirror(current, saved)) {
                throw stalePriorError('config-not-mirror')
              }
            }
            return saved.hadOverride ? deepClone(saved.config) : deepClone(inherited)
          })
          if (!isCurrent()) {
            noteSuperseded('restore-after-edit')
            return { retry: false, superseded: true }
          }
          dropPriorRow(rowId, saved)
          persist()
          if (conflictSource) {
            log('preset-sync-conflict-resolved', { rowId, source: conflictSource })
          }
          log('preset-sync-restored', { rowId })
        } catch (error) {
          if (isSupersededError(error)) return { retry: false, superseded: true }
          if (!isCurrent()) {
            noteSuperseded('restore-edit-failed')
            return { retry: false, superseded: true }
          }
          if (isConflictPreserveError(error)) {
            // 两份基线都无法证明是最近托管基线：不写配置、不删除候选，保留到
            // 权威 .v2 供人工查看；旧版可读文件不包含这些未决候选。
            logConflictPreserved(rowId, saved)
            persist()
            continue
          }
          if (isStalePriorError(error)) {
            // 宿主锁内确认该行不是 EC 镜像；保留用户当前配置，只清掉陈旧 prior。
            dropPriorRow(rowId, saved)
            persist()
            log('preset-sync-primary-stale', {
              rowId,
              reason: error.staleReason || 'config-not-mirror',
            })
            continue
          }
          retry = true
          log('preset-sync-restore-failed', { rowId, error: errorText(error) })
        }
      }
    } catch (error) {
      retry = true
      log('preset-sync-unexpected', { error: errorText(error) })
    }
    if (stateWriteFailed) retry = true
    return { retry }
  })

  return { sync, restore, isCurrent }
}
