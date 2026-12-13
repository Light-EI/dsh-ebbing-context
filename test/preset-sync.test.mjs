// 可选 preset 同步的单测：镜像官方、只碰 standard/cordis、写前记录、停用还原。
// 跑法：node plugin/test/preset-sync.test.mjs
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createPresetScheduler } from '../lib/preset-scheduler.js'
import { createPresetSync, patchTargetRows } from '../lib/preset-sync.js'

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

await check('只碰 standard/cordis，不碰自定义 preset 行', async () => {
  const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
  const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
  const custom = entryFor('preset-review', official('review'), official('review'), {})
  const editor = makeEditor([standard, cordis, custom])
  const sync = createPresetSync({ editor, stateFile: null })
  await sync.sync()
  assert.deepEqual(editor.edits.map((item) => item.rowId).sort(), ['preset-cordis', 'preset-standard'])
  assert.equal(editor.edits.some((item) => item.rowId === 'preset-review'), false)
})

await check('同步和还原都不碰自定义 preset 的配置', async () => {
  const customInherited = official('review')
  const customConfig = clone(customInherited)
  customConfig.plugins[0].config.prefix = 'custom-user-prefix'
  customConfig.plugins.push(plugin('custom-only'))
  const standard = entryFor('preset-standard', official('standard'), official('standard'), {})
  const cordis = entryFor('preset-cordis', official('cordis'), official('cordis'), {})
  const custom = entryFor('preset-review', customInherited, customConfig, customConfig)
  const editor = makeEditor([standard, cordis, custom])
  const sync = createPresetSync({ editor, stateFile: null })
  await sync.sync()
  await sync.restore()
  // 两个目标各 sync + restore 一次；若 restore 退化成空转，这条会红。
  assert.equal(editor.edits.length, 4)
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
    assert.equal(logs.includes('preset-sync-prior-uncertain-skip'), true)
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

console.log(`preset-sync 全部通过（${passed} 项）`)
