// 可选：把「标准 / 创造」两个官方 preset 镜像成官方配置 + compaction-basic.auto=false。
//
// 为什么不是直接读 current.config：profile 覆盖行是整份替换，写回 current+auto
// 会把该 preset 冻结在当前快照；镜像 inherited 才能跟上 DSH 更新。代价是覆盖
// 用户对这两个 preset 的手改——所以这个功能默认关闭，且文案必须写明。
//
// 这个模块只碰 preset-standard / preset-cordis 的 compaction-basic 子行；自定义
// preset 行不在 targets 里，不会被碰。写前保存的 prior 只用于停用/卸载还原，
// 不会改写用户其它配置行。
//
// home patch 是所有 profile 共享的；它一旦提到目标行，写 profile 覆盖就会和 home
// 层抢同一行，prior 也会跨 profile 串。这里只做 fail-closed：检测到就跳过，不写
// 全局、不还原、不删 prior；完整支持 home target 需要宿主公开 target 读口。
//
// prior 必须落盘：正常“用几天后重启 DSH，再停用/卸载”时，新进程的 sync 会因
// 当前配置已等于镜像而跳过；如果 prior 只在内存里，restore 就空转，覆盖行永久
// 留下。状态文件放在 DSH_HOME/logs/ebbing-context-state/，按 profile patch 路径
// 哈希分文件，避免多个 profile 互相覆盖。

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const TARGETS = [
  { rowId: 'preset-standard', presetId: 'standard' },
  { rowId: 'preset-cordis', presetId: 'cordis' },
]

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
    if (typeof rowId !== 'string' || !saved || typeof saved !== 'object') return false
    if (typeof saved.hadOverride !== 'boolean') return false
    if (!saved.config || typeof saved.config !== 'object') return false
  }
  return true
}

function loadPrior(file, log) {
  const prior = new Map()
  if (!file) return { prior, uncertain: false, unreadable: false }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      // 读失败不等于“没有 prior”：共享冲突/杀毒扫描/EACCES 时如果继续收养，
      // 会把仍然有效的状态文件覆盖成 hadOverride:true，之后停用/卸载不再还原。
      log('preset-sync-state-read-failed', { error: errorText(error) })
      return { prior, uncertain: true, unreadable: true }
    }
    return { prior, uncertain: false, unreadable: false }
  }
  try {
    const record = JSON.parse(text)
    if (!record || record.v !== STATE_VERSION || !validPrior(record)) {
      log('preset-sync-state-invalid', { file })
      return { prior, uncertain: true, unreadable: false }
    }
    for (const [rowId, saved] of Object.entries(record.prior)) {
      prior.set(rowId, { config: deepClone(saved.config), hadOverride: saved.hadOverride })
    }
  } catch (error) {
    log('preset-sync-state-invalid', { file, error: errorText(error) })
    return { prior, uncertain: true, unreadable: false }
  }
  return { prior, uncertain: false, unreadable: false }
}

function savePrior(file, prior, log) {
  if (!file) return
  try {
    if (prior.size === 0) {
      try { unlinkSync(file) } catch (error) { if (error && error.code !== 'ENOENT') throw error }
      return
    }
    mkdirSync(dirname(file), { recursive: true })
    const payload = { v: STATE_VERSION, prior: Object.fromEntries(prior) }
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    // 状态写不进去不能让压缩主链失败；没落盘时至少留一条可查的日志。
    log('preset-sync-state-write-failed', { error: errorText(error) })
  }
}

function readRows(editor, log) {
  try {
    const rows = editor.configuration()
    return Array.isArray(rows) ? rows : []
  } catch (error) {
    log('preset-sync-read-failed', { error: errorText(error) })
    return []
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
 * @returns 同步、还原、卸载三个操作
 */
export function createPresetSync({ editor, log = () => {}, stateFile = undefined, home = undefined }) {
  const file = stateFile === undefined ? defaultStateFile(editor) : stateFile
  const homeFile = typeof home === 'string' && home.length > 0 ? join(home, 'cordis.patch.yml') : undefined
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
  const blockedByHomePatch = () => {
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
    const blocked = TARGETS.some((target) => text.includes(target.rowId))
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
  // 状态文件坏掉/版本不认识时不能把“当前配置”当成用户原配置；收养按现状保真，
  // 宁可留一行覆盖，也不静默删用户配置。日志已经由 loadPrior 记过。
  const priorUncertain = loaded.uncertain
  const priorUnreadable = loaded.unreadable
  if (priorUncertain) log('preset-sync-prior-uncertain', { file, unreadable: priorUnreadable })
  let editorUnsupportedLogged = false
  let chain = Promise.resolve()

  const enqueue = (run) => {
    const next = chain.then(run)
    // run 自己记录错误；这条 catch 只保证队列继续前进。
    chain = next.catch(() => {})
    return next
  }

  const persist = () => savePrior(file, prior, log)

  const sync = () => enqueue(async () => {
    let retry = false
    try {
      if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
        if (!editorUnsupportedLogged) {
          editorUnsupportedLogged = true
          log('preset-sync-editor-unsupported', { hasEditor: Boolean(editor) })
        }
        return { retry: false }
      }
      if (blockedByHomePatch()) return { retry: false }
      const rows = readRows(editor, log)
      const pending = []
      for (const target of TARGETS) {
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
          if (!prior.has(target.rowId)) {
            prior.set(target.rowId, {
              config: deepClone(row.entry.options.config),
              hadOverride: !isDeepStrictEqual(row.entry.options.config, inherited),
            })
            persist()
            log('preset-sync-adopted', {
              rowId: target.rowId,
              presetId: target.presetId,
              hadOverride: prior.get(target.rowId).hadOverride,
              priorUncertain,
            })
          }
          continue
        }
        pending.push({ target, row })
      }

      for (const { target, row } of pending) {
        const wasKnown = prior.has(target.rowId)
        try {
          await editor.edit(row.entry, (current, inherited) => {
            if (!prior.has(target.rowId)) {
              // current/inherited 由宿主在锁内现算；prior 存的是真正改前的完整配置。
              prior.set(target.rowId, {
                config: deepClone(current && typeof current === 'object' ? current : {}),
                hadOverride: !isDeepStrictEqual(current, inherited),
              })
              persist()
            }
            if (!inherited || typeof inherited !== 'object' || !Array.isArray(inherited.plugins)) {
              throw new Error('preset-sync: inherited.plugins is not an array inside the config lock')
            }
            const desired = deepClone(inherited)
            if (patchTargetRows(desired.plugins).length === 0) {
              throw new Error(`preset-sync: ${TARGET_ROW_ID} disappeared inside the config lock`)
            }
            return desired
          })
          log('preset-sync-applied', { rowId: target.rowId, presetId: target.presetId })
        } catch (error) {
          retry = true
          // 一个目标失败不阻止另一个；如果 prior 是本次刚补的，失败后撤回它，
          // 避免把没发生过的写入记成“改前配置”。
          if (!wasKnown && prior.has(target.rowId)) {
            prior.delete(target.rowId)
            persist()
          }
          log('preset-sync-edit-failed', { rowId: target.rowId, error: errorText(error) })
        }
      }
    } catch (error) {
      retry = true
      log('preset-sync-unexpected', { error: errorText(error) })
    }
    return { retry }
  })

  const restore = () => enqueue(async () => {
    let retry = false
    try {
      if (!prior.size) return { retry: false }
      if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
        log('preset-sync-restore-unavailable', { rows: [...prior.keys()] })
        return { retry: false }
      }
      if (blockedByHomePatch()) return { retry: false }
      const rows = readRows(editor, log)
      for (const [rowId, saved] of [...prior.entries()]) {
        const row = entryOf(rows, rowId)
        if (!row) {
          // 不能因为一次读空/目标行暂时不在就删 prior：configuration() 可能瞬时
          // 抛错被 readRows 吞成 []，或者目标行只是晚到；删了跨重启还原就永久失效。
          log('preset-sync-restore-target-missing', { rowId })
          retry = true
          continue
        }
        try {
          if (priorUncertain) log('preset-sync-restore-uncertain', { rowId })
          // 原来没有覆盖：写回锁内最新 inherited，让官方配置重新生效（也会删空覆盖行）。
          // 原来已有覆盖：恢复用户/上一插件的原配置；不猜它是不是 auto:false。
          await editor.edit(row.entry, (_current, inherited) =>
            saved.hadOverride ? deepClone(saved.config) : deepClone(inherited))
          prior.delete(rowId)
          persist()
          log('preset-sync-restored', { rowId })
        } catch (error) {
          retry = true
          log('preset-sync-restore-failed', { rowId, error: errorText(error) })
        }
      }
    } catch (error) {
      retry = true
      log('preset-sync-unexpected', { error: errorText(error) })
    }
    return { retry }
  })

  return { sync, restore }
}
