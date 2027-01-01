// 配置页渲染冒烟测试：用极简 React 替身把 ConfigPage 真跑一遍，确认
// 1) client.js 能加载、不抛异常；2) 界面只显示宿主当前语言（中文只出中文、英文只出英文、拿不到 locale 退回中文）；
// 3) 设置面板的 settings.section 页也注册出来、并复用同一份表单渲染；
// 4) 可选服务缺失时插件行配置页仍在（configForms 缺失 → 设置页不出现；locale 缺失 → 退回中文）；
// 5) 服务晚到（apply 时没有、之后才 provide）时设置页仍会出现；
// 6) 语言切换后标题与正文跟着变。
// 跑法：node plugin/test/client-render.test.mjs
import { readFileSync } from 'node:fs'

let captured = null
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  // 真跑 effect：让 locale/configForms 的订阅真的挂上，才能测到语言切换。
  useEffect: (fn) => {
    const off = fn()
    return typeof off === 'function' ? off : undefined
  },
  useMemo: (fn) => fn(),
  useRef: () => ({ current: null }),
}
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}

await import('../client.js')

const mod = captured && captured.factory((name) => {
  if (name === 'react') return fakeReact
  throw new Error('unexpected require: ' + name)
})

// 共享配置表单的替身：settings.section 页通过 ui-settings 的 configForms 读同一份配置。
const makeForms = (value = {}, writable = true) => {
  const snapshot = { status: 'ready', value, revision: 7, writable }
  const controller = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async () => true,
  }
  return {
    get: () => controller,
    whileServed: (_namespaces, register) => {
      const off = register(new Set(['dsh-ebbing-context']))
      return typeof off === 'function' ? off : () => {}
    },
  }
}
const makeSlots = (registrations) => ({
  inject: (_name, fn) => fn(),
  register: (def, comp) => {
    registrations.push({ def, comp })
    return () => {}
  },
})
const append = (strings, node) => {
  if (node === null || node === undefined || node === false) return
  if (typeof node === 'string' || typeof node === 'number') { strings.push(String(node)); return }
  if (Array.isArray(node)) { node.forEach((item) => append(strings, item)); return }
  // 极简替身不渲染函数组件：遇到 createElement(Component, props) 就当场调用它。
  if (node && typeof node.type === 'function') { append(strings, node.type(node.props || {})); return }
  if (node && node.children) node.children.forEach((child) => append(strings, child))
}
const render = (component, props) => {
  const strings = []
  append(strings, component(props))
  return strings.join('\n')
}
const state = { revision: 1, writable: true, status: 'ready', value: {} }
const pageProps = { view: 'page', form: { state, mutate: async () => true } }

// 宿主 locale 服务替身：getLocale / subscribe（可切换语言）。
function makeLocale(initial) {
  let active = initial
  const listeners = new Set()
  return {
    getLocale: () => ({ active, locales: [], revision: 1 }),
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    setActive: (next) => {
      active = next
      for (const fn of [...listeners]) fn()
    },
    listenerCount: () => listeners.size,
  }
}

// 迷你宿主上下文：硬依赖只有 slots；ctx.inject 等声明的服务都出现才跑回调（模拟 cordis 语义），
// 服务晚到时由 provide() 触发已经挂起的回调——这正是要测的竞态。
function makeHost() {
  const regs = []
  const services = {}
  const pending = []
  const ctx = {
    slots: makeSlots(regs),
    effect: (fn) => {
      const off = fn()
      return typeof off === 'function' ? off : () => {}
    },
    inject: (names, cb) => {
      const run = () => {
        const scope = { ...ctx }
        for (const n of names) scope[n] = services[n]
        cb(scope)
      }
      if (names.every((n) => services[n] !== undefined)) run()
      else pending.push({ names, run })
    },
  }
  return {
    ctx,
    regs,
    services,
    provide(name, value) {
      services[name] = value
      let again = true
      while (again) {
        again = false
        for (let i = 0; i < pending.length; i++) {
          if (pending[i].names.every((n) => services[n] !== undefined)) {
            const p = pending.splice(i, 1)[0]
            p.run()
            again = true
            break
          }
        }
      }
    },
    find(name) {
      return regs.find((r) => r.def && r.def.name === name)
    },
  }
}

function applyOn(host) {
  mod.apply(host.ctx)
  const row = host.find('plugins.row.config')
  const section = host.find('settings.section')
  const overlay = host.find('shell.overlay')
  return {
    host,
    row,
    section,
    overlay,
    label: section ? section.def.label() : null,
    page: row ? render(row.comp, pageProps) : '',
    pageSection: section ? render(section.comp, {}) : '',
    overlayPage: overlay ? render(overlay.comp, {}) : '',
  }
}
function applyWith(services) {
  const host = makeHost()
  for (const [name, value] of Object.entries(services)) host.services[name] = value
  return applyOn(host)
}

const zh = applyWith({ locale: makeLocale('zh'), configForms: makeForms() })
const en = applyWith({ locale: makeLocale('en'), configForms: makeForms() })
const fallback = applyWith({ configForms: makeForms() }) // 拿不到 locale 服务：退回中文
const noForms = applyWith({ locale: makeLocale('en') }) // 拿不到 configForms：行页仍在（且必须是英文）、设置页不出现
const noServices = applyWith({}) // 什么都没有：行页仍在，不抛
const introOn = applyWith({ locale: makeLocale('zh'), configForms: makeForms({ presetSync: true }) }) // 已开启：不该再弹首次安装提示
const readOnly = applyWith({ locale: makeLocale('zh'), configForms: makeForms({ presetSync: false }, false) }) // 只读 profile：弹了也开不了

let failed = 0
let total = 0
const check = (name, ok, detail = '') => {
  total++
  if (!ok) { failed++; console.error(`FAIL ${name}${detail ? `：${detail}` : ''}`) }
}

// —— 中文宿主：只出中文 ——
check('页面能渲染（不抛异常）', zh.page.length > 0, '没有渲染出任何文本')
check('中文标题', zh.page.includes('EC上下文设置'))
check('中文提示', zh.page.includes('改完点最下面的「保存」'))
check('中文字段标签', zh.page.includes('L1 占比') && zh.page.includes('L1 单块上限'))
check('中文分组', zh.page.includes('配额') && zh.page.includes('行为'))
check('中文使用注意', zh.page.includes('使用注意：'))
check('中文按钮', zh.page.includes('保存') && zh.page.includes('放弃修改'))
check('中文详情按钮', zh.page.includes('详情'))
check('中文环境不出现英文标题/标签（使用注意里的产品名除外）',
  !zh.page.replace('Ebbing Context 使用注意：', '').includes('Ebbing Context') && !zh.page.includes('L1 share'))
check('中文使用注意说明选项默认关闭', zh.page.includes('默认关闭') && zh.page.includes('关闭受管官方预设的原生自动压缩'))
check('中文使用注意说明开启后的覆盖行为', zh.page.includes('所有手改（包括 auto 以外的字段）会在启动')
  && zh.page.includes('开启后会一并关闭 PTC 预设的 compaction-basic.auto') && !zh.page.includes('不覆盖 PTC'))
check('中文使用注意说明 PTC 支持与不工作条件',
  zh.page.includes('基础组件') && zh.page.includes('智能体模式（PTC）也可用')
  && zh.page.includes('聊天模式（complete persona）') && zh.page.includes('极简'))
check('中文字段有 presetSync', zh.page.includes('关闭受管官方预设的原生自动压缩'))
check('中文环境不出现英文按钮', !zh.page.includes('Discard changes') && !zh.page.includes('Details'))

// —— 英文宿主：只出英文 ——
check('英文标题', en.page.includes('Ebbing Context'))
check('英文提示', en.page.includes('Click "Save" at the bottom'))
check('英文字段标签', en.page.includes('L1 share') && en.page.includes('L1 block limit'))
check('英文分组', en.page.includes('Quota') && en.page.includes('Behavior'))
check('英文使用注意说明选项默认关闭', en.page.includes('off by default') && en.page.includes('Disable native auto-compaction in managed official presets'))
check('英文使用注意说明开启后的覆盖行为', en.page.includes('overwritten at startup or when the presets are reloaded')
  && en.page.includes("turns off PTC's compaction-basic.auto when enabled") && !en.page.includes('does not cover the PTC preset'))
check('英文使用注意说明 PTC 支持与不工作条件',
  en.page.includes('DSH base components') && en.page.includes('Agent Mode (PTC)')
  && en.page.includes('Chat (complete persona)') && en.page.includes('Minimal'))
check('英文字段有 presetSync', en.page.includes('Disable native auto-compaction in managed official presets'))
check('英文按钮', en.page.includes('Save') && en.page.includes('Discard changes'))
check('英文详情按钮', en.page.includes('Details'))
check('英文环境不出现中文标题/标签', !en.page.includes('EC上下文设置') && !en.page.includes('配额'))
check('英文环境不出现中文按钮', !en.page.includes('放弃修改'))

// —— 首次安装提示：只在 presetSync 未开启时出现，且中英各一份 ——
check('中文首次安装提示', zh.overlayPage.includes('Ebbing Context 已安装并启用')
  && zh.overlayPage.includes('开关默认关闭') && zh.overlayPage.includes('所有手改（包括 auto 以外的字段）会在启动'))
check('英文首次安装提示', en.overlayPage.includes('Ebbing Context is installed and enabled')
  && en.overlayPage.includes('Switch off by default') && en.overlayPage.includes('overwritten at startup or when the presets are reloaded'))
check('已开启 presetSync 时不弹首次安装提示', introOn.overlayPage === '')
check('没有 configForms 时不注册首次安装提示', !noForms.overlay)
check('只读 profile 不弹首次安装提示', readOnly.overlayPage === '')
check('首装弹窗说明运行中重载需重启', zh.overlayPage.includes('需重启 DSH') && en.overlayPage.includes('restart DSH'))

// 开启动作刚保存、宿主侧同步失败把 presetSync 写回 false：开关显示为关，同时弹窗。
{
  const store = new Map()
  const savedStorage = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
  }
  const pendingKey = 'dsh-ebbing-context:preset-sync-enable-pending-v1'
  const pending = () => JSON.stringify({ v: 2, at: Date.now(), revision: 6 })
  store.set(pendingKey, pending())
  const failedZh = applyWith({ locale: makeLocale('zh'), configForms: makeForms({ presetSync: false }) })
  const failedOverlay = (app) => app.host.regs.find((r) => r.def
    && r.def.name === 'shell.overlay' && r.def.id === 'ebbing-context-preset-sync-failed')
  const zhOverlay = failedOverlay(failedZh)
  const zhFailed = zhOverlay ? render(zhOverlay.comp, {}) : ''
  store.set(pendingKey, pending())
  const failedEn = applyWith({ locale: makeLocale('en'), configForms: makeForms({ presetSync: false }) })
  const enOverlay = failedOverlay(failedEn)
  const enFailed = enOverlay ? render(enOverlay.comp, {}) : ''
  check('开启失败提示：有 fresh pending 且开关已为 false 时弹出中文模态', zhFailed.includes('开启失败，开关已回到关闭')
    && zhFailed.includes('preset-sync-enable-failed')
    && zhFailed.includes('让 AI 帮你排查并修复')
    && zhFailed.includes('我的 DSH 里 Ebbing Context 的 presetSync 开启失败'))
  check('开启失败提示：英文模态同义', enFailed.includes('Could not turn it on — the switch is back off')
    && enFailed.includes('preset-sync-give-up')
    && enFailed.includes('copy this prompt to an AI assistant')
    && enFailed.includes("Ebbing Context's presetSync failed to enable in my DSH"))
  check('开启失败提示只在失败 overlay 里，不改变设置页的行/开关', failedZh.row && failedZh.section
    && !failedZh.page.includes('开启失败，开关已回到关闭'))
  globalThis.localStorage = savedStorage
}

// —— 拿不到 locale 服务：退回中文（老宿主/测试环境） ——
check('无 locale 服务时行页退回中文',
  fallback.page.includes('EC上下文设置')
  && !fallback.page.replace('Ebbing Context 使用注意：', '').includes('Ebbing Context'))
check('只有 configForms 没有 locale 时不注册设置页（不拿中文顶替）',
  Boolean(fallback.row) && !fallback.section)

// —— 可选服务缺失：插件行配置页必须还在 ——
check('无 configForms 时行页仍在、设置页不出现',
  Boolean(noForms.row) && !noForms.section && noForms.page.includes('Ebbing Context'))
check('独立 locale inject 生效（有 locale、无 configForms 时行页也是英文）',
  noForms.page.includes('L1 share') && !noForms.page.includes('配额'))
check('什么服务都没有时行页仍在、不抛',
  Boolean(noServices.row) && !noServices.section && noServices.page.includes('EC上下文设置'))

// —— 服务晚到：apply 时没有 configForms/locale，之后 provide 才出现 ——
const late = applyOn(makeHost())
check('服务晚到时先只有行页', Boolean(late.row) && !late.section)
late.host.provide('configForms', makeForms())
check('只晚到 configForms 时设置页仍不出现（要等 locale）', !late.host.find('settings.section'))
late.host.provide('locale', makeLocale('en'))
const lateSection = late.host.find('settings.section')
check('服务晚到后设置页出现', Boolean(lateSection))
check('服务晚到后标题用英文', Boolean(lateSection) && lateSection.def.label() === 'Ebbing Context',
  lateSection ? String(lateSection.def.label()) : '')
check('服务晚到后设置页正文为英文',
  Boolean(lateSection) && render(lateSection.comp, {}).includes('Ebbing Context'))

// —— 语言切换：标题与正文跟着变（依赖 locale.subscribe 真的挂上） ——
const switchable = makeLocale('zh')
const switched = applyWith({ locale: switchable, configForms: makeForms() })
check('切换前中文', switched.page.includes('EC上下文设置') && !switched.page.includes('L1 share'))
check('页面订阅了 locale（切换能触发重画）', switchable.listenerCount() > 0, `listeners=${switchable.listenerCount()}`)
switchable.setActive('en')
const after = switched.row ? render(switched.row.comp, pageProps) : ''
check('切换后标题为英文', after.includes('Ebbing Context') && !after.includes('EC上下文设置'))
check('切换后字段为英文', after.includes('L1 share') && !after.includes('L1 占比'))
check('切换后导航标题跟着变', switched.section && switched.section.def.label() === 'Ebbing Context')

// —— 设置面板独立页：有服务时都注册、标题跟随语言、复用同一份表单 ——
check('插件行配置页仍在（两个入口共用一份配置）', Boolean(zh.row) && Boolean(en.row))
check('有服务时注册了 settings.section 页', Boolean(zh.section) && Boolean(en.section))
check('设置页 id/order 固定', zh.section && zh.section.def.id === 'ebbing-context' && zh.section.def.order === 46,
  zh.section ? `id=${zh.section.def.id} order=${zh.section.def.order}` : '')
check('中文设置页导航标题为「EC上下文设置」', zh.label === 'EC上下文设置', String(zh.label))
check('英文设置页导航标题为「Ebbing Context」', en.label === 'Ebbing Context', String(en.label))
check('设置页复用同一份表单渲染（语言跟随）',
  zh.pageSection.includes('EC上下文设置') && en.pageSection.includes('Ebbing Context'))

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
check('渲染器按语言二选一（label/detailEn 仍保留两套）', source.includes("zh ? item.label : item.labelEn") && source.includes('item.detailEn'))

// —— B6 / B7：设置页的可访问性属性与整数校验（带可重放 state 的迷你 React 钩子） ——
{
  const hooks = []
  let hookIndex = 0
  const iReact = {
    createElement: fakeReact.createElement,
    useState(init) {
      const i = hookIndex++
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init
      return [hooks[i], (next) => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next }]
    },
    useEffect() {},
    useMemo(fn) { return fn() },
    useRef(init) {
      const i = hookIndex++
      if (!(i in hooks)) hooks[i] = { current: init }
      return hooks[i]
    },
  }
  const imod = captured.factory((name) => {
    if (name === 'react') return iReact
    throw new Error('unexpected require: ' + name)
  })
  const ihost = makeHost()
  ihost.services.locale = makeLocale('zh')
  imod.apply(ihost.ctx)
  const row = ihost.find('plugins.row.config')
  const mutations = []
  const form = {
    state: { revision: 7, writable: true, status: 'ready', value: { keepTurns: 3 } },
    mutate: async (ops, revision) => { mutations.push({ ops, revision }); return true },
  }
  const view = () => { hookIndex = 0; return row.comp({ view: 'page', form }) }
  const all = (root, pred, out = []) => {
    if (root === null || root === undefined || root === false) return out
    if (Array.isArray(root)) { for (const child of root) all(child, pred, out); return out }
    if (typeof root !== 'object') return out
    if (pred(root)) out.push(root)
    if (Array.isArray(root.children)) for (const child of root.children) all(child, pred, out)
    return out
  }
  const plain = (root) => { const s = []; append(s, root); return s.join('') }
  const tree = view()
  const inputs = all(tree, (n) => n.type === 'input')
  const numbers = inputs.filter((n) => n.props.type === 'number')
  check('B6：22 个输入控件都有无障碍名称（中文 label）',
    inputs.length === 22 && inputs.every((n) => typeof n.props['aria-label'] === 'string' && n.props['aria-label'].length > 0),
    `inputs=${inputs.length} names=${inputs.map((n) => n.props['aria-label']).join('|')}`)
  check('B6：数字输入不再写 outline:none，并保留可见焦点轮廓的空间', numbers.length === 16 && numbers.every((n) => n.props.style.outline !== 'none' && n.props.style.outlineOffset),
    JSON.stringify(numbers[0] && numbers[0].props.style))
  const detailButtons = all(tree, (n) => n.type === 'button' && typeof n.props['aria-controls'] === 'string')
  const detailIds = new Set(all(tree, (n) => n.type === 'div' && typeof n.props.id === 'string').map((n) => n.props.id))
  check('B6：22 个详情按钮都有 aria-expanded 与有效 aria-controls',
    detailButtons.length === 22 && detailButtons.every((n) => typeof n.props['aria-expanded'] === 'boolean' && detailIds.has(n.props['aria-controls'])),
    `buttons=${detailButtons.length} ids=${detailIds.size}`)
  const keepInput = numbers.find((n) => n.props['aria-label'] === '原文区留住最后几轮')
  check('B7：keepTurns 输入在页面上确实被标记为整数约束', !!keepInput && keepInput.props.step === 1 && keepInput.props.min === 1 && keepInput.props.max === 50)
  keepInput.props.onChange({ target: { value: '2.9' } })
  const afterEdit = view()
  const saveButton = all(afterEdit, (n) => n.type === 'button' && plain(n).trim() === '保存')[0]
  await saveButton.props.onClick()
  const afterSave = view()
  check('B7：keepTurns=2.9 不提交给宿主，并显示“必须是整数”错误',
    mutations.length === 0 && plain(afterSave).includes('原文区留住最后几轮（必须是整数）'),
    `mutations=${JSON.stringify(mutations)} text=${plain(afterSave).slice(0, 300)}`)
}

// —— B2：pending 的 revision 门槛、跨页清除与存储失效兜底 ——
{
  const start = source.indexOf('const PRESET_SYNC_ENABLE_PENDING_KEY')
  const end = source.indexOf('const PRESET_SYNC_FAILED = {', start)
  const helperSource = source.slice(start, end)
  const makePending = (realm) => new Function('globalThis',
    helperSource + '; return { mark: markPresetSyncEnablePending, clear: clearPresetSyncEnablePending, manualClose: markPresetSyncManualClose, check: shouldShowPresetSyncEnableFailure, read: readPresetSyncEnablePending, subscribe: subscribePresetSyncEnablePending }'
  )(realm)
  const snapshot = (value, revision) => ({
    status: 'ready', value: { presetSync: value }, revision, writable: true,
  })
  const makeSharedStore = () => {
    const values = new Map()
    return {
      values,
      store: {
        getItem: (key) => (values.has(key) ? values.get(key) : null),
        setItem: (key, value) => values.set(key, String(value)),
        removeItem: (key) => values.delete(key),
      },
    }
  }

  const shared = makeSharedStore()
  const a = makePending({ localStorage: shared.store })
  const b = makePending({ localStorage: shared.store })
  a.mark(5)
  check('B2：保存 revision 门槛挡住旧 false，跨页手动关闭后不回退本页内存',
    !a.check(snapshot(false, 4))
    && !a.check(snapshot(false, 5))
    && a.check(snapshot(false, 6))
    && (() => {
      a.mark(5)
      b.clear()
      return !a.check(snapshot(false, 9)) && !a.read()
    })())

  let notified = 0
  let sawFastFalse = false
  const run = makePending({ localStorage: makeSharedStore().store })
  const unsubscribe = run.subscribe(() => {
    notified += 1
    sawFastFalse = run.check(snapshot(false, 6))
  })
  run.mark(5)
  unsubscribe()
  check('B2：mark 主动唤醒检查，快速回退不依赖后续宿主通知',
    notified === 1 && sawFastFalse)

  const brokenStore = {
    getItem: () => null,
    setItem: () => { throw new Error('quota exceeded') },
    removeItem: () => {},
  }
  const memoryOnly = makePending({ localStorage: brokenStore })
  memoryOnly.mark(5)
  check('B2：只有存储写入失败才启用本页内存兜底',
    memoryOnly.check(snapshot(false, 6)))

  const legacy = makeSharedStore()
  legacy.values.set('dsh-ebbing-context:preset-sync-enable-pending-v1', String(Date.now()))
  const legacyPending = makePending({ localStorage: legacy.store })
  const realNow = Date.now
  let expired = false
  const expiredPending = makePending({ localStorage: makeSharedStore().store })
  try {
    Date.now = () => 100000
    expiredPending.mark(5)
    Date.now = () => 160001
    expired = !expiredPending.check(snapshot(false, 6))
  } finally {
    Date.now = realNow
  }
  check('B2：旧时间戳格式和过期待确认不会断言自动回退',
    !legacyPending.check(snapshot(false, 99)) && legacy.values.size === 0 && expired)

  // 另一页先看到已开启的 r6 并手动关闭到 r7；A 页开启保存的迟到成功回包才到，
  // 它只带着更老的 r5 基线。不能用 r7=false 误报“A 的开启被自动回退”。
  const reverseShared = makeSharedStore()
  const lateA = makePending({ localStorage: reverseShared.store })
  const manualB = makePending({ localStorage: reverseShared.store })
  manualB.manualClose(6)
  lateA.mark(5)
  check('B2：另一页手动关闭后，更老基线的迟到开启回包不再登记或误报',
    !lateA.read() && !lateA.check(snapshot(false, 7)))

  const beforeShared = makeSharedStore()
  const earlierA = makePending({ localStorage: beforeShared.store })
  const laterB = makePending({ localStorage: beforeShared.store })
  earlierA.mark(5)
  laterB.manualClose(6)
  check('B2：已登记的旧 pending 也被更新的手动关闭标记压住',
    !earlierA.check(snapshot(false, 7)))

  lateA.mark(7)
  check('B2：手动关闭之后的新基线仍可正常登记',
    !!lateA.read() && lateA.check(snapshot(false, 8)))
}

// —— D2：关闭弹窗后才兑现的复制 Promise 不能污染下一次提示 ——
{
  const start = source.indexOf('const copyPrompt = () => {')
  const end = source.indexOf("return h('div', {", start)
  const copySource = source.slice(start, end)
  const makeCopy = (navigator, promptRef, copySessionRef, setCopied, copyTimerRef, timer) =>
    new Function('navigator', 'window', 'document', 'promptRef', 'copySessionRef', 't', 'setCopied', 'copyTimerRef', 'setTimeout',
      copySource + ';return copyPrompt'
    )(
      navigator,
      { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
      { createRange: () => ({ selectNodeContents() {} }) },
      promptRef,
      copySessionRef,
      { aiPrompt: 'check logs' },
      setCopied,
      copyTimerRef,
      timer,
    )
  const runCopy = async (late) => {
    let resolveWrite
    let copied = false
    let timerCalls = 0
    const nav = {
      clipboard: {
        writeText: () => new Promise((resolve) => { resolveWrite = resolve }),
      },
    }
    const session = { current: 1 }
    const copy = makeCopy(nav, { current: {} }, session, (value) => { copied = value }, { current: null }, () => {
      timerCalls += 1
      return 1
    })
    copy()
    if (late) session.current += 1
    resolveWrite()
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { copied, timerCalls }
  }
  const normal = await runCopy(false)
  const late = await runCopy(true)
  check('D2：正常复制会反馈，关闭后迟到的成功不设置 copied 或新计时器',
    normal.copied === true && normal.timerCalls === 1 && late.copied === false && late.timerCalls === 0)
}

if (failed) {
  console.error(`client 渲染断言 ${failed} 项失败`)
  process.exit(1)
}
console.log(`client 渲染与语言跟随冒烟全部通过（${total} 项）`)
