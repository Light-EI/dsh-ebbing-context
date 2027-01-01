// 配置页文案与默认值的一致性断言（"改文案等于改逻辑"：面板里写死的数字必须跟 DEFAULTS 同源）。
// 另加中英两套文案的覆盖断言：每个字段、每组、每条面板文案都必须有对应译文；界面按宿主语言只显示一套。
// 跑法：node plugin/test/client.test.mjs
import { readFileSync } from 'node:fs'
import { DEFAULTS } from '../lib/config.js'

const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

let failed = 0
let total = 0
const check = (name, ok, detail = '') => {
  total += 1
  if (!ok) {
    failed++
    console.error(`FAIL ${name}${detail ? `：${detail}` : ''}`)
  }
}

// 2026-11-08 发现的漂移：面板举例还写着旧默认 60000/24000，而 growthTokens 默认 65000、40% = 26000。
const growth = DEFAULTS.notice.growthTokens
const resetPct = DEFAULTS.notice.growthResetPct
const reset = Math.max(1, Math.round(growth * (resetPct / 100)))
check('增长门槛重设文案用现值（不是旧默认 60000/24000）',
  text.includes(`原额 ${growth}`) && text.includes(`再长 ${reset}`), `应为 原额 ${growth} / 再长 ${reset}`)
check('页面文案不残留旧默认数 60000 / 24000', !/60000|24000/.test(text))

// keepTurns 的 cutoff 在 resolveTurnAnchor 里是「当前轮 − 1 − N」；文案写「当前轮 − N」等于少算一轮。
check('keepTurns 文案写「当前轮 − 1 − N」', text.includes('当前轮 − 1 − N'))
check('keepTurns 文案说明达到总长线时运行时临时按 0、降回线下恢复',
  text.includes('运行时临时按 0 生效') && text.includes('占用回到线下自动恢复')
  && text.includes('总长线') && text.includes('triggerPct') && !/三层总长|budget\.l1\+l2\+l3/.test(text))

// 提醒正文与工具描述的口径是「在一次压缩中完成，不要分多次压缩」；面板不能教相反的做法。
check('单块超限的说明不教「分几次压」', !text.includes('分几次压'))

// 原文事件仍在会话日志里、可按事件号读回；说「永久丢失」与取回口径矛盾。
check('页面注意不写「细节永久丢失」', !text.includes('永久丢失'))

// 2026-12-08 改为可选项：默认关闭；开启后镜像标准/创造，手改会被覆盖。
check('使用注意写明选项默认关闭', text.includes('默认关闭') && text.includes('关闭受管官方预设的原生自动压缩'))
check('使用注意写明开启后的覆盖行为', text.includes('所有手改（包括 auto 以外的字段）会在启动'))
check('使用注意写明自定义预设不受影响', text.includes('自定义预设不受影响'))
const zhNote = text.match(/note: `Ebbing Context 使用注意[\s\S]*?`/)?.[0] ?? ''
const enNote = text.match(/note: `Ebbing Context note[\s\S]*?`/)?.[0] ?? ''
check('中英使用注意都写明 home 覆盖目标不支持',
  zhNote.includes('目标行被全局 home 配置覆盖') && enNote.includes('overridden by a global home patch'))
const zhOption = text.match(/optionDesc: '([^']*home[^']*)'/)?.[1] ?? ''
const enOption = text.match(/optionDesc: "([^"]*home[^"]*)"/)?.[1] ?? ''
check('中英设置项说明都写明 home 跳过与关闭不还原',
  zhOption.includes('检测到会直接跳过') && zhOption.includes('关闭开关也不会自动还原') &&
    enOption.includes('when detected it skips') && enOption.includes('turning the option off does not restore'))
check('使用注意按「基础组件」解释工作与不工作条件',
  text.includes('基础组件') && text.includes('智能体模式（PTC）也可用')
  && text.includes('聊天模式（complete persona）') && text.includes('极简'))
check('使用注意写明 PTC 直接工具、SDK 边界与 presetSync 覆盖 PTC',
  text.includes('保留原工具根已有的全部直接工具')
  && text.includes('把 compress / context_map 也作为可直接调用的工具')
  && text.includes('从 PTC 程序的 SDK 绑定里隐藏')
  && text.includes('session_event_read 仍是 SDK 绑定')
  && text.includes('presetSync 在 0.4.0 线及以后、宿主版本可读时也管理 PTC 预设')
  && text.includes('在 presetSync 管理 PTC 的宿主上（0.4.0 线及以后且版本可读）')
  && text.includes('开启后会一并关闭 PTC 预设的 compaction-basic.auto，不再需要手动关')
  && !text.includes('不覆盖 PTC 预设'))
check('使用注意不再要求为 PTC 切到传统模式',
  !text.includes('本插件不会在该模式工作') && !text.includes('enable Traditional mode'))
check('使用注意写明卸载还原边界',
  text.includes('停用或卸载') && text.includes('直接删除插件目录'))
check('设置页有 presetSync 布尔字段', text.includes("path: ['presetSync']") && text.includes("label: '关闭受管官方预设的原生自动压缩'"))
check('presetSync 详情写明覆盖、还原与 PTC 目标',
  text.includes('所有手改（包括 auto 以外的字段）') && text.includes('恢复开启本功能前受管预设的配置')
  && text.includes('「传统」与「智能体（PTC）」') && text.includes('0.4.0 线为「标准」「创造」「PTC」'))
check('首次安装提示用 shell.overlay 且默认关闭', text.includes("name: 'shell.overlay'") && text.includes('Ebbing Context 已安装'))
check('设置页有三层独立最小可压占比字段',
  text.includes("path: ['minCompressPct', 'l1']") && text.includes("path: ['minCompressPct', 'l2']") && text.includes("path: ['minCompressPct', 'l3']"))
check('最小可压占比文案写明 0 关闭、整层口径与到线按 0',
  text.includes('0 = 关闭 L1 门槛') && text.includes('整层自估已用') && text.includes('占用达到总长线') && text.includes('L0）不受影响'))
check('到线重复提醒步长有独立配置字段并写明 0 关闭',
  text.includes("path: ['lineRepeatStepPct']") && text.includes('到线后重复提醒步长') && text.includes('0 = 关闭重复提醒')
  && text.includes('固定档位') && text.includes('从提醒线起每这么多百分点一档') && text.includes('79.9%'))
check('提醒总开关文案区分主动提醒与请求失败诊断',
  text.includes('主动提醒的总开关') && text.includes('请求失败时的超窗提示属于故障诊断') && text.includes('仍会显示')
  && text.includes('Master switch for proactive reminders') && text.includes('Request-failure overflow notices are diagnostics')
  && text.includes('请求失败时的超窗提示属于故障诊断，仍会显示，不受这个选项影响')
  && text.includes('Request-failure overflow notices are diagnostics and still appear regardless of this option'))
check('设置页恢复 pruneFirst 默认开启，写明仅自估 100% 触发、只剪本次压缩区间与回执边界',
  text.includes("path: ['pruneFirst']")
  && text.includes('默认开启。只有本插件自估的上下文总占用')
  && text.includes('达到实际输入上限的 100%')
  && text.includes('只剪本次要压缩区间里的旧工具结果')
  && text.includes('判定以执行压缩时的实时自估为准，包含本次调用参数，可能高于刚才的地图读数；等号也触发')
  && text.includes('达到 100% 前不会因这条开关改历史')
  && text.includes('宿主自己的压力剪枝与溢出恢复仍可能处理上下文')
  && text.includes('On by default. Only when this plugin')
  && text.includes('reaches 100% of the actual input limit')
  && text.includes('prunes only old tool results inside the ranges this compression will cover')
  && text.includes('The check uses the live self-estimate at the moment compaction executes, including this call')
  && text.includes('equality also triggers')
  && text.includes('Below 100% this option does not rewrite history')
  && text.includes('Turning this switch off stops only this plugin'))

check('presetSync 详情写明开启失败会写回关闭并弹窗，同时保留只读宿主的失败边界',
  text.includes('开启未能生效时（包括缺少 configEditor、目标行缺失、home 护栏、状态文件不可读或无法确认写入），插件会尝试把开关写回关闭')
  && text.includes('本次浏览器保存后约一分钟内若观察到宿主配置确实回到关闭（revision 比保存基线新）')
  && text.includes('启动时发现失败、宿主没有可用的配置写口或写回失败时，只留在日志里，不能保证开关显示为关')
  && text.includes('会弹出提示并给出可复制给 AI 的简短排查提示词')
  && text.includes('If enabling cannot take effect or be verified')
  && text.includes('the plugin attempts to write the switch back to off')
  && text.includes('at a revision newer than the save baseline')
  && text.includes('Failures discovered at startup, or a host with no usable configuration write port or a failed write-back, stay only in the log')
  && text.includes('shows a popup with a short, copyable prompt for asking an AI assistant'))

check('开启失败的浏览器提示使用独立 overlay，保存时才挂 pending、手动关闭会清掉',
  text.includes("id: 'ebbing-context-preset-sync-failed'")
  && text.includes('开启失败，开关已回到关闭')
  && text.includes('preset-sync-enable-failed')
  && text.includes('markPresetSyncEnablePending(revision)')
  && text.includes('markPresetSyncManualClose(revision)')
  && text.includes('clearPresetSyncEnablePending()')
  && text.includes("op.path[0] === 'presetSync'")
  && text.includes('$DSH_HOME/logs/ebbing-context.log')
  && text.includes('preset-sync-candidates-overflow')
  && text.includes('preset-sync-prior-uncertain')
  && text.includes('不要直接删除状态或修改全局配置')
  && text.includes('复制下面这段话让 AI 帮你排查并修复')
  && text.includes('我的 DSH 里 Ebbing Context 的 presetSync 开启失败')
  && text.includes('copy this prompt to an AI assistant')
  && text.includes("Ebbing Context's presetSync failed to enable in my DSH")
  && text.includes('report the evidence first and preserve the state files')
  && text.includes('subscribePresetSyncEnablePending(check)'))

// —— 双语覆盖（2026-11-09） ——
// 面板是「中文为主、英文为辅」：每个字段的中文标签/说明、每组名、面板级文案都要有英文对应。
const count = (re) => (text.match(re) || []).length
// 字段数用 path 数组数认（label: 之类还会撞上面板按钮的 detail 文案，不能直接数）。
const fieldCount = count(/\bpath: \[/g)
const groupNames = [...text.matchAll(/\bgroup: '([^']+)'/g)].map((m) => m[1])
const groupNamesEn = [...text.matchAll(/\bgroupEn: '([^']+)'/g)].map((m) => m[1])
const groupPairs = new Set(groupNames.map((g, i) => g + ' => ' + groupNamesEn[i]))
const labelEn = count(/\blabelEn: '/g)
const detailEn = count(/\bdetailEn: '/g)
const groupEn = count(/\bgroupEn: '/g)
check('每个字段都有英文标签', fieldCount > 0 && labelEn === fieldCount, `fields ${fieldCount} / labelEn ${labelEn}`)
check('每个字段都有英文说明', fieldCount > 0 && detailEn === fieldCount, `fields ${fieldCount} / detailEn ${detailEn}`)
check('每一组都有英文组名', groupNames.length === fieldCount && groupPairs.size === new Set(groupNames).size,
  `字段 ${groupNames.length} / 组对 ${groupPairs.size} / 组 ${new Set(groupNames).size}`)
check('面板级文案有英文块', text.includes("title: 'Ebbing Context'") && text.includes('hint:'), '缺少 TEXT.en')
check('渲染确实用了英文标签与说明', text.includes('item.labelEn') && text.includes('item.detailEn'))
check('按钮/横幅文案随当前语言取', text.includes('const T = zh ? TEXT.zh : TEXT.en') && text.includes('T.save') && text.includes('T.note') && text.includes('zh ? banner.zh : banner.en'))
// 英文侧同样不能残留旧默认数（整文件检查已在上面做过，这里再钉一次英文块里的增长阈值）。
check('英文说明里的增长阈值与默认值同源', text.includes(`an original threshold of ${growth}`) && text.includes(`another ${reset} tokens`))

// —— 设置面板独立页（2026-11-10） ——
// 设置弹窗左侧导航的 settings.section 页：和「通知提醒」同一层，数据走 ui-settings 的共享表单。
check('注册了设置面板独立页 settings.section', text.includes("name: 'settings.section'") && text.includes('whileServed([CONFIG_NS]'))
check('设置页跟随宿主服务的命名空间（停用时不留空页）', text.includes('forms.whileServed') && text.includes('forms.get(CONFIG_NS)'))
check('设置页导航 id/位置固定', text.includes("id: 'ebbing-context'") && text.includes('order: 46'))
check('configForms / locale 用 ctx.inject 等待服务（不拖垮插件行配置页）',
  text.includes("inject: ['slots']")
  && /ctx\.inject\(\s*\[\s*'configForms'\s*,\s*'locale'\s*\]/.test(text)
  && /ctx\.inject\(\s*\[\s*'locale'\s*\]/.test(text))

// —— 标题与文案（2026-11-10） ——
// 设置页标题：中文「EC上下文设置」、英文「Ebbing Context」；跟宿主 locale 走。
check('标题中英为 EC上下文设置 / Ebbing Context',
  text.includes("title: 'EC上下文设置'") && text.includes("title: 'Ebbing Context'"))
check('标题与正文用同一个语言判据（不注册词典）',
  /const pageTitle[\s\S]{0,80}activeLocale\(\)/.test(text) && !text.includes('LOCALE_NS'))
check('增长门槛重设标签写明「模型主动拒绝」',
  text.includes('模型主动拒绝之后门槛重设到原额的百分比') && text.includes('Threshold reset after the model declines (%)'))

// —— 单语言渲染（2026-11-10） ——
// 界面只显示宿主当前语言：两套文案都必须保留（改文案时两边一起改），渲染时二选一。
check('渲染按当前语言二选一', text.includes('const T = zh ? TEXT.zh : TEXT.en') && text.includes('zh ? item.label : item.labelEn'))
check('说明也按语言二选一', text.includes('zh ? item.detail : item.detailEn'))
// 不再中英拼接：只留一条正则覆盖两种引号/模板串常见写法，行为面由 client-render 断言。
check('不再中英同屏拼接', !/["'`] \/ ["'`]\s*\+/.test(text))

if (failed) {
  console.error(`client 文案断言 ${failed} 项失败`)
  process.exit(1)
}
console.log(`client 文案、语言与设置页断言全部通过（${total} 项）`)
