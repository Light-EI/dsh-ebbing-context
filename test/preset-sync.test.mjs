// 可选 preset 同步的单测：镜像官方、按宿主代际选目标、写前记录、停用还原。
// 跑法：node plugin/test/preset-sync.test.mjs
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fsx from 'node:fs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports as syncExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createPresetScheduler } from '../lib/preset-scheduler.js'
import { createPresetSync, patchTargetRows, presetTargetsForHost } from '../lib/preset-sync.js'

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const clone = (value) => structuredClone(value)
const plugin = (id, extra = {}) => ({ id, name: `@test/${id}`, ...extra })
const official = (presetId, extra = {}) => ({
  id: presetId,
  order: presetId === 'standard' ? 1 : 4,
  plugins: [
    plugin('persona', { config: { prefix: `official-${presetId}` } }),
    plugin('compaction', {
      group: true,
      config: [
        plugin('compaction-basic', { config: { auto: true, thresholdRatio: 0.8 } }),
        plugin('tool-result-pruner', { config: { thresholdChars: 8192 } }),
      ],
    }),
    ...extra.plugins || [],
  ],
  ...extra,
})

function makeEditor(entries) {
  const edits = []
  const editor = {
    edits,
    configuration: () => entries,
    async edit(entry, change) {
      const parent = entries.find((item) => item.entry === entry)
      const next = change(clone(entry.options.config), clone(parent ? parent.inherited : {}))
      edits.push({ rowId: entry.options.id, next: clone(next) })
      entry.options.config = clone(next)
      entry.override = isDeepStrictEqual(next, entry.inherited) ? {} : clone(next)
      return undefined
    },
  }
  return editor
}

function entryFor(rowId, inherited, current, override) {
  return {
    entry: { options: { id: rowId, config: clone(current) } },
    inherited: clone(inherited),
    override: clone(override || {}),
  }
}

await check('只给 compaction-basic 打 auto=false，保留官方其它字段', async () => {
  const inherited = official('standard')
  const standard = entryFor('preset-standard', inherited, inherited, {})
  const editor = makeEditor([standard])
  const logs = []
  const sync = createPresetSync({ editor, stateFile: null, log: (event, detail) => logs.push({ event, detail }) })
  await sync.sync()
  assert.equal(editor.edits.length, 1)
  const desired = editor.edits[0].next
  const compaction = desired.plugins.find((row) => row.id === 'compaction')
  const basic = compaction.config.find((row) => row.id === 'compaction-basic')
  assert.equal(basic.config.auto, false)
  assert.equal(basic.config.thresholdRatio, 0.8)
  assert.equal(desired.plugins[0].config.prefix, 'official-standard')
  assert.equal(logs.filter((item) => item.event === 'preset-sync-applied').length, 1)
})

await check('没有 profileContext.home：保留旧行为但记 home-unknown，不静默', async () => {
  const inherited = official('standard')
  const standard = entryFor('preset-standard', inherited, inherited, {})
  const editor = makeEditor([standard])
  const logs = []
  const sync = createPresetSync({ editor, stateFile: null, log: (event) => logs.push(event) })
  await sync.sync()
  assert.equal(editor.edits.length, 1, '无法判断 home 时保持旧行为')
  assert.equal(logs.includes('preset-sync-home-unknown'), true, '必须留下可诊断日志')
})

await check('home patch 提到目标行：同步和还原都跳过，不写 profile、不删 prior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-home-'))
  const home = join(dir, 'home')
  const stateFile = join(dir, 'prior.json')
  try {
    const inherited = official('standard')
    const standard = entryFor('preset-standard', inherited, inherited, {})
    const editor = makeEditor([standard])
    const logs = []
    const sync = createPresetSync({ editor, home, stateFile, log: (event) => logs.push(event) })
    await sync.sync()
    assert.equal(editor.edits.length, 1, '没有 home patch 时先正常写一次，留下 prior')
    assert.equal(existsSync(stateFile), true)

    // home patch 出现并提到目标行：之后的 sync/restore 都必须 fail-closed。
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'cordis.patch.yml'), '- id: preset-standard\n  config: {}\n', 'utf8')
    const synced = await sync.sync()
    assert.equal(synced.retry, false)
    assert.equal(editor.edits.length, 1, 'home patch 存在时不能再写 profile')
    const restored = await sync.restore()
    assert.equal(restored.retry, false)
    assert.equal(editor.edits.length, 1, 'home patch 存在时不能还原/删 profile 行')
    assert.equal(existsSync(stateFile), true, '跳过还原时 prior 不能被删')
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 旧路径独有状态（主文件尚未写回）命中 home 护栏时，迁移写回也必须延后。
  const dir2 = mkdtempSync(join(tmpdir(), 'ec-preset-sync-r2-home-legacy-'))
  const legacyFile = join(dir2, 'prior.json')
  const primaryFile = `${legacyFile}.v2`
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({
      editor, stateFile: legacyFile, home: dir2, runtimeVersion: '0.4.1-alpha.1',
    })
    await writer.sync()
    rmSync(primaryFile)
    writeFileSync(join(dir2, 'cordis.patch.yml'), '# preset-standard\n', 'utf8')
    const beforeLegacy = readFileSync(legacyFile, 'utf8')
    const logs = []
    const controller = createPresetSync({
      editor, stateFile: legacyFile, home: dir2, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const editsBefore = editor.edits.length
    const result = await controller.restore()
    assert.equal(result.retry, false)
    assert.equal(editor.edits.length, editsBefore)
    assert.equal(existsSync(primaryFile), false, '护栏命中不能为迁移新建权威文件')
    assert.equal(readFileSync(legacyFile, 'utf8'), beforeLegacy)
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), true)
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

await check('home patch 只有无关行：仍正常同步，不误伤', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-home-'))
  const home = join(dir, 'home')
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'cordis.patch.yml'), '- id: llm-pi-ai\n  config: { providers: {} }\n', 'utf8')
    const inherited = official('standard')
    const standard = entryFor('preset-standard', inherited, inherited, {})
    const editor = makeEditor([standard])
    const logs = []
    const sync = createPresetSync({ editor, home, stateFile: null, log: (event) => logs.push(event) })
    await sync.sync()
    assert.equal(editor.edits.length, 1, '无关 home 行不能阻止同步')
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


await check('home patch 读不出来：fail-closed，不写并记 unreadable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-home-'))
  const home = join(dir, 'home')
  try {
    mkdirSync(home, { recursive: true })
    mkdirSync(join(home, 'cordis.patch.yml')) // 目录，readFileSync 会 EISDIR
    const inherited = official('standard')
    const standard = entryFor('preset-standard', inherited, inherited, {})
    const editor = makeEditor([standard])
    const logs = []
    const sync = createPresetSync({ editor, home, stateFile: null, log: (event) => logs.push(event) })
    const result = await sync.sync()
    assert.equal(result.retry, false)
    assert.equal(editor.edits.length, 0, '读不出 home patch 时不能猜，必须不写')
    assert.equal(logs.includes('preset-sync-home-patch-unreadable'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


await check('镜像会覆盖用户对标准预设的手改（官方配置胜出）', async () => {
  const inherited = official('standard')
  const current = clone(inherited)
  current.plugins[0].config.prefix = 'user-edited'
  current.plugins.push(plugin('user-added'))
  const standard = entryFor('preset-standard', inherited, current, current)
  const editor = makeEditor([standard])
  const sync = createPresetSync({ editor, stateFile: null })
  await sync.sync()
  const desired = editor.edits[0].next
  assert.equal(desired.plugins[0].config.prefix, 'official-standard')
  assert.equal(desired.plugins.some((row) => row.id === 'user-added'), false)
})

await check('0.4.0 线：只碰受管官方 preset，不碰自定义 preset 行', async () => {
  const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
  const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
  const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
  const custom = entryFor('preset-review', official('review'), official('review'), {})
  const editor = makeEditor([standard, cordis, ptc, custom])
  const sync = createPresetSync({ editor, stateFile: null, runtimeVersion: '0.4.0-rc.2' })
  await sync.sync()
  assert.deepEqual(editor.edits.map((item) => item.rowId).sort(), [
    'preset-cordis',
    'preset-ptc',
    'preset-standard',
  ])
  assert.equal(editor.edits.some((item) => item.rowId === 'preset-review'), false)
})

await check('0.4.1-alpha.1：内置创造已移除，镜像标准与 PTC 且不报目标缺失', async () => {
  const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
  const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
  const custom = entryFor('preset-review', official('review'), official('review'), {})
  const logs = []
  const editor = makeEditor([standard, ptc, custom])
  const sync = createPresetSync({
    editor,
    stateFile: null,
    runtimeVersion: '0.4.1-alpha.1',
    log: (event) => logs.push(event),
  })
  const result = await sync.sync()
  assert.equal(result.retry, false)
  assert.deepEqual(editor.edits.map((item) => item.rowId), ['preset-standard', 'preset-ptc'])
  assert.equal(logs.includes('preset-sync-target-missing'), false)
  assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
  assert.equal(editor.edits.some((item) => item.rowId === 'preset-review'), false)
})

await check('0.4.1-alpha.1：配置里残留的 preset-cordis 行也不再是受管目标', async () => {
  const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
  const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
  const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
  const editor = makeEditor([standard, cordis, ptc])
  const sync = createPresetSync({ editor, stateFile: null, runtimeVersion: '0.4.1-alpha.1' })
  await sync.sync()
  assert.deepEqual(editor.edits.map((item) => item.rowId), ['preset-standard', 'preset-ptc'])
  assert.equal(cordis.entry.options.config.plugins[1].config[0].config.auto, true)
  assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
})

await check('目标随宿主代际：0.4.1+ 标准+PTC，0.4.0 线三目标，更早/版本未知旧双目标', () => {
  const ids = (runtimeVersion) => presetTargetsForHost(runtimeVersion).map((target) => target.rowId)
  for (const runtimeVersion of ['0.4.1-alpha.1', '0.4.1-alpha.2', '0.4.1', '0.4.1+build', 'v0.4.1', '0.4.10', '0.5.0', '1.0.0']) {
    assert.deepEqual(ids(runtimeVersion), ['preset-standard', 'preset-ptc'], runtimeVersion)
  }
  for (const runtimeVersion of ['0.4.0-alpha.1', '0.4.0-rc.2', '0.4.0']) {
    assert.deepEqual(ids(runtimeVersion), ['preset-standard', 'preset-cordis', 'preset-ptc'])
  }
  for (const runtimeVersion of ['0.3.0-rc.5', '0.2.1-rc.3', undefined, 'not-a-version', '']) {
    assert.deepEqual(ids(runtimeVersion), ['preset-standard', 'preset-cordis'])
  }
})

await check('0.4.0 线镜像三个目标；更早宿主与版本缺失/非法时不碰 PTC', async () => {
  for (const runtimeVersion of ['0.4.0-alpha.1', '0.4.0-rc.2']) {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, cordis, ptc])
    const sync = createPresetSync({ editor, stateFile: null, runtimeVersion })
    const result = await sync.sync()
    assert.equal(result.retry, false, `runtimeVersion=${String(runtimeVersion)}`)
    assert.deepEqual(
      editor.edits.map((item) => item.rowId).sort(),
      ['preset-cordis', 'preset-ptc', 'preset-standard'],
      `runtimeVersion=${String(runtimeVersion)}`,
    )
  }
  for (const runtimeVersion of ['0.3.0-rc.4', '0.3.0-rc.5', undefined, 'not-a-version']) {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, cordis, ptc])
    const sync = createPresetSync({ editor, stateFile: null, runtimeVersion })
    const result = await sync.sync()
    assert.equal(result.retry, false, `runtimeVersion=${String(runtimeVersion)}`)
    assert.deepEqual(
      editor.edits.map((item) => item.rowId).sort(),
      ['preset-cordis', 'preset-standard'],
      `runtimeVersion=${String(runtimeVersion)}`,
    )
    assert.equal(
      ptc.entry.options.config.plugins[1].config[0].config.auto,
      true,
      `runtimeVersion=${String(runtimeVersion)} 不管理 PTC`,
    )
  }
})

await check('0.4.1-alpha.1：home patch 残留 preset-cordis 不阻断标准/PTC 同步，preset-standard 仍拦截', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-home-'))
  const home = join(dir, 'home')
  const homeFile = join(home, 'cordis.patch.yml')
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(homeFile, '- id: preset-cordis\n  config: {}\n', 'utf8')
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const logs = []
    const sync = createPresetSync({
      editor,
      home,
      stateFile: null,
      runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    await sync.sync()
    assert.equal(editor.edits.length, 2)
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), false)

    writeFileSync(homeFile, '- id: preset-standard\n  config: {}\n', 'utf8')
    const blocked = await sync.sync()
    assert.equal(blocked.retry, false)
    assert.equal(editor.edits.length, 2)
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('0.4.1-alpha.1：home patch 提到 preset-ptc 时标准与 PTC 都不写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-home-'))
  const home = join(dir, 'home')
  const homeFile = join(home, 'cordis.patch.yml')
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(homeFile, '- id: preset-ptc\n  config: {}\n', 'utf8')
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const logs = []
    const sync = createPresetSync({
      editor,
      home,
      stateFile: null,
      runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const result = await sync.sync()
    assert.equal(result.retry, false)
    assert.equal(editor.edits.length, 0)
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), true)
    assert.equal(logs.includes('preset-sync-target-missing'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('0.4.1-alpha.1：旧 prior 的 preset-cordis 跳过且保留，标准与 PTC 仍还原', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, cordis, ptc])
    const oldSync = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.0-rc.2' })
    await oldSync.sync()
    assert.equal(existsSync(stateFile), true)

    editor.configuration = () => [standard, ptc]
    const logs = []
    const newSync = createPresetSync({
      editor,
      stateFile,
      runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const result = await newSync.restore()
    assert.equal(result.retry, false)
    assert.deepEqual(standard.entry.options.config, official('standard'))
    assert.deepEqual(ptc.entry.options.config, official('ptc'))
    assert.equal(logs.includes('preset-sync-restore-target-retired'), true)
    assert.equal(logs.includes('preset-sync-restore-target-missing'), false)
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.ok(state.prior['preset-cordis'], '旧目标的 prior 保留，供降级或人工核对')
    assert.equal(state.prior['preset-standard'], undefined)
    assert.equal(state.prior['preset-ptc'], undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('版本缺失/回退时，仍存在的 prior 行照常还原（含 PTC）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-version-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    for (const runtimeVersion of [undefined, 'not-a-version', '0.3.0-rc.5']) {
      const writer = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
      await writer.sync()
      assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)
      assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
      assert.equal(existsSync(stateFile), true, `runtimeVersion=${String(runtimeVersion)} 写前应落盘 prior`)

      const logs = []
      const restorer = createPresetSync({
        editor,
        stateFile,
        runtimeVersion,
        log: (event) => logs.push(event),
      })
      const result = await restorer.restore()
      assert.equal(result.retry, false, `runtimeVersion=${String(runtimeVersion)}`)
      assert.deepEqual(standard.entry.options.config, official('standard'))
      assert.deepEqual(ptc.entry.options.config, official('ptc'))
      assert.equal(logs.includes('preset-sync-restore-target-retired'), false)
      assert.equal(logs.includes('preset-sync-restore-target-missing'), false)
      assert.equal(existsSync(stateFile), false, `runtimeVersion=${String(runtimeVersion)} 还原后应清空 prior`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('home patch 提到非当前目标但 prior 仍存在的 PTC 行时还原仍 fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-home-prior-'))
  const home = join(dir, 'home')
  const homeFile = join(home, 'cordis.patch.yml')
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    await writer.sync()
    assert.equal(editor.edits.length, 2)
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)

    mkdirSync(home, { recursive: true })
    writeFileSync(homeFile, '- id: preset-ptc\n  config: {}\n', 'utf8')
    const logs = []
    const restorer = createPresetSync({
      editor,
      home,
      stateFile,
      runtimeVersion: undefined,
      log: (event) => logs.push(event),
    })
    const result = await restorer.restore()
    assert.equal(result.retry, false)
    assert.equal(editor.edits.length, 2, 'home patch 命中仍存在的 prior 行时不能还原')
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), true)
    assert.equal(existsSync(stateFile), true, '被 home patch 挡住时 prior 必须保留')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('同步和还原都不碰自定义 preset 的配置', async () => {
  const customInherited = official('review')
  const customConfig = clone(customInherited)
  customConfig.plugins[0].config.prefix = 'custom-user-prefix'
  customConfig.plugins.push(plugin('custom-only'))
  const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
  const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
  const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
  const custom = entryFor('preset-review', customInherited, customConfig, customConfig)
  const editor = makeEditor([standard, cordis, ptc, custom])
  const sync = createPresetSync({ editor, stateFile: null, runtimeVersion: '0.4.0-rc.2' })
  await sync.sync()
  await sync.restore()
  // 三个目标各 sync + restore 一次；若 restore 退化成空转，这条会红。
  assert.equal(editor.edits.length, 6)
  assert.deepEqual(custom.entry.options.config, customConfig)
  assert.equal(editor.edits.some((item) => item.rowId === 'preset-review'), false)
})

await check('已是目标配置时幂等，不重复写', async () => {
  const inherited = official('standard')
  const desired = clone(inherited)
  patchTargetRows(desired.plugins)
  const standard = entryFor('preset-standard', inherited, desired, desired)
  const editor = makeEditor([standard])
  const sync = createPresetSync({ editor, stateFile: null })
  await sync.sync()
  await sync.sync()
  assert.equal(editor.edits.length, 0)
})

await check('找不到 compaction-basic 时不写入，并留日志', async () => {
  const inherited = official('standard')
  inherited.plugins = [plugin('persona')]
  const standard = entryFor('preset-standard', inherited, inherited, {})
  const editor = makeEditor([standard])
  const logs = []
  const sync = createPresetSync({ editor, stateFile: null, log: (event) => logs.push(event) })
  await sync.sync()
  assert.equal(editor.edits.length, 0)
  assert.equal(logs.includes('preset-sync-row-missing'), true)
})

await check('没有 prior 的覆盖：还原后回到 inherited，覆盖行被删', async () => {
  const inherited = official('standard')
  const standard = entryFor('preset-standard', inherited, inherited, {})
  const editor = makeEditor([standard])
  const sync = createPresetSync({ editor, stateFile: null })
  await sync.sync()
  await sync.restore()
  assert.equal(editor.edits.length, 2)
  assert.deepEqual(standard.entry.options.config, inherited)
  assert.deepEqual(standard.override, {})
})

await check('原有覆盖：还原成修改前的覆盖配置，不强行恢复官方', async () => {
  const inherited = official('cordis')
  const before = clone(inherited)
  before.plugins[0].config.prefix = 'user-custom'
  const cordis = entryFor('preset-cordis', inherited, before, before)
  const editor = makeEditor([cordis])
  const sync = createPresetSync({ editor, stateFile: null })
  await sync.sync()
  assert.notDeepEqual(editor.edits[0].next.plugins[0].config.prefix, 'user-custom')
  await sync.restore()
  assert.deepEqual(cordis.entry.options.config, before)
  assert.equal(cordis.entry.options.config.plugins[0].config.prefix, 'user-custom')
})

await check('一个目标写失败不影响另一个，也不把失败当成功记录', async () => {
  const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
  const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
  const logs = []
  const editor = makeEditor([standard, cordis])
  const realEdit = editor.edit
  editor.edit = async (entry, change) => {
    if (entry.options.id === 'preset-standard') throw new Error('denied')
    return realEdit(entry, change)
  }
  const sync = createPresetSync({ editor, stateFile: null, log: (event) => logs.push(event) })
  await sync.sync()
  assert.equal(logs.includes('preset-sync-edit-failed'), true)
  assert.equal(cordis.entry.options.config.plugins[1].config[0].config.auto, false)
  await sync.restore()
  assert.deepEqual(standard.entry.options.config, official('standard'))
  assert.deepEqual(cordis.entry.options.config, official('cordis'))
})

await check('重启后配置已等于镜像但没有 prior 文件：按现状收养，不删既有覆盖行', async () => {
  const inherited = official('standard')
  const desired = clone(inherited)
  patchTargetRows(desired.plugins)
  const standard = entryFor('preset-standard', inherited, desired, desired)
  const editor = makeEditor([standard])
  const sync = createPresetSync({ editor, stateFile: null })
  await sync.sync()
  assert.equal(editor.edits.length, 0)
  await sync.restore()
  // 没有 prior 时无法证明这行是插件写的还是用户本来就有的；保真写回现状，
  // 不能按“原本无覆盖”删掉用户/其它插件的覆盖行。
  assert.deepEqual(standard.entry.options.config, desired)
  assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)
})

await check('跨重启：prior 落盘，官方更新后仍还原开启前的配置而不是旧镜像', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const before = official('standard')
    const standard = entryFor('preset-standard', before, before, {})
    const editor = makeEditor([standard])
    const first = createPresetSync({ editor, stateFile })
    await first.sync()
    assert.equal(existsSync(stateFile), true)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)

    // 模拟重启后又发生一次 DSH 官方更新：当前是旧镜像，inherited 是新官方。
    const nextOfficial = official('standard')
    nextOfficial.plugins[0].config.prefix = 'official-next'
    standard.inherited = clone(nextOfficial)
    const second = createPresetSync({ editor, stateFile })
    await second.sync()
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)
    assert.equal(standard.entry.options.config.plugins[0].config.prefix, 'official-next')

    await second.restore()
    // 原来没有 profile 覆盖：还原到“当前官方”而不是旧镜像；关键是 auto 回到 true、
    // 不会把旧镜像（auto:false）当成用户原配置留下。
    assert.deepEqual(standard.entry.options.config, nextOfficial)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, true)
    assert.equal(existsSync(stateFile), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('目标行还没 active 时 sync 返回 retry，供调度器退避重试', async () => {
  const editor = makeEditor([])
  const sync = createPresetSync({ editor, stateFile: null })
  const result = await sync.sync()
  assert.equal(result.retry, true)
})

await check('调度器的 interval 在事务外创建，事务内 schedule 不继承事务上下文', async () => {
  const als = new AsyncLocalStorage()
  let seen = 'unset'
  const scheduler = createPresetScheduler({ intervalMs: 1 })
  als.run({ tx: true }, () => {
    scheduler.schedule(() => { seen = als.getStore(); return Promise.resolve() })
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  scheduler.close()
  // 回调上下文来自 interval 创建处（模块 import，无 store），不是 schedule 调用处。
  assert.equal(seen, undefined)
})

await check('close 先于 schedule 时宽限期仍接受还原任务', async () => {
  let ran = 0
  const scheduler = createPresetScheduler({ intervalMs: 1, closeGraceMs: 50 })
  scheduler.close()
  const accepted = scheduler.schedule(() => { ran += 1; return Promise.resolve() })
  await new Promise((resolve) => setTimeout(resolve, 25))
  // 模拟子 fiber cleanup 晚于父 cleanup 的 schedule；宽限期内不能被丢掉。
  assert.equal(accepted, true)
  assert.equal(ran, 1)
})

await check('还原时目标行暂时读不到：保留 prior，不能把状态文件删掉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard])
    const sync = createPresetSync({ editor, stateFile })
    await sync.sync()
    assert.equal(existsSync(stateFile), true)
    // configuration() 瞬时抛错/返回空，不能据此删 prior。
    editor.configuration = () => []
    const result = await sync.restore()
    assert.equal(result.retry, true)
    assert.equal(existsSync(stateFile), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('超过宽限期后再 apply：reopen 后 schedule 仍能执行', async () => {
  let ran = 0
  const scheduler = createPresetScheduler({ intervalMs: 1, closeGraceMs: 10 })
  scheduler.close()
  await new Promise((resolve) => setTimeout(resolve, 30))
  scheduler.reopen()
  scheduler.schedule(() => { ran += 1; return Promise.resolve() })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(ran, 1)
})

await check('宽限期内 schedule + reopen：到点不能停表', async () => {
  let ran = 0
  const scheduler = createPresetScheduler({ intervalMs: 1, closeGraceMs: 15 })
  scheduler.close()
  scheduler.schedule(() => { ran += 1; return Promise.resolve() })
  scheduler.reopen()
  await new Promise((resolve) => setTimeout(resolve, 30))
  scheduler.schedule(() => { ran += 1; return Promise.resolve() })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ran, 2)
})

await check('close 后任务跑完，宽限期结束会真正停表', async () => {
  let ran = 0
  const scheduler = createPresetScheduler({ intervalMs: 1, closeGraceMs: 10 })
  scheduler.close()
  scheduler.schedule(() => { ran += 1; return Promise.resolve() })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(ran, 1)
  assert.equal(scheduler.schedule(() => { ran += 1 }), false)
})

await check('状态文件读失败时不收养、不覆盖真实基线', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-'))
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard])
    const logs = []
    // 传目录而不是文件：readFileSync 报 EISDIR/EACCES，属于“读失败”而不是“没有 prior”。
    const sync = createPresetSync({ editor, stateFile: dir, log: (event) => logs.push(event) })
    const result = await sync.sync()
    assert.equal(result.retry, true)
    assert.equal(editor.edits.length, 0)
    assert.equal(logs.includes('preset-sync-state-read-failed'), true)
    assert.equal(logs.includes('preset-sync-legacy-read-failed'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('状态文件格式损坏时按现状收养并自愈，不把镜像误记为无覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-'))
  const stateFile = join(dir, 'broken.json')
  try {
    writeFileSync(stateFile, '{"v":999,"prior":', 'utf8')
    const inherited = official('standard')
    const desired = clone(inherited)
    patchTargetRows(desired.plugins)
    const standard = entryFor('preset-standard', inherited, desired, desired)
    const editor = makeEditor([standard])
    const logs = []
    const sync = createPresetSync({ editor, stateFile, log: (event) => logs.push(event) })
    await sync.sync()
    // 格式损坏不是“读失败”：按当前行收养，并把有效 prior 写回，后续还能还原。
    assert.equal(logs.includes('preset-sync-adopted'), true)
    const healed = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(healed.v, 1)
    assert.equal(healed.prior['preset-standard'].hadOverride, true)
    await sync.restore()
    assert.deepEqual(standard.entry.options.config, desired)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('还原时配置读取失败：非当前目标 prior 不被误判为退役，保留并重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-read-retired-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    await writer.sync()
    editor.configuration = () => { throw new Error('config editor busy') }
    const logs = []
    const restorer = createPresetSync({
      editor,
      stateFile,
      runtimeVersion: undefined,
      log: (event) => logs.push(event),
    })
    const result = await restorer.restore()
    assert.equal(result.retry, true)
    assert.equal(logs.includes('preset-sync-read-failed'), true)
    assert.equal(logs.includes('preset-sync-restore-target-retired'), false)
    assert.equal(existsSync(stateFile), true)
    assert.equal(existsSync(`${stateFile}.v2`), true)
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false, '读取失败不能改写配置')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('异常 prior 里的自定义 preset 行被忽略，绝不还原', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-custom-prior-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const customInherited = official('custom')
    const customCurrent = clone(customInherited)
    customCurrent.plugins[0].config.prefix = 'current-custom'
    const customSaved = clone(customInherited)
    customSaved.plugins[0].config.prefix = 'prior-must-not-apply'
    const customRow = entryFor('preset-custom', customInherited, customCurrent, {})
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard, customRow])
    writeFileSync(stateFile, JSON.stringify({
      v: 1,
      prior: {
        'preset-custom': { config: customSaved, hadOverride: 'yes' },
        'preset-standard': { config: official('standard'), hadOverride: true },
      },
    }), 'utf8')
    const logs = []
    const sync = createPresetSync({ editor, stateFile, log: (event) => logs.push(event) })
    const result = await sync.restore()
    assert.equal(result.retry, false)
    assert.deepEqual(standard.entry.options.config, official('standard'))
    assert.deepEqual(customRow.entry.options.config, customCurrent)
    assert.equal(logs.includes('preset-sync-prior-row-ignored'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('旧版卸载删除旧 prior 后，新版仍从 .v2 恢复包含 PTC 的原配置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-v2-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    await writer.sync()
    assert.equal(existsSync(stateFile), true)
    assert.equal(existsSync(`${stateFile}.v2`), true)
    // 旧版热升级后的卸载还原只会处理旧路径并把它删掉。
    rmSync(stateFile)
    assert.equal(existsSync(`${stateFile}.v2`), true)
    const restorer = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    const result = await restorer.restore()
    assert.equal(result.retry, false)
    assert.deepEqual(standard.entry.options.config, official('standard'))
    assert.deepEqual(ptc.entry.options.config, official('ptc'))
    assert.equal(existsSync(stateFile), false)
    assert.equal(existsSync(`${stateFile}.v2`), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('同一 profile 的新 controller 接管后，旧 controller 的还原任务失效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-owner-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const oldController = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    await oldController.sync()
    assert.equal(oldController.isCurrent(), true)
    const newController = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    assert.equal(oldController.isCurrent(), false)
    assert.equal(newController.isCurrent(), true)
    const result = await oldController.restore()
    assert.equal(result.superseded, true)
    assert.equal(result.retry, false)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
    assert.equal(existsSync(`${stateFile}.v2`), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('热升级在途 edit：旧 controller 失去所有权后不得记 prior 或写镜像', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-inflight-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    let release
    let first = true
    const baseEdit = editor.edit.bind(editor)
    editor.edit = async (entry, change) => {
      if (first) {
        first = false
        await new Promise((resolve) => { release = resolve })
      }
      return baseEdit(entry, change)
    }
    const oldController = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    const oldSync = oldController.sync()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(typeof release, 'function')
    const newController = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    assert.equal(oldController.isCurrent(), false)
    release()
    const oldResult = await oldSync
    assert.equal(oldResult.superseded, true)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, true, '旧 edit 不能在失效后写镜像')

    const newResult = await newController.sync()
    assert.equal(newResult.retry, false)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)
    const restoreResult = await newController.restore()
    assert.equal(restoreResult.retry, false)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, true, '新 controller 必须还原真实改前基线')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('双状态文件部分失败：旧路径删不掉时保留空权威文件，不复活已还原 prior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-partial-'))
  const stateFile = join(dir, 'prior.json')
  const originalUnlink = fsx.unlinkSync
  const originalRename = fsx.renameSync
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard])
    const sync = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    await sync.sync()
    fsx.unlinkSync = (path, ...args) => {
      if (path === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalUnlink(path, ...args)
    }
    fsx.renameSync = (from, to, ...args) => {
      if (to === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalRename(from, to, ...args)
    }
    syncExports()
    const result = await sync.restore()
    assert.equal(result.retry, true, '删除与原子写空都失败时必须报告重试，不能假称清理成功')
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, true)
    assert.equal(existsSync(`${stateFile}.v2`), true, '旧路径删除失败时必须保留空权威文件')
    const emptyState = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
    assert.deepEqual(emptyState.prior, {})

    const next = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    const again = await next.restore()
    assert.equal(again.retry, true, '旧路径仍不可写时必须继续报告重试')
    assert.equal(editor.edits.length, 2, '空权威文件必须遮蔽旧路径，不能再次还原')
    fsx.unlinkSync = originalUnlink
    fsx.renameSync = originalRename
    syncExports()
    const finished = await next.restore()
    assert.equal(finished.retry, false)
    assert.equal(existsSync(`${stateFile}.v2`), false)
  } finally {
    fsx.unlinkSync = originalUnlink
    fsx.renameSync = originalRename
    syncExports()
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('降级旧版还原并删旧文件、用户改配置后再升级：关闭开关不得用 .v2 覆盖新配置', async () => {
  for (const stripMirror of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-stale-v2-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
      const editor = makeEditor([standard, ptc])
      const writer = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
      await writer.sync()

      // 模拟 0.2.39 的还原：配置回到原值 A，旧路径 prior 被旧版删除，只剩 .v2。
      standard.entry.options.config = clone(official('standard'))
      ptc.entry.options.config = clone(official('ptc'))
      rmSync(stateFile)
      // 用户随后把 PTC 配置改为 B。
      const userPtc = clone(official('ptc'))
      userPtc.plugins[0].config.prefix = 'user-after-downgrade'
      ptc.entry.options.config = clone(userPtc)

      if (stripMirror) {
        // 旧候选写出的 .v2 没有 mirror 元数据；升级后仍必须保守处理。
        const primaryFile = `${stateFile}.v2`
        const record = JSON.parse(readFileSync(primaryFile, 'utf8'))
        for (const saved of Object.values(record.prior)) delete saved.mirror
        writeFileSync(primaryFile, `${JSON.stringify(record)}\n`, 'utf8')
      }

      const editsBefore = editor.edits.length
      const logs = []
      const restorer = createPresetSync({
        editor,
        stateFile,
        runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      const result = await restorer.restore()
      assert.equal(result.retry, false, `stripMirror=${stripMirror}`)
      assert.deepEqual(ptc.entry.options.config, userPtc, `陈旧 .v2 不能覆盖用户配置（stripMirror=${stripMirror}）`)
      assert.deepEqual(standard.entry.options.config, official('standard'))
      assert.equal(editor.edits.length, editsBefore, '陈旧 .v2 不能产生任何配置写入')
      assert.equal(existsSync(stateFile), false)
      assert.equal(existsSync(`${stateFile}.v2`), false)
      assert.equal(logs.includes('preset-sync-primary-stale'), true)

      // 再次开启时应以当前 B 为基线，而不是把旧 A 再次写成 prior。
      const again = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
      await again.sync()
      await again.restore()
      assert.deepEqual(ptc.entry.options.config, userPtc, '重新开启再停用不能恢复旧快照')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('旧 controller 回调已保存 prior、继任者接管后提交失败：不得删除继任者快照', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-edit-fail-owner-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const rows = [standard, ptc]
    const editor = makeEditor(rows)
    let rejectFirst
    let first = true
    const baseEdit = editor.edit.bind(editor)
    editor.edit = async (entry, change) => {
      if (!first) return baseEdit(entry, change)
      first = false
      const parent = rows.find((item) => item.entry === entry)
      // 执行旧 controller 的 edit 回调（它会记 prior 并落盘），但把提交成功与否
      // 推迟到继任者已经接管之后。
      change(clone(entry.options.config), clone(parent ? parent.inherited : {}))
      await new Promise((_resolve, reject) => { rejectFirst = reject })
    }

    const oldController = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    const oldSync = oldController.sync()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(typeof rejectFirst, 'function')
    assert.equal(existsSync(stateFile), true)
    assert.equal(existsSync(`${stateFile}.v2`), true)

    const newController = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    assert.equal(oldController.isCurrent(), false)
    rejectFirst(new Error('old edit failed after successor took over'))
    const oldResult = await oldSync
    assert.equal(oldResult.superseded, true)
    assert.equal(oldResult.retry, false)
    assert.equal(existsSync(stateFile), true, '旧 controller 的失败处理不能删除继任者快照')
    assert.equal(existsSync(`${stateFile}.v2`), true, '旧 controller 的失败处理不能删除权威快照')

    const applied = await newController.sync()
    assert.equal(applied.retry, false)
    const restarted = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    const restored = await restarted.restore()
    assert.equal(restored.retry, false)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, true)
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('旧版重开后旧文件只剩子集、.v2 多出待核验行：新旧开关组合都保留用户 B', async () => {
  for (const oldSynced of [false, true]) {
    for (const newSync of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-r1-subset-'))
      const stateFile = join(dir, 'prior.json')
      try {
        const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
        const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
        const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { owner: 'A' }), {})
        const editor = makeEditor([standard, cordis, ptc])
        const writer = createPresetSync({
          editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
        })
        await writer.sync()
        const primaryRecord = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
        const B = official('ptc', { owner: 'B' })
        // 0.2.39 还原，旧文件删除；用户随后把 PTC 改成 B。
        standard.entry.options.config = clone(official('standard'))
        cordis.entry.options.config = clone(official('cordis'))
        ptc.entry.options.config = clone(B)
        rmSync(stateFile)
        if (oldSynced) {
          // 旧版只托管 standard/cordis，重开 sync 后旧文件只有这两行，且不含
          // 新版才有的 mirror/verify 字段；.v2 仍多出旧的 PTC 行。
          for (const rowId of ['preset-standard', 'preset-cordis']) {
            const saved = primaryRecord.prior[rowId]
            const entry = rowId === 'preset-standard' ? standard : cordis
            entry.entry.options.config = clone(saved.mirror)
          }
          const legacy = {
            v: 1,
            prior: Object.fromEntries(['preset-standard', 'preset-cordis'].map((rowId) => {
              const saved = primaryRecord.prior[rowId]
              return [rowId, { config: clone(saved.config), hadOverride: saved.hadOverride }]
            })),
          }
          writeFileSync(stateFile, `${JSON.stringify(legacy)}\n`, 'utf8')
        }
        const logs = []
        const next = createPresetSync({
          editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
          log: (event) => logs.push(event),
        })
        if (newSync) await next.sync()
        const restored = await next.restore()
        assert.equal(restored.retry, false, `oldSynced=${oldSynced} newSync=${newSync}`)
        assert.deepEqual(ptc.entry.options.config, B, `PTC 用户 B 被覆盖（oldSynced=${oldSynced} newSync=${newSync}）`)
        assert.deepEqual(standard.entry.options.config, official('standard'))
        assert.deepEqual(cordis.entry.options.config, official('cordis'))
        assert.equal(existsSync(stateFile), false)
        assert.equal(existsSync(`${stateFile}.v2`), false)
        assert.equal(logs.includes('preset-sync-home-patch-unsupported'), false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
})

await check('锁内改值：待核验行 sync 以 B 重新基线，restore 中止提交并保留 B', async () => {
  for (const mode of ['restore', 'sync']) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-r1-lock-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { owner: 'A' }), {})
      const editor = makeEditor([standard, ptc])
      const writer = createPresetSync({ editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1' })
      await writer.sync()
      rmSync(stateFile) // 只剩 .v2：两行都待核验
      const B = official('ptc', { owner: 'B' })
      if (mode === 'sync') {
        // 改变官方 inherited，让 sync 进入编辑回调；否则当前已是镜像会直接跳过。
        ptc.inherited = official('ptc', { order: 9, owner: 'A' })
      }
      const baseEdit = editor.edit.bind(editor)
      editor.edit = async (entry, change) => {
        if (entry === ptc.entry) ptc.entry.options.config = clone(B)
        return baseEdit(entry, change)
      }
      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      if (mode === 'sync') {
        const synced = await controller.sync()
        assert.equal(synced.retry, false)
        assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
        const restored = await controller.restore()
        assert.equal(restored.retry, false)
      } else {
        const restored = await controller.restore()
        assert.equal(restored.retry, false)
        assert.equal(logs.includes('preset-sync-primary-stale'), true)
      }
      assert.deepEqual(ptc.entry.options.config, B, `mode=${mode}`)
      assert.deepEqual(standard.entry.options.config, official('standard'))
      assert.equal(existsSync(stateFile), false)
      assert.equal(existsSync(`${stateFile}.v2`), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('混合待核验行：另一行清理并写回旧文件后，PTC 失败重试与重启仍保留 B', async () => {
  for (const restart of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-r1-mixed-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { owner: 'A' }), {})
      const editor = makeEditor([standard, ptc])
      const writer = createPresetSync({ editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1' })
      await writer.sync()
      rmSync(stateFile)
      standard.entry.options.config = clone(official('standard'))
      const B = official('ptc', { owner: 'B' })
      const baseEdit = editor.edit.bind(editor)
      let failPtc = true
      editor.edit = async (entry, change) => {
        if (failPtc && entry === ptc.entry) {
          failPtc = false
          ptc.entry.options.config = clone(B)
          throw new Error('locked PTC edit')
        }
        return baseEdit(entry, change)
      }
      const logs = []
      const first = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      const failed = await first.restore()
      assert.equal(failed.retry, true)
      assert.equal(ptc.entry.options.config.owner, 'B')
      // 另一行清理时已经 persist；待核验 PTC 只留在权威 .v2，旧版可读的
      // 旧路径不能包含它（否则旧版会重放未经核验的 order 50 / owner A）。
      assert.equal(existsSync(stateFile), false)
      assert.equal(existsSync(`${stateFile}.v2`), true)
      const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
      assert.equal(saved.prior['preset-ptc'].verify, true, 'pending 标记不能因补写/重启丢失')
      editor.edit = baseEdit
      const second = restart
        ? createPresetSync({ editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1' })
        : first
      const again = await second.restore()
      assert.equal(again.retry, false)
      assert.deepEqual(ptc.entry.options.config, B, `restart=${restart}`)
      assert.equal(logs.includes('preset-sync-primary-stale'), true)
      assert.equal(existsSync(stateFile), false)
      assert.equal(existsSync(`${stateFile}.v2`), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('待核验行临时缺行：保留 prior 并重试，行回来后仍能还原；不再当成过期清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-r2-missing-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { owner: 'A' }), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({ editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1' })
    await writer.sync()
    const mirrorBefore = clone(ptc.entry.options.config)
    rmSync(stateFile)
    editor.configuration = () => [standard]
    const logs = []
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const missing = await controller.restore()
    assert.equal(missing.retry, true)
    assert.equal(logs.includes('preset-sync-primary-stale'), false)
    const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
    assert.equal(saved.prior['preset-ptc'].verify, true)
    assert.deepEqual(ptc.entry.options.config, mirrorBefore, '缺行期间不能改 PTC 配置')
    editor.configuration = () => [standard, ptc]
    const restored = await controller.restore()
    assert.equal(restored.retry, false)
    assert.deepEqual(ptc.entry.options.config, official('ptc', { owner: 'A' }))
    assert.equal(existsSync(stateFile), false)
    assert.equal(existsSync(`${stateFile}.v2`), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('home 护栏命中时先于待核验清理：不写配置、不改两份状态文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-r2-home-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { owner: 'A' }), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({ editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1' })
    await writer.sync()
    rmSync(stateFile)
    const B = official('ptc', { owner: 'B' })
    ptc.entry.options.config = clone(B)
    writeFileSync(join(dir, 'cordis.patch.yml'), '# preset-ptc\n', 'utf8')
    const primary = `${stateFile}.v2`
    const beforePrimary = readFileSync(primary, 'utf8')
    const beforeExists = [existsSync(stateFile), existsSync(primary)]
    const logs = []
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const editsBefore = editor.edits.length
    const result = await controller.restore()
    assert.equal(result.retry, false)
    assert.equal(editor.edits.length, editsBefore, '护栏命中不能调用 configEditor.edit')
    assert.equal(readFileSync(primary, 'utf8'), beforePrimary, '护栏命中时权威文件必须逐字节不变')
    assert.deepEqual([existsSync(stateFile), existsSync(primary)], beforeExists)
    assert.equal(logs.includes('preset-sync-home-patch-unsupported'), true)
    assert.equal(logs.includes('preset-sync-primary-stale'), false)
    assert.deepEqual(ptc.entry.options.config, B)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('两份基线冲突：不自动覆盖，权威文件保留两份候选（冲突行首尾、sync/restore）', async () => {
  for (const order of ['first', 'last']) {
    for (const runSync of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-conflict-'))
      const stateFile = join(dir, 'prior.json')
      try {
        const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
        const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
        const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
        const editor = makeEditor([standard, cordis, ptc])
        const writer = createPresetSync({
          editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
        })
        await writer.sync()
        const primaryRecord = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
        const userStd = clone(official('standard'))
        userStd.plugins[0].config.prefix = 'user-std'
        const userCordis = clone(official('cordis'))
        userCordis.plugins[0].config.prefix = 'user-cordis'
        const userPtc = clone(official('ptc'))
        userPtc.plugins[0].config.prefix = 'user-ptc'

        // 模拟 0.2.39 重开同步：standard/cordis 当前配置变回旧版镜像，旧路径
        // 记录的是用户此前的两份配置（不带 mirror）；.v2 仍是更早的基线。
        standard.entry.options.config = clone(primaryRecord.prior['preset-standard'].mirror)
        cordis.entry.options.config = clone(primaryRecord.prior['preset-cordis'].mirror)
        ptc.entry.options.config = clone(userPtc)
        const keys = order === 'first'
          ? ['preset-standard', 'preset-cordis', 'preset-ptc']
          : ['preset-ptc', 'preset-cordis', 'preset-standard']
        const reordered = { v: primaryRecord.v, prior: {} }
        for (const key of keys) reordered.prior[key] = primaryRecord.prior[key]
        writeFileSync(`${stateFile}.v2`, `${JSON.stringify(reordered)}\n`, 'utf8')
        writeFileSync(stateFile, `${JSON.stringify({
          v: 1,
          prior: {
            'preset-standard': { config: clone(userStd), hadOverride: true },
            'preset-cordis': { config: clone(userCordis), hadOverride: true },
          },
        })}\n`, 'utf8')

        const logs = []
        const controller = createPresetSync({
          editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
          log: (event) => logs.push(event),
        })
        if (runSync) {
          const synced = await controller.sync()
          assert.equal(synced.retry, false, `sync ${order}`)
        }
        const restored = await controller.restore()
        assert.equal(restored.retry, false, `restore ${order}/${runSync}`)
        assert.deepEqual(standard.entry.options.config, primaryRecord.prior['preset-standard'].mirror)
        assert.deepEqual(cordis.entry.options.config, primaryRecord.prior['preset-cordis'].mirror)
        assert.deepEqual(ptc.entry.options.config, userPtc)

        const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
        for (const [rowId, user] of [['preset-standard', userStd], ['preset-cordis', userCordis]]) {
          const entry = saved.prior[rowId]
          assert.equal(entry.conflict, true, `${order}/${runSync} ${rowId} conflict must persist`)
          assert.ok(Array.isArray(entry.candidates), `${rowId} candidates missing`)
          assert.ok(entry.candidates.some((candidate) => isDeepStrictEqual(candidate.config, user)),
            `${rowId} user candidate lost（${order}/${runSync}）`)
          assert.ok(entry.candidates.some((candidate) => (
            isDeepStrictEqual(candidate.config, primaryRecord.prior[rowId].config)
          )), `${rowId} primary candidate lost`)
        }
        assert.equal(existsSync(stateFile), false, '旧版可读旧路径不能包含未决冲突候选')
        assert.equal(logs.includes('preset-sync-conflict-preserved'), true)

        // 重建 controller 再还原：候选仍从权威文件读回，不覆盖 current。
        const restart = createPresetSync({
          editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
        })
        const second = await restart.restore()
        assert.equal(second.retry, false)
        assert.deepEqual(standard.entry.options.config, primaryRecord.prior['preset-standard'].mirror)
        assert.deepEqual(cordis.entry.options.config, primaryRecord.prior['preset-cordis'].mirror)
        const savedAgain = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
        assert.ok(savedAgain.prior['preset-standard'].candidates
          .some((candidate) => isDeepStrictEqual(candidate.config, userStd)))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
})

await check('待核验行已等于新目标：不写配置且不提前改 mirror，停用/重启保留 B；旧镜像匹配仍还原 A', async () => {
  for (const mode of ['restore', 'sync-restore', 'sync-restart', 'control-restore', 'control-sync-restore']) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-equal-target-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const ptc = entryFor('preset-ptc', official('ptc', { order: 4 }), official('ptc', { order: 50 }), {})
      const editor = makeEditor([standard, ptc])
      const writer = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      })
      await writer.sync()
      const primaryRecord = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
      // 旧版还原后只剩 .v2：PTC 原基线 order 50，旧镜像 order 4。
      standard.entry.options.config = clone(official('standard'))
      ptc.entry.options.config = clone(official('ptc', { order: 50 }))
      rmSync(stateFile)
      // 官方 inherited 升到 60；用户 B 恰好等于新目标（官方 60 + auto:false）。
      ptc.inherited = official('ptc', { order: 60 })
      const control = mode.startsWith('control')
      if (control) {
        ptc.entry.options.config = clone(primaryRecord.prior['preset-ptc'].mirror)
      } else {
        const desired = clone(ptc.inherited)
        patchTargetRows(desired.plugins)
        ptc.entry.options.config = desired
      }
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      })
      const ptcEdits = () => editor.edits.filter((edit) => edit.rowId === 'preset-ptc').length
      const beforeEdits = ptcEdits()
      if (mode.includes('sync')) {
        const synced = await controller.sync()
        assert.equal(synced.retry, false, mode)
        if (!control) {
          assert.equal(ptcEdits(), beforeEdits, `${mode}: 待核验行等于新目标时不能产生 PTC 写入`)
          const mid = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8')).prior['preset-ptc']
          assert.equal(mid.verify, undefined)
          assert.equal(mid.config.order, 60, `${mode}: 锁内确认以 B 重新基线`)
          assert.equal(mid.mirror.order, 60)
        }
      }
      const restorer = mode === 'sync-restart'
        ? createPresetSync({ editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1' })
        : controller
      const restored = await restorer.restore()
      assert.equal(restored.retry, false, mode)
      assert.equal(ptc.entry.options.config.order, control ? 50 : 60, `${mode}: 最终 PTC order`)
      assert.equal(existsSync(stateFile), false, mode)
      assert.equal(existsSync(`${stateFile}.v2`), false, mode)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('待核验旧值不写入旧版可读文件：缺行重试、退役与部分失败后再次降级都不重放', async () => {
  const oldRestoreFromLegacy = (legacyFile, rows) => {
    if (!existsSync(legacyFile)) return
    let record
    try {
      record = JSON.parse(readFileSync(legacyFile, 'utf8'))
    } catch {
      return
    }
    for (const [rowId, saved] of Object.entries(record.prior || {})) {
      const row = rows.find((item) => item.entry.options.id === rowId)
      if (!row) continue
      row.entry.options.config = saved.hadOverride ? clone(saved.config) : clone(row.inherited)
    }
    rmSync(legacyFile, { force: true })
  }

  // 1) 当前目标 PTC 缺行重试：清理其他行后，pending PTC 只能留在 .v2。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-pending-legacy-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
      const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { order: 50 }), {})
      const rows = [standard, cordis, ptc]
      const editor = makeEditor(rows)
      const writer = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
      })
      await writer.sync()
      standard.entry.options.config = clone(official('standard'))
      cordis.entry.options.config = clone(official('cordis'))
      ptc.entry.options.config = clone(official('ptc', { order: 50 }))
      rmSync(stateFile)
      ptc.entry.options.config = clone(official('ptc', { order: 60 }))
      editor.configuration = () => [standard, cordis]
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
      })
      const missing = await controller.restore()
      assert.equal(missing.retry, true)
      assert.equal(existsSync(stateFile), false, '旧路径不能残留 pending PTC')
      let primarySaved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
      assert.equal(primarySaved.prior['preset-ptc'].verify, true)
      assert.equal(primarySaved.prior['preset-ptc'].config.order, 50)
      editor.configuration = () => rows
      oldRestoreFromLegacy(stateFile, rows)
      assert.equal(ptc.entry.options.config.order, 60, '旧版重读旧路径不能回放未经核验的 order 50')
      const restored = await controller.restore()
      assert.equal(restored.retry, false)
      assert.equal(ptc.entry.options.config.order, 60)
      primarySaved = existsSync(`${stateFile}.v2`)
        ? JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
        : { prior: {} }
      assert.equal(primarySaved.prior['preset-ptc'], undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2) 退役行（0.4.1+ 已无 preset-cordis）保留在 .v2，旧路径只留安全行。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-retired-legacy-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const standardMirror = clone(official('standard'))
      patchTargetRows(standardMirror.plugins)
      const userCordis = clone(official('cordis'))
      userCordis.plugins[0].config.prefix = 'user-cordis-retired'
      const standard = entryFor('preset-standard', official('standard'), standardMirror, {})
      const editor = makeEditor([standard])
      editor.configuration = () => [standard]
      writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': {
            config: official('standard'),
            hadOverride: false,
            mirror: standardMirror,
          },
          'preset-cordis': {
            config: userCordis,
            hadOverride: true,
            verify: true,
          },
        },
      })}\n`, 'utf8')
      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      const restored = await controller.restore()
      assert.equal(restored.retry, false)
      assert.deepEqual(standard.entry.options.config, official('standard'))
      assert.equal(existsSync(stateFile), false, '旧路径不能包含退役的 pending cordis')
      const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
      assert.equal(saved.prior['preset-cordis'].verify, true)
      assert.deepEqual(saved.prior['preset-cordis'].config, userCordis)
      assert.equal(logs.includes('preset-sync-restore-target-retired'), true)
      oldRestoreFromLegacy(stateFile, [standard])
      assert.ok(saved.prior['preset-cordis'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 3) 旧路径删不掉（这里是目录）的部分失败：.v2 仍保留 pending，旧版读不到它。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-partial-pending-'))
    const stateFile = join(dir, 'prior.json')
    const originalUnlink = fsx.unlinkSync
    const originalRename = fsx.renameSync
    try {
      const standardMirror = clone(official('standard'))
      patchTargetRows(standardMirror.plugins)
      const standard = entryFor('preset-standard', official('standard'), standardMirror, {})
      const oldPtc = official('ptc', { order: 50 })
      const oldPtcMirror = official('ptc', { order: 4 })
      patchTargetRows(oldPtcMirror.plugins)
      const editor = makeEditor([standard])
      editor.configuration = () => [standard]
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: { 'preset-standard': { config: official('standard'), hadOverride: false } },
      })}\n`, 'utf8')
      writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': {
            config: official('standard'),
            hadOverride: false,
            mirror: standardMirror,
          },
          'preset-ptc': {
            config: oldPtc,
            hadOverride: true,
            verify: true,
            mirror: oldPtcMirror,
          },
        },
      })}\n`, 'utf8')
      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      fsx.unlinkSync = (path, ...args) => {
        if (path === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return originalUnlink(path, ...args)
      }
      fsx.renameSync = (from, to, ...args) => {
        if (to === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return originalRename(from, to, ...args)
      }
      syncExports()
      const restored = await controller.restore()
      assert.equal(restored.retry, true)
      const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
      assert.equal(saved.prior['preset-ptc'].verify, true)
      assert.equal(saved.prior['preset-ptc'].config.order, 50)
      assert.equal(existsSync(stateFile), true)
      const legacy = JSON.parse(readFileSync(stateFile, 'utf8'))
      assert.equal(legacy.prior['preset-ptc'], undefined, '旧版可读文件仍不能包含 pending PTC')
      assert.equal(logs.includes('preset-sync-restore-target-missing'), true)
    } finally {
      fsx.unlinkSync = originalUnlink
      fsx.renameSync = originalRename
      syncExports()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('候选列表封顶：重复冲突不增长，超过上限保留两文件并停止自动写入', async () => {
  // 同一组两份候选反复加载/重启：候选不重复叠加，文件字节稳定。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-bounded-same-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const A = clone(official('standard'))
      const D = clone(A)
      patchTargetRows(D.plugins)
      const B = clone(A)
      B.plugins[0].config.prefix = 'user-b'
      const standard = entryFor('preset-standard', A, D, {})
      const editor = makeEditor([standard])
      const primary = `${stateFile}.v2`
      writeFileSync(primary, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': { config: A, hadOverride: false, mirror: D },
        },
      })}\n`, 'utf8')
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: { 'preset-standard': { config: B, hadOverride: true } },
      })}\n`, 'utf8')
      const first = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      })
      const restored = await first.restore()
      assert.equal(restored.retry, false)
      assert.equal(editor.edits.length, 0)
      assert.deepEqual(standard.entry.options.config, D)
      const afterFirst = readFileSync(primary, 'utf8')
      let saved = JSON.parse(afterFirst)
      assert.equal(saved.prior['preset-standard'].candidates.length, 2)
      assert.equal(existsSync(stateFile), false)
      for (let i = 0; i < 5; i += 1) {
        const again = createPresetSync({
          editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        })
        const result = await again.restore()
        assert.equal(result.retry, false)
        assert.deepEqual(standard.entry.options.config, D)
        assert.equal(readFileSync(primary, 'utf8'), afterFirst, '重复加载/还原不能改变候选文件')
      }
      saved = JSON.parse(readFileSync(primary, 'utf8'))
      assert.equal(saved.prior['preset-standard'].candidates.length, 2)
      assert.ok(saved.prior['preset-standard'].candidates
        .some((candidate) => isDeepStrictEqual(candidate.config, B)))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 已有 4 份候选，旧路径又出现第 5 份：停止自动处理且不改写任一文件，避免丢候选或增长。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-bounded-overflow-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const A = clone(official('standard'))
      const D = clone(A)
      patchTargetRows(D.plugins)
      const standard = entryFor('preset-standard', A, D, {})
      const editor = makeEditor([standard])
      const candidates = [0, 1, 2, 3].map((i) => {
        const config = clone(A)
        config.plugins[0].config.prefix = `candidate-${i}`
        return {
          config,
          hadOverride: i !== 0,
          source: `primary-${i}`,
          ...(i === 0 ? { mirror: clone(D) } : {}),
        }
      })
      const fifth = clone(A)
      fifth.plugins[0].config.prefix = 'fifth-user'
      const primary = `${stateFile}.v2`
      writeFileSync(primary, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': {
            config: A,
            hadOverride: false,
            mirror: D,
            verify: true,
            conflict: true,
            candidates,
          },
        },
      })}\n`, 'utf8')
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: { 'preset-standard': { config: fifth, hadOverride: true } },
      })}\n`, 'utf8')
      const primaryBefore = readFileSync(primary, 'utf8')
      const legacyBefore = readFileSync(stateFile, 'utf8')
      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      for (const action of ['restore', 'sync']) {
        const result = await controller[action]()
        assert.equal(result.retry, false)
        assert.equal(editor.edits.length, 0)
        assert.equal(readFileSync(primary, 'utf8'), primaryBefore, `${action} 不能改写权威文件`)
        assert.equal(readFileSync(stateFile, 'utf8'), legacyBefore, `${action} 不能删除旧路径候选`)
        assert.deepEqual(standard.entry.options.config, D)
      }
      const saved = JSON.parse(readFileSync(primary, 'utf8'))
      assert.equal(saved.prior['preset-standard'].candidates.length, 4)
      assert.equal(logs.includes('preset-sync-candidates-overflow'), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 加载时旧路径仍与 prior 一致，构造后才被旧版改成第 5 份基线。保存前重读
  // 触发追加候选时也必须立即冻结，不能只在内存里失败一次、下一次又继续写入。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-save-overflow-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const A = clone(official('cordis'))
      A.plugins[0].config.prefix = 'A'
      const D = clone(official('cordis'))
      patchTargetRows(D.plugins)
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const cordis = entryFor('preset-cordis', A, D, {})
      const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
      const editor = makeEditor([standard, cordis, ptc])
      const candidates = [0, 1, 2, 3].map((i) => {
        const config = clone(A)
        config.plugins[0].config.prefix = `candidate-${i}`
        return { config, hadOverride: i !== 0, source: `primary-${i}` }
      })
      const primary = `${stateFile}.v2`
      writeFileSync(primary, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-cordis': {
            config: A,
            hadOverride: false,
            verify: true,
            conflict: true,
            candidates,
            legacyPreserve: true,
          },
        },
      })}\n`, 'utf8')
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: { 'preset-cordis': { config: A, hadOverride: false } },
      })}\n`, 'utf8')
      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
        log: (event) => logs.push(event),
      })
      const B = clone(A)
      B.plugins[0].config.prefix = 'B'
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: { 'preset-cordis': { config: B, hadOverride: true } },
      })}\n`, 'utf8')
      const primaryBefore = readFileSync(primary, 'utf8')
      const legacyBefore = readFileSync(stateFile, 'utf8')
      await controller.sync()
      assert.equal(editor.edits.length, 0, '保存期超限必须中止该行提交')
      for (const action of ['restore', 'sync']) {
        const result = await controller[action]()
        assert.equal(result.retry, false, `${action} 超限后应直接冻结`)
        assert.equal(editor.edits.length, 0)
        assert.equal(readFileSync(primary, 'utf8'), primaryBefore, `${action} 不得改写权威文件`)
        assert.equal(readFileSync(stateFile, 'utf8'), legacyBefore, `${action} 不得改写旧路径`)
      }
      assert.equal(logs.includes('preset-sync-candidates-overflow'), true)
      const saved = JSON.parse(readFileSync(primary, 'utf8'))
      assert.equal(saved.prior['preset-cordis'].candidates.length, 4)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('闪退/断电恢复：主文件损坏或丢失时回退固定 .bak，临时文件不按 pid 累积', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-crash-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    await writer.sync()
    const primary = `${stateFile}.v2`
    const backup = `${primary}.bak`

    // 模拟上次崩溃留下固定临时文件；下一次保存必须复用它并清掉，不新增 pid 临时文件。
    writeFileSync(`${primary}.ec-tmp`, 'stale-crash-temp', 'utf8')
    const userStandard = clone(official('standard'))
    userStandard.plugins[0].config.prefix = 'user-before-second-save'
    standard.entry.options.config = userStandard
    await writer.sync()
    assert.equal(existsSync(`${primary}.ec-tmp`), false)
    assert.equal(existsSync(backup), true)
    assert.deepEqual(readdirSync(dir).sort(), ['prior.json', 'prior.json.v2', 'prior.json.v2.bak'])

    // 模拟突然断电：主文件半截、旧路径丢失，只有固定备份仍完整。
    writeFileSync(primary, '{"v":1,"prior":{', 'utf8')
    rmSync(stateFile)
    const logs = []
    const restorer = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const restored = await restorer.restore()
    assert.equal(restored.retry, false)
    assert.equal(logs.includes('preset-sync-state-backup-used'), true)
    assert.deepEqual(standard.entry.options.config, official('standard'))
    assert.deepEqual(ptc.entry.options.config, official('ptc'))
    assert.equal(existsSync(stateFile), false)
    assert.equal(existsSync(primary), false)
    assert.equal(existsSync(backup), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('强制关闭/重启后再次开启：还原中断不丢基线，设置开/关都能继续', async () => {
  for (const reenabledOn of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-force-toggle-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
      const editor = makeEditor([standard, ptc])
      const writer = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      })
      await writer.sync()
      const mirrorPtc = clone(ptc.entry.options.config)

      // 强制关闭发生在第一行已还原、PTC 尚未还原之间。
      const baseEdit = editor.edit.bind(editor)
      let failPtc = true
      editor.edit = async (entry, change) => {
        if (entry === ptc.entry && failPtc) {
          failPtc = false
          throw new Error('forced shutdown during restore')
        }
        return baseEdit(entry, change)
      }
      const interrupted = await writer.restore()
      assert.equal(interrupted.retry, true)
      assert.deepEqual(standard.entry.options.config, official('standard'))
      assert.deepEqual(ptc.entry.options.config, mirrorPtc)
      assert.equal(existsSync(`${stateFile}.v2`), true, '中断后必须保留 PTC 的 prior')

      // 用户在插件页重新开启；设置可能仍开（先 sync 再 restore）或已关（直接 restore）。
      editor.edit = baseEdit
      const reopened = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      })
      if (reenabledOn) {
        const synced = await reopened.sync()
        assert.equal(synced.retry, false, '重新开启后 sync 不应丢基线')
      }
      const finished = await reopened.restore()
      assert.equal(finished.retry, false)
      assert.deepEqual(standard.entry.options.config, official('standard'))
      assert.deepEqual(ptc.entry.options.config, official('ptc'))
      assert.equal(existsSync(stateFile), false)
      assert.equal(existsSync(`${stateFile}.v2`), false)
      assert.equal(existsSync(`${stateFile}.v2.bak`), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('旧路径独有超限候选也必须冻结：不回退恢复、不改写两文件（M1）', async () => {
  for (const primaryBroken of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-legacy-overflow-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const A = clone(official('standard'))
      const candidates = [0, 1, 2, 3, 4].map((i) => {
        const config = clone(A)
        config.plugins[0].config.prefix = `candidate-${i}`
        const mirror = clone(A)
        patchTargetRows(mirror.plugins)
        mirror.plugins[0].config.prefix = `mirror-${i}`
        return {
          config,
          hadOverride: i !== 0,
          source: 'legacy',
          mirror,
        }
      })
      const standard = entryFor('preset-standard', A, candidates[0].mirror, {})
      const editor = makeEditor([standard])
      const primary = `${stateFile}.v2`
      if (primaryBroken) writeFileSync(primary, '{"v":1,"prior":{', 'utf8')
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': {
            config: A,
            hadOverride: false,
            verify: true,
            conflict: true,
            candidates,
          },
        },
      })}\n`, 'utf8')
      const legacyBefore = readFileSync(stateFile, 'utf8')
      const primaryBefore = primaryBroken ? readFileSync(primary, 'utf8') : null
      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      for (const action of ['restore', 'sync']) {
        const result = await controller[action]()
        assert.equal(result.retry, false)
        assert.equal(editor.edits.length, 0, `${action}: 超限旧路径不能触发配置写入`)
        assert.equal(readFileSync(stateFile, 'utf8'), legacyBefore, `${action}: 旧路径字节必须不变`)
        if (primaryBroken) assert.equal(readFileSync(primary, 'utf8'), primaryBefore)
      }
      assert.equal(logs.includes('preset-sync-candidates-overflow'), true)
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8'))
        .prior['preset-standard'].candidates.length, 5)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('备份回退并入旧路径独有安全行：不丢较新的 PTC prior（m1）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-backup-merge-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const Astd = clone(official('standard'))
    const Dstd = clone(Astd)
    patchTargetRows(Dstd.plugins)
    const Aptc = clone(official('ptc'))
    const Dptc = clone(Aptc)
    patchTargetRows(Dptc.plugins)
    const standard = entryFor('preset-standard', Astd, Dstd, {})
    const ptc = entryFor('preset-ptc', Aptc, Dptc, {})
    const editor = makeEditor([standard, ptc])
    const primary = `${stateFile}.v2`
    const backup = `${primary}.bak`
    writeFileSync(primary, '{"v":1,"prior":{', 'utf8')
    writeFileSync(backup, `${JSON.stringify({
      v: 1,
      prior: {
        'preset-standard': { config: Astd, hadOverride: false, mirror: Dstd },
      },
    })}\n`, 'utf8')
    writeFileSync(stateFile, `${JSON.stringify({
      v: 1,
      prior: {
        'preset-standard': { config: Astd, hadOverride: false },
        'preset-ptc': { config: Aptc, hadOverride: false },
      },
    })}\n`, 'utf8')
    const logs = []
    const restorer = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const result = await restorer.restore()
    assert.equal(result.retry, false)
    assert.equal(logs.includes('preset-sync-state-backup-used'), true)
    assert.deepEqual(standard.entry.options.config, Astd)
    assert.deepEqual(ptc.entry.options.config, Aptc, '旧路径独有的 PTC prior 不能被备份回退丢掉')
    assert.equal(existsSync(stateFile), false)
    assert.equal(existsSync(primary), false)
    assert.equal(existsSync(backup), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('旧路径安全子集写入失败：中和旧未核验值，中和也失败则保留主文件并重试（m3）', async () => {
  // 旧路径只读：写入安全子集失败后必须删除或中和，不能留下 pre-T843 的 pending 旧值。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-legacy-write-'))
    const stateFile = join(dir, 'prior.json')
    try {
      const Astd = clone(official('standard'))
      const Dstd = clone(Astd)
      patchTargetRows(Dstd.plugins)
      const Acor = clone(official('cordis'))
      const Dcor = clone(Acor)
      patchTargetRows(Dcor.plugins)
      const Aptc = clone(official('ptc'))
      const Dptc = clone(Aptc)
      patchTargetRows(Dptc.plugins)
      const userPtc = clone(Aptc)
      userPtc.plugins[0].config.prefix = 'unsafe-pending-ptc'
      const standard = entryFor('preset-standard', Astd, Dstd, {})
      const cordis = entryFor('preset-cordis', Acor, Dcor, {})
      const ptc = entryFor('preset-ptc', Aptc, Dptc, {})
      const editor = makeEditor([standard, cordis, ptc])
      const primary = `${stateFile}.v2`
      writeFileSync(primary, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': { config: Astd, hadOverride: false, mirror: Dstd },
          'preset-cordis': { config: Acor, hadOverride: false, mirror: Dcor },
          'preset-ptc': {
            config: Aptc,
            hadOverride: false,
            mirror: Dptc,
            verify: true,
            conflict: true,
            candidates: [
              { config: Aptc, hadOverride: false, source: 'primary', mirror: Dptc },
              { config: userPtc, hadOverride: true, source: 'legacy' },
            ],
          },
        },
      })}\n`, 'utf8')
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': { config: Astd, hadOverride: false },
          'preset-cordis': { config: Acor, hadOverride: false },
          'preset-ptc': { config: userPtc, hadOverride: true, verify: true },
        },
      })}\n`, 'utf8')
      chmodSync(stateFile, 0o444)
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
      })
      const result = await controller.restore()
      assert.equal(result.retry, false)
      assert.deepEqual(standard.entry.options.config, Astd)
      assert.deepEqual(cordis.entry.options.config, Acor)
      assert.deepEqual(ptc.entry.options.config, Dptc, '未决冲突行保持当前配置')
      if (existsSync(stateFile)) {
        const legacy = JSON.parse(readFileSync(stateFile, 'utf8'))
        assert.equal(legacy.prior['preset-ptc'], undefined, '旧路径不能保留未核验 PTC 旧值')
      }
      const saved = JSON.parse(readFileSync(primary, 'utf8'))
      assert.equal(saved.prior['preset-ptc'].conflict, true)
      assert.ok(saved.prior['preset-ptc'].candidates.length >= 2)
    } finally {
      try { if (existsSync(stateFile)) chmodSync(stateFile, 0o666) } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 旧路径本身是目录：写入/删除/空中和全部失败，保存必须报告失败并让 restore 返回 retry。
  {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-legacy-unwritable-'))
    const stateFile = join(dir, 'prior.json')
    const originalUnlink = fsx.unlinkSync
    const originalRename = fsx.renameSync
    try {
      const Astd = clone(official('standard'))
      const Dstd = clone(Astd)
      patchTargetRows(Dstd.plugins)
      const Aptc = clone(official('ptc'))
      const Dptc = clone(Aptc)
      patchTargetRows(Dptc.plugins)
      const userPtc = clone(Aptc)
      userPtc.plugins[0].config.prefix = 'unsafe-pending-ptc'
      const standard = entryFor('preset-standard', Astd, Dstd, {})
      const ptc = entryFor('preset-ptc', Aptc, Dptc, {})
      const editor = makeEditor([standard, ptc])
      const primary = `${stateFile}.v2`
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': { config: Astd, hadOverride: false },
          'preset-ptc': { config: userPtc, hadOverride: true },
        },
      })}\n`, 'utf8')
      writeFileSync(primary, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': { config: Astd, hadOverride: false, mirror: Dstd },
          'preset-ptc': {
            config: Aptc,
            hadOverride: false,
            mirror: Dptc,
            verify: true,
            conflict: true,
            candidates: [
              { config: Aptc, hadOverride: false, source: 'primary', mirror: Dptc },
              { config: userPtc, hadOverride: true, source: 'legacy' },
            ],
          },
        },
      })}\n`, 'utf8')
      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
        log: (event) => logs.push(event),
      })
      fsx.unlinkSync = (path, ...args) => {
        if (path === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return originalUnlink(path, ...args)
      }
      fsx.renameSync = (from, to, ...args) => {
        if (to === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return originalRename(from, to, ...args)
      }
      syncExports()
      const result = await controller.restore()
      assert.equal(result.retry, true)
      assert.equal(logs.includes('preset-sync-legacy-unsafe'), true)
      assert.deepEqual(standard.entry.options.config, Astd)
      assert.deepEqual(ptc.entry.options.config, Dptc)
      assert.equal(existsSync(primary), true)
      assert.equal(existsSync(stateFile), true)
    } finally {
      fsx.unlinkSync = originalUnlink
      fsx.renameSync = originalRename
      syncExports()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('restore 清空 prior 后空状态写失败仍重试清理：不早退吞掉 stateWriteFailed（Minor 1）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-empty-retry-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const userB = clone(official('standard'))
    userB.plugins[0].config.prefix = 'user-b'
    const mirrorD = clone(userB)
    patchTargetRows(mirrorD.plugins)
    const standard = entryFor('preset-standard', official('standard'), mirrorD, {})
    const editor = makeEditor([standard])
    const primary = `${stateFile}.v2`
    writeFileSync(primary, `${JSON.stringify({
      v: 1,
      prior: {
        'preset-standard': {
          config: userB,
          hadOverride: true,
          mirror: mirrorD,
        },
      },
    })}\n`, 'utf8')
    // 固定临时路径被目录占住，模拟空状态写入持续失败（跨平台，不依赖只读文件语义）。
    mkdirSync(`${primary}.ec-tmp`)
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    const first = await controller.restore()
    assert.equal(first.retry, true)
    assert.deepEqual(standard.entry.options.config, userB)
    assert.equal(existsSync(primary), true)

    const second = await controller.restore()
    assert.equal(second.retry, true, 'prior 已空但空状态写失败，下一次 restore 仍须重试')
    assert.equal(existsSync(primary), true)

    rmSync(`${primary}.ec-tmp`, { recursive: true, force: true })
    const third = await controller.restore()
    assert.equal(third.retry, false)
    assert.equal(existsSync(primary), false)
    assert.equal(existsSync(stateFile), false)
    assert.equal(existsSync(`${primary}.bak`), false)
    assert.deepEqual(standard.entry.options.config, userB)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('m1 健康主文件不再误报 primary-unusable；缺失/损坏分支保持诊断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-log-'))
  const stateFile = join(dir, 'prior.json')
  const primary = `${stateFile}.v2`
  const backup = `${primary}.bak`
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard])
    const writer = createPresetSync({ editor, stateFile, runtimeVersion: '0.4.1-alpha.1' })
    await writer.sync()

    const healthyLogs = []
    createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => healthyLogs.push(event),
    })
    assert.equal(healthyLogs.includes('preset-sync-state-primary-unusable'), false)

    writeFileSync(backup, readFileSync(primary, 'utf8'))
    writeFileSync(primary, '{"v":1,"prior":{', 'utf8')
    const brokenLogs = []
    createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => brokenLogs.push(event),
    })
    assert.equal(brokenLogs.includes('preset-sync-state-primary-unusable'), true)
    assert.equal(brokenLogs.includes('preset-sync-state-backup-used'), true)

    rmSync(backup, { force: true })
    const noBackupLogs = []
    createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => noBackupLogs.push(event),
    })
    assert.equal(noBackupLogs.includes('preset-sync-state-primary-unusable'), true)

    rmSync(primary, { force: true })
    const missingLogs = []
    createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => missingLogs.push(event),
    })
    assert.equal(missingLogs.includes('preset-sync-state-primary-unusable'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('M1 健康 .v2 下旧路径独有行保全为冲突候选，不自动覆盖或删除', async () => {
  for (const primaryHasStandard of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-legacy-only-'))
    const stateFile = join(dir, 'prior.json')
    const primary = `${stateFile}.v2`
    try {
      const Astd = clone(official('standard'))
      const Dstd = clone(Astd)
      patchTargetRows(Dstd.plugins)
      const Aptc = clone(official('ptc'))
      const Dptc = clone(Aptc)
      patchTargetRows(Dptc.plugins)
      const Acor = clone(official('cordis'))
      const Dcor = clone(Acor)
      patchTargetRows(Dcor.plugins)
      const userCordis = clone(Acor)
      userCordis.plugins[0].config.prefix = 'user-cordis'

      const standard = entryFor('preset-standard', Astd, primaryHasStandard ? Dstd : Astd, {})
      const cordis = entryFor('preset-cordis', Acor, Dcor, {})
      const ptc = entryFor('preset-ptc', Aptc, Dptc, {})
      const editor = makeEditor([standard, cordis, ptc])
      const primaryRows = {
        'preset-ptc': { config: Aptc, hadOverride: false, mirror: Dptc },
      }
      const legacyRows = {
        'preset-cordis': { config: userCordis, hadOverride: true },
        'preset-standard': { config: Astd, hadOverride: false },
      }
      if (primaryHasStandard) {
        primaryRows['preset-standard'] = { config: Astd, hadOverride: false, mirror: Dstd }
      }
      writeFileSync(primary, `${JSON.stringify({ v: 1, prior: primaryRows })}\n`, 'utf8')
      writeFileSync(stateFile, `${JSON.stringify({ v: 1, prior: legacyRows })}\n`, 'utf8')

      const logs = []
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
        log: (event) => logs.push(event),
      })
      const synced = await controller.sync()
      assert.equal(synced.retry, false)
      const restored = await controller.restore()
      assert.equal(restored.retry, false)

      const saved = JSON.parse(readFileSync(primary, 'utf8'))
      const legacy = JSON.parse(readFileSync(stateFile, 'utf8'))
      assert.equal(saved.prior['preset-cordis'].candidates[0].config.plugins[0].config.prefix, 'user-cordis')
      assert.equal(legacy.prior['preset-cordis'].config.plugins[0].config.prefix, 'user-cordis')
      assert.equal(logs.includes('preset-sync-legacy-row-preserved'), true)
      assert.equal(logs.includes('preset-sync-conflict-preserved'), true)
      if (primaryHasStandard) {
        assert.equal(saved.prior['preset-standard'], undefined, '标准行按正常路径还原')
      } else {
        assert.equal(saved.prior['preset-standard'].candidates[0].config.plugins[0].config.prefix, 'official-standard')
        assert.equal(legacy.prior['preset-standard'].config.plugins[0].config.prefix, 'official-standard')
      }
      assert.equal(cordis.entry.options.config.plugins[0].config.prefix, 'official-cordis')
      assert.equal(cordis.entry.options.config.plugins[1].config[0].config.auto, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('M2 删除旧路径失败但可原子写空：旧版读取不到已还原 prior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-unlink-busy-'))
  const stateFile = join(dir, 'prior.json')
  const originalUnlink = fsx.unlinkSync
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard])
    const logs = []
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    await controller.sync()
    fsx.unlinkSync = (path, ...args) => {
      if (path === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalUnlink(path, ...args)
    }
    syncExports()
    const result = await controller.restore()
    assert.equal(result.retry, false)
    assert.deepEqual(standard.entry.options.config, official('standard'))
    const legacy = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.deepEqual(legacy.prior, {}, '删除失败后必须用空 prior 中和旧文件')
    assert.equal(existsSync(`${stateFile}.v2`), false)
  } finally {
    fsx.unlinkSync = originalUnlink
    syncExports()
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('M2 删除与替换均失败后保留空 .v2 和清理标记，重启恢复后清除旧副本', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-cleanup-'))
  const stateFile = join(dir, 'prior.json')
  const primary = `${stateFile}.v2`
  const originalUnlink = fsx.unlinkSync
  const originalRename = fsx.renameSync
  const fail = () => {
    fsx.unlinkSync = (path, ...args) => {
      if (path === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalUnlink(path, ...args)
    }
    fsx.renameSync = (from, to, ...args) => {
      if (to === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalRename(from, to, ...args)
    }
    syncExports()
  }
  const heal = () => {
    fsx.unlinkSync = originalUnlink
    fsx.renameSync = originalRename
    syncExports()
  }
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard])
    const logs = []
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    await controller.sync()
    fail()
    const first = await controller.restore()
    assert.equal(first.retry, true)
    assert.equal(logs.includes('preset-sync-legacy-unsafe'), true)
    const empty = JSON.parse(readFileSync(primary, 'utf8'))
    assert.deepEqual(empty.prior, {})
    assert.ok(empty.legacyCleanup['preset-standard'], '必须记录旧副本的精确指纹')
    assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'])

    const second = await controller.restore()
    assert.equal(second.retry, true)
    heal()
    const restarted = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    const finished = await restarted.restore()
    assert.equal(finished.retry, false)
    assert.equal(existsSync(stateFile), false)
    assert.equal(existsSync(primary), false)
    assert.equal(existsSync(`${primary}.bak`), false)
  } finally {
    heal()
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('M2 重启后旧路径被旧版改写：指纹不匹配时保全新值，不按旧标记删除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-cleanup-rewrite-'))
  const stateFile = join(dir, 'prior.json')
  const primary = `${stateFile}.v2`
  const originalUnlink = fsx.unlinkSync
  const originalRename = fsx.renameSync
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const editor = makeEditor([standard])
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    await controller.sync()
    fsx.unlinkSync = (path, ...args) => {
      if (path === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalUnlink(path, ...args)
    }
    fsx.renameSync = (from, to, ...args) => {
      if (to === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalRename(from, to, ...args)
    }
    syncExports()
    const failed = await controller.restore()
    assert.equal(failed.retry, true)
    fsx.unlinkSync = originalUnlink
    fsx.renameSync = originalRename
    syncExports()

    const changed = clone(official('standard'))
    changed.plugins[0].config.prefix = 'old-version-new'
    writeFileSync(stateFile, `${JSON.stringify({
      v: 1,
      prior: { 'preset-standard': { config: changed, hadOverride: true } },
    })}\n`, 'utf8')

    const logs = []
    const restarted = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    const result = await restarted.restore()
    assert.equal(result.retry, false)
    const legacy = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(legacy.prior['preset-standard'].config.plugins[0].config.prefix, 'old-version-new')
    const saved = JSON.parse(readFileSync(primary, 'utf8'))
    assert.equal(saved.prior['preset-standard'].candidates[0].config.plugins[0].config.prefix, 'old-version-new')
    assert.equal(logs.includes('preset-sync-legacy-row-preserved'), true)
    assert.equal(logs.includes('preset-sync-conflict-preserved'), true)
    assert.equal(standard.entry.options.config.plugins[0].config.prefix, 'official-standard')
  } finally {
    fsx.unlinkSync = originalUnlink
    fsx.renameSync = originalRename
    syncExports()
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('设计风险：首次托管时 prior 写失败中止提交，配置保持原样并可重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-prior-fail-'))
  const stateFile = join(dir, 'prior.json')
  const temp = `${stateFile}.v2.ec-tmp`
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, ptc])
    const logs = []
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
      log: (event) => logs.push(event),
    })
    mkdirSync(temp)
    const failed = await controller.sync()
    assert.equal(failed.retry, true)
    assert.deepEqual(standard.entry.options.config, official('standard'), '没有恢复证据时不能写镜像')
    assert.equal(existsSync(`${stateFile}.v2`), false)
    assert.equal(logs.includes('preset-sync-prior-save-failed'), true)

    rmSync(temp, { recursive: true, force: true })
    const retried = await controller.sync()
    assert.equal(retried.retry, false)
    assert.equal(standard.entry.options.config.plugins[1].config[0].config.auto, false)
    assert.equal(existsSync(`${stateFile}.v2`), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('旧路径已删的 legacyPreserve 候选不重新写回旧路径（不复活已消费旧值）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-no-resurrect-'))
  const stateFile = join(dir, 'prior.json')
  const primary = `${stateFile}.v2`
  try {
    const Astd = clone(official('standard'))
    const Dstd = clone(Astd)
    patchTargetRows(Dstd.plugins)
    const Acor = clone(official('cordis'))
    const Dcor = clone(Acor)
    patchTargetRows(Dcor.plugins)
    const userCordis = clone(Acor)
    userCordis.plugins[0].config.prefix = 'user-cordis'
    const standard = entryFor('preset-standard', Astd, Dstd, {})
    const cordis = entryFor('preset-cordis', Acor, Dcor, {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
    const editor = makeEditor([standard, cordis, ptc])
    writeFileSync(primary, `${JSON.stringify({
      v: 1,
      prior: {
        'preset-cordis': {
          config: userCordis,
          hadOverride: true,
          verify: true,
          conflict: true,
          candidates: [{ config: userCordis, hadOverride: true, source: 'legacy' }],
          legacyPreserve: true,
        },
      },
    })}\n`, 'utf8')
    const logs = []
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
      log: (event) => logs.push(event),
    })
    assert.equal((await controller.sync()).retry, false)
    assert.equal((await controller.restore()).retry, false)
    assert.equal(existsSync(stateFile), false, '旧版已删除的旧路径不能被新版重新创建')
    const saved = JSON.parse(readFileSync(primary, 'utf8'))
    assert.equal(saved.prior['preset-cordis'].candidates[0].config.plugins[0].config.prefix, 'user-cordis')
    assert.equal(cordis.entry.options.config.plugins[0].config.prefix, 'official-cordis')
    assert.equal(logs.includes('preset-sync-conflict-preserved'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('M1 旧版把同一行从 A 改成 B 后，新版保留 B 而不是历史候选 A', async () => {
  for (const mode of ['fresh', 'same-controller', 'override-only']) {
    const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-cycle-'))
    const stateFile = join(dir, 'prior.json')
    const primary = `${stateFile}.v2`
    try {
      const A = clone(official('cordis'))
      A.plugins[0].config.prefix = 'A'
      const B = clone(A)
      if (mode !== 'override-only') B.plugins[0].config.prefix = 'B'
      const BOverride = mode === 'override-only' ? true : true
      const Dcor = clone(official('cordis'))
      patchTargetRows(Dcor.plugins)
      const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
      const cordis = entryFor('preset-cordis', official('cordis'), Dcor, {})
      const ptc = entryFor('preset-ptc', official('ptc'), official('ptc'), {})
      const editor = makeEditor([standard, cordis, ptc])
      writeFileSync(primary, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-cordis': {
            config: A,
            hadOverride: false,
            verify: true,
            conflict: true,
            candidates: [{ config: A, hadOverride: false, source: 'legacy' }],
            legacyPreserve: true,
          },
        },
      })}\n`, 'utf8')
      writeFileSync(stateFile, `${JSON.stringify({
        v: 1,
        prior: { 'preset-cordis': { config: mode === 'same-controller' ? A : B, hadOverride: BOverride } },
      })}\n`, 'utf8')
      const controller = createPresetSync({
        editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
      })
      if (mode === 'same-controller') {
        writeFileSync(stateFile, `${JSON.stringify({
          v: 1,
          prior: { 'preset-cordis': { config: B, hadOverride: true } },
        })}\n`, 'utf8')
      }
      const result = await controller.restore()
      assert.equal(result.retry, false)
      const legacy = JSON.parse(readFileSync(stateFile, 'utf8'))
      assert.deepEqual(legacy.prior['preset-cordis'].config, B, `${mode}: 旧路径必须保留此刻读到的 B`)
      assert.equal(legacy.prior['preset-cordis'].hadOverride, true)
      const saved = JSON.parse(readFileSync(primary, 'utf8'))
      assert.ok(saved.prior['preset-cordis'].candidates.length >= 2)
      assert.equal(cordis.entry.options.config.plugins[0].config.prefix, 'official-cordis')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await check('M2 首次托管 edit 回调后宿主提交失败：回滚不把自己的预写行当成外部冲突', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-commit-first-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { order: 50 }), {})
    const editor = makeEditor([standard, ptc])
    const baseEdit = editor.edit.bind(editor)
    let fail = true
    editor.edit = async (entry, change) => {
      if (entry === ptc.entry && fail) {
        change(clone(entry.options.config), clone(ptc.inherited))
        throw new Error('commit failed')
      }
      return baseEdit(entry, change)
    }
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    const first = await controller.sync()
    assert.equal(first.retry, true)
    assert.equal(ptc.entry.options.config.order, 50)
    const savedAfterFailure = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
    assert.equal(savedAfterFailure.prior['preset-ptc'], undefined)
    if (existsSync(stateFile)) {
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-ptc'], undefined)
    }

    fail = false
    assert.equal((await controller.sync()).retry, false)
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
    assert.equal(ptc.entry.options.config.order, 4)
    const restarted = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    assert.equal((await restarted.sync()).retry, false)
    await restarted.restore()
    ptc.entry.options.config.order = 60
    const legacy = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { prior: {} }
    if (legacy.prior['preset-ptc']) {
      ptc.entry.options.config = legacy.prior['preset-ptc'].hadOverride
        ? clone(legacy.prior['preset-ptc'].config)
        : clone(ptc.inherited)
    }
    assert.equal(ptc.entry.options.config.order, 60)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('M2 重新基线 edit 回调后宿主提交失败：恢复旧 prior，重试可收敛', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-commit-rebase-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const A = clone(official('ptc'))
    const D = clone(A)
    patchTargetRows(D.plugins)
    const user = clone(official('ptc', { order: 60 }))
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), user, {})
    const editor = makeEditor([standard, ptc])
    writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
      v: 1,
      prior: { 'preset-ptc': { config: A, hadOverride: true, verify: true, mirror: D } },
    })}\n`, 'utf8')
    const baseEdit = editor.edit.bind(editor)
    let fail = true
    editor.edit = async (entry, change) => {
      if (entry === ptc.entry && fail) {
        change(clone(entry.options.config), clone(ptc.inherited))
        throw new Error('commit failed')
      }
      return baseEdit(entry, change)
    }
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    assert.equal((await controller.sync()).retry, true)
    const savedAfterFailure = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
    assert.equal(savedAfterFailure.prior['preset-ptc'].verify, true)
    assert.deepEqual(savedAfterFailure.prior['preset-ptc'].config, A)
    if (existsSync(stateFile)) {
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-ptc'], undefined)
    }
    fail = false
    assert.equal((await controller.sync()).retry, false)
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
    await controller.restore()
    assert.deepEqual(ptc.entry.options.config, user)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('M2 冲突选定 edit 回调后宿主提交失败：保留冲突候选，重试后恢复所选基线', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-commit-conflict-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const A = clone(official('ptc', { order: 50 }))
    const mirrorA = clone(A)
    patchTargetRows(mirrorA.plugins)
    mirrorA.plugins[0].config.prefix = 'mirror-A'
    const B = clone(official('ptc'))
    B.plugins[0].config.prefix = 'B'
    const mirrorB = clone(B)
    patchTargetRows(mirrorB.plugins)
    mirrorB.plugins[0].config.prefix = 'mirror-B'
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), mirrorA, {})
    const editor = makeEditor([standard, ptc])
    writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
      v: 1,
      prior: {
        'preset-ptc': {
          config: A,
          hadOverride: true,
          verify: true,
          conflict: true,
          candidates: [
            { config: A, hadOverride: true, source: 'primary', mirror: mirrorA },
            { config: B, hadOverride: true, source: 'legacy', mirror: mirrorB },
          ],
        },
      },
    })}\n`, 'utf8')
    const baseEdit = editor.edit.bind(editor)
    let fail = true
    editor.edit = async (entry, change) => {
      if (entry === ptc.entry && fail) {
        change(clone(entry.options.config), clone(ptc.inherited))
        throw new Error('commit failed')
      }
      return baseEdit(entry, change)
    }
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    assert.equal((await controller.sync()).retry, true)
    const savedAfterFailure = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8'))
    assert.equal(savedAfterFailure.prior['preset-ptc'].conflict, true)
    assert.equal(savedAfterFailure.prior['preset-ptc'].candidates.length, 2)
    if (existsSync(stateFile)) {
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-ptc'], undefined)
    }
    fail = false
    assert.equal((await controller.sync()).retry, false)
    assert.equal(ptc.entry.options.config.plugins[1].config[0].config.auto, false)
    await controller.restore()
    assert.deepEqual(ptc.entry.options.config, A)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('B5 首次托管：外部旧版在预写后写入新值，提交失败回滚仍保住新值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-b5-first-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const inherited = official('standard')
    const user = official('standard', { order: 60 })
    const external = official('standard', { order: 70 })
    const standard = entryFor('preset-standard', inherited, user, {})
    const editor = makeEditor([standard])
    const baseEdit = editor.edit.bind(editor)
    let fail = true
    editor.edit = async (entry, change) => {
      if (entry === standard.entry && fail) {
        change(clone(entry.options.config), clone(standard.inherited))
        // 独立旧版控制器在宿主提交抛错前写入同一行，只改旧路径。
        writeFileSync(stateFile, `${JSON.stringify({
          v: 1,
          prior: { 'preset-standard': { config: external, hadOverride: true } },
        })}\n`, 'utf8')
        throw new Error('commit failed')
      }
      return baseEdit(entry, change)
    }
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    assert.equal((await controller.sync()).retry, true)
    const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8')).prior['preset-standard']
    assert.equal(saved.config.order, 70, '.v2 必须保留外部新值')
    assert.ok(saved.candidates.some((candidate) => candidate.config.order === 70))
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'].config.order, 70)

    fail = false
    await controller.sync()
    const rebuilt = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    await rebuilt.sync()
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'].config.order, 70)
    const old = JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard']
    standard.entry.options.config = old.hadOverride ? clone(old.config) : clone(standard.inherited)
    assert.equal(standard.entry.options.config.order, 70, '降级旧版还原后必须找回 70')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('B5 重新基线：外部旧版在预写后写入新值，提交失败回滚仍保住新值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-b5-rebase-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const A = clone(official('standard'))
    const D = clone(A)
    patchTargetRows(D.plugins)
    const user = official('standard', { order: 60 })
    const external = official('standard', { order: 70 })
    const standard = entryFor('preset-standard', official('standard'), user, {})
    const editor = makeEditor([standard])
    writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
      v: 1,
      prior: { 'preset-standard': { config: A, hadOverride: true, verify: true, mirror: D } },
    })}\n`, 'utf8')
    const baseEdit = editor.edit.bind(editor)
    let fail = true
    editor.edit = async (entry, change) => {
      if (entry === standard.entry && fail) {
        change(clone(entry.options.config), clone(standard.inherited))
        writeFileSync(stateFile, `${JSON.stringify({
          v: 1,
          prior: { 'preset-standard': { config: external, hadOverride: true } },
        })}\n`, 'utf8')
        throw new Error('commit failed')
      }
      return baseEdit(entry, change)
    }
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    assert.equal((await controller.sync()).retry, true)
    const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8')).prior['preset-standard']
    assert.equal(saved.config.order, 70, '.v2 必须保留外部新值')
    assert.ok(saved.candidates.some((candidate) => candidate.config.order === 70))
    assert.ok(saved.candidates.some((candidate) => candidate.config.order === 1), '旧候选 A 也要保留')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'].config.order, 70)

    fail = false
    await controller.sync()
    const rebuilt = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    await rebuilt.sync()
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'].config.order, 70)
    const old = JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard']
    standard.entry.options.config = old.hadOverride ? clone(old.config) : clone(standard.inherited)
    assert.equal(standard.entry.options.config.order, 70, '降级旧版还原后必须找回 70')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('B5 选定冲突候选：外部旧版在预写后写入新值，提交失败回滚仍保住新值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-b5-conflict-'))
  const stateFile = join(dir, 'prior.json')
  try {
    const A = clone(official('standard', { order: 50 }))
    const mirrorA = clone(A)
    patchTargetRows(mirrorA.plugins)
    const B = clone(official('standard', { order: 55 }))
    const mirrorB = clone(B)
    patchTargetRows(mirrorB.plugins)
    const external = official('standard', { order: 70 })
    const standard = entryFor('preset-standard', official('standard'), mirrorA, {})
    const editor = makeEditor([standard])
    writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
      v: 1,
      prior: {
        'preset-standard': {
          config: A,
          hadOverride: true,
          verify: true,
          conflict: true,
          candidates: [
            { config: A, hadOverride: true, source: 'primary', mirror: mirrorA },
            { config: B, hadOverride: true, source: 'legacy', mirror: mirrorB },
          ],
        },
      },
    })}\n`, 'utf8')
    const baseEdit = editor.edit.bind(editor)
    let fail = true
    editor.edit = async (entry, change) => {
      if (entry === standard.entry && fail) {
        change(clone(entry.options.config), clone(standard.inherited))
        writeFileSync(stateFile, `${JSON.stringify({
          v: 1,
          prior: { 'preset-standard': { config: external, hadOverride: true } },
        })}\n`, 'utf8')
        throw new Error('commit failed')
      }
      return baseEdit(entry, change)
    }
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    assert.equal((await controller.sync()).retry, true)
    const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8')).prior['preset-standard']
    assert.equal(saved.config.order, 70, '.v2 必须保留外部新值')
    const orders = saved.candidates.map((candidate) => candidate.config.order)
    assert.ok(orders.includes(70))
    assert.ok(orders.includes(50), '原冲突候选 50 要保留')
    assert.ok(orders.includes(55), '原冲突候选 55 要保留')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'].config.order, 70)

    fail = false
    await controller.sync()
    const rebuilt = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    await rebuilt.sync()
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'].config.order, 70)
    const old = JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard']
    standard.entry.options.config = old.hadOverride ? clone(old.config) : clone(standard.inherited)
    assert.equal(standard.entry.options.config.order, 70, '降级旧版还原后必须找回 70')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function runB5DeferredRollback(stage, faultMode, retryAction) {
  const dir = mkdtempSync(join(tmpdir(), `ec-preset-sync-b5-deferred-${stage}-${faultMode}-`))
  const stateFile = join(dir, 'prior.json')
  const originalRead = fsx.readFileSync
  try {
    const inherited = official('standard')
    const user = official('standard', { order: 60 })
    const external = official('standard', { order: 70 })
    const standard = entryFor('preset-standard', inherited, user, {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { order: 50 }), {})
    const editor = makeEditor([standard, ptc])
    if (stage === 'rebase') {
      const A = clone(official('standard'))
      const D = clone(A)
      patchTargetRows(D.plugins)
      writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
        v: 1,
        prior: { 'preset-standard': { config: A, hadOverride: true, verify: true, mirror: D } },
      })}\n`, 'utf8')
    }
    if (stage === 'conflict') {
      const A = clone(official('standard', { order: 50 }))
      const mirrorA = clone(A)
      patchTargetRows(mirrorA.plugins)
      const B = clone(official('standard', { order: 55 }))
      const mirrorB = clone(B)
      patchTargetRows(mirrorB.plugins)
      standard.entry.options.config = clone(mirrorA)
      writeFileSync(`${stateFile}.v2`, `${JSON.stringify({
        v: 1,
        prior: {
          'preset-standard': {
            config: A,
            hadOverride: true,
            verify: true,
            conflict: true,
            candidates: [
              { config: A, hadOverride: true, source: 'primary', mirror: mirrorA },
              { config: B, hadOverride: true, source: 'legacy', mirror: mirrorB },
            ],
          },
        },
      })}\n`, 'utf8')
    }
    const baseEdit = editor.edit.bind(editor)
    let fail = true
    editor.edit = async (entry, change) => {
      if (entry === standard.entry && fail) {
        change(clone(entry.options.config), clone(standard.inherited))
        writeFileSync(stateFile, `${JSON.stringify({
          v: 1,
          prior: { 'preset-standard': { config: external, hadOverride: true } },
        })}\n`, 'utf8')
        let denied = false
        fsx.readFileSync = (path, ...args) => {
          if (path === stateFile && (faultMode === 'once' ? !denied : true)) {
            denied = true
            throw Object.assign(new Error('denied'), { code: 'EACCES' })
          }
          return originalRead(path, ...args)
        }
        syncExports()
        throw new Error('commit failed')
      }
      return baseEdit(entry, change)
    }
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    const first = await controller.sync()
    fsx.readFileSync = originalRead
    syncExports()
    assert.equal(first.retry, true, `${stage}/${faultMode}: 批量必须返回 retry`)
    assert.equal(
      JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard'].config.order,
      70,
      `${stage}/${faultMode}: 当次返回旧路径必须保留外部 70`,
    )

    fail = false
    const second = retryAction === 'restore' ? await controller.restore() : await controller.sync()
    assert.equal(second.superseded, undefined)
    const saved = JSON.parse(readFileSync(`${stateFile}.v2`, 'utf8')).prior['preset-standard']
    assert.equal(saved.config.order, 70, `${stage}/${faultMode}: 重试后 .v2 必须保留 70`)
    const orders = saved.candidates.map((candidate) => candidate.config.order)
    assert.ok(orders.includes(70), `${stage}/${faultMode}: 外部候选 70 必须保全`)
    if (stage === 'rebase') assert.ok(orders.includes(1), `${stage}/${faultMode}: 旧候选 A 必须保全`)
    if (stage === 'conflict') {
      assert.ok(orders.includes(50), `${stage}/${faultMode}: 原冲突候选 50 必须保全`)
      assert.ok(orders.includes(55), `${stage}/${faultMode}: 原冲突候选 55 必须保全`)
    }
    const legacy = JSON.parse(readFileSync(stateFile, 'utf8')).prior['preset-standard']
    assert.equal(legacy.config.order, 70)
    standard.entry.options.config = legacy.hadOverride ? clone(legacy.config) : clone(standard.inherited)
    assert.equal(standard.entry.options.config.order, 70, `${stage}/${faultMode}: 旧版降级还原必须找回 70`)
  } finally {
    fsx.readFileSync = originalRead
    syncExports()
    rmSync(dir, { recursive: true, force: true })
  }
}

await check('B5 回滚首次读旧路径失败：立即停批，恢复后重试仍保全三阶段外部值', async () => {
  for (const stage of ['first', 'rebase', 'conflict']) {
    await runB5DeferredRollback(stage, 'once', 'sync')
  }
})

await check('B5 回滚持续读失败到本轮结束：恢复后 restore 重试仍保全三阶段外部值', async () => {
  for (const stage of ['first', 'rebase', 'conflict']) {
    await runB5DeferredRollback(stage, 'through', 'restore')
  }
})

await check('M3 删除 .v2.bak 失败时保留空 .v2 遮蔽，重启不回退过期备份', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-bak-cleanup-'))
  const stateFile = join(dir, 'prior.json')
  const backup = `${stateFile}.v2.bak`
  const originalUnlink = fsx.unlinkSync
  try {
    const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
    const ptc = entryFor('preset-ptc', official('ptc'), official('ptc', { order: 50 }), {})
    const editor = makeEditor([standard, ptc])
    const writer = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    })
    await writer.sync()
    assert.equal(existsSync(backup), true)
    fsx.unlinkSync = (path, ...args) => {
      if (path === backup) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalUnlink(path, ...args)
    }
    syncExports()
    assert.equal((await writer.restore()).retry, true)
    assert.equal(existsSync(`${stateFile}.v2`), true)
    assert.equal(existsSync(backup), true)
    const user = clone(official('ptc'))
    patchTargetRows(user.plugins)
    ptc.entry.options.config = user
    assert.equal((await createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    }).restore()).retry, true)
    assert.equal(ptc.entry.options.config.order, 4)
    fsx.unlinkSync = originalUnlink
    syncExports()
    assert.equal((await createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.1-alpha.1',
    }).restore()).retry, false)
    assert.equal(ptc.entry.options.config.order, 4)
    assert.equal(existsSync(`${stateFile}.v2`), false)
    assert.equal(existsSync(backup), false)
  } finally {
    fsx.unlinkSync = originalUnlink
    syncExports()
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('回归修复 旧路径持续读失败时不覆盖/删除唯一证据，恢复可读后保全并收敛', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ec-preset-sync-read-fail-'))
  const stateFile = join(dir, 'prior.json')
  const primary = `${stateFile}.v2`
  const originalRead = fsx.readFileSync
  try {
    const Astd = clone(official('standard'))
    const Dstd = clone(Astd)
    patchTargetRows(Dstd.plugins)
    const Aptc = clone(official('ptc'))
    const Dptc = clone(Aptc)
    patchTargetRows(Dptc.plugins)
    const userCordis = clone(official('cordis'))
    userCordis.plugins[0].config.prefix = 'unique-before-read-error'
    const Dcor = clone(official('cordis'))
    patchTargetRows(Dcor.plugins)
    const standard = entryFor('preset-standard', Astd, Dstd, {})
    const cordis = entryFor('preset-cordis', official('cordis'), Dcor, {})
    const ptc = entryFor('preset-ptc', Aptc, Dptc, {})
    const editor = makeEditor([standard, cordis, ptc])
    writeFileSync(primary, `${JSON.stringify({
      v: 1,
      prior: {
        'preset-standard': { config: Astd, hadOverride: false, mirror: Dstd },
        'preset-ptc': { config: Aptc, hadOverride: false, mirror: Dptc },
      },
    })}\n`, 'utf8')
    writeFileSync(stateFile, `${JSON.stringify({
      v: 1,
      prior: { 'preset-cordis': { config: userCordis, hadOverride: true } },
    })}\n`, 'utf8')
    const primaryBefore = originalRead(primary, 'utf8')
    const legacyBefore = originalRead(stateFile, 'utf8')
    let failures = Infinity
    fsx.readFileSync = (path, ...args) => {
      if (path === stateFile && failures > 0) {
        failures -= 1
        throw Object.assign(new Error('denied'), { code: 'EACCES' })
      }
      return originalRead(path, ...args)
    }
    syncExports()
    const logs = []
    const controller = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
      log: (event) => logs.push(event),
    })
    assert.equal((await controller.sync()).retry, true)
    assert.equal((await controller.restore()).retry, true)
    assert.equal(editor.edits.length, 0)
    assert.equal(originalRead(primary, 'utf8'), primaryBefore)
    assert.equal(originalRead(stateFile, 'utf8'), legacyBefore)
    assert.equal(logs.includes('preset-sync-legacy-read-failed'), true)

    const restarted = createPresetSync({
      editor, stateFile, home: dir, runtimeVersion: '0.4.0-rc.2',
    })
    assert.equal((await restarted.restore()).retry, true)
    assert.equal(originalRead(stateFile, 'utf8'), legacyBefore)
    failures = 0
    const finished = await restarted.restore()
    assert.equal(finished.retry, false)
    assert.equal(originalRead(stateFile, 'utf8').includes('unique-before-read-error'), true)
    const saved = JSON.parse(originalRead(primary, 'utf8'))
    assert.equal(saved.prior['preset-cordis'].candidates[0].config.plugins[0].config.prefix, 'unique-before-read-error')
    assert.equal(cordis.entry.options.config.plugins[0].config.prefix, 'official-cordis')
  } finally {
    fsx.readFileSync = originalRead
    syncExports()
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`preset-sync 全部通过（${passed} 项）`)
