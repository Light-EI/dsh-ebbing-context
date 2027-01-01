// 浏览器侧：在「插件」面板的这个 bundle 页里画配置表单。
// 保存走宿主给的 form.mutate（一次提交 = 一个 revision = 一次校验），写回 profile 的 cordis.patch.yml。
// 这里不做任何读文件、不调用模型；只负责把可设置项画出来。
// 界面语言跟随宿主：中文环境只显示中文、英文环境只显示英文（两套文案都要维护，见维护手册 §1.30）。

window.__ModuleLoader__.load({
  id: 'dsh-ebbing-context',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef } = React

    const TEXT = {
      zh: {
        title: 'EC上下文设置',
        hint: '改完点最下面的「保存」；离开页面不保存。',
        loading: '正在读取配置…',
        unavailable: '当前客户端读不到这个插件的配置。',
        readonly: '当前 profile 不允许写入配置。',
        // 宿主侧插件没启动时，面板拿不到 form，页面会永远停在「正在读取配置…」。
        // 那种情况下必须有一句能指向原因的话，否则用户只看到一片空白。
        late: '一直停在这里，说明宿主侧的插件没有启动起来。DSH 日志里会有一条加载错误（搜 import），插件卡片的状态也会停在「未运行」而不是「运行中」。',
        save: '保存',
        saving: '保存中…',
        discard: '放弃修改',
        detail: '详情',
        hide: '收起',
        saved: '已保存。',
        nothing: '没有改动。',
        refused: '宿主拒绝了这次保存，改动没有生效。可能是值超出允许范围，或该字段不允许这样设置。',
        failed: '保存失败：',
        invalid: '这些值不合法，没有提交：',
        // 使用注意：宿主自带的自动压缩一旦触发，会把这里的分层摘要拍平。
        // 放在页面最上方、不折叠——它比任何一个配置项都更容易把人坑到。
        // 不写死"改哪个文件"（配置入口随安装方式与预设而变），但要说清"关的是什么"，
        // 并直接给一句可以复制给助手/模型的话——用户不必自己去找配置文件。
        note: `Ebbing Context 使用注意：「关闭受管官方预设的原生自动压缩」默认关闭，本插件默认不改宿主配置。开启后，本插件启动或预设重新加载时会按 DSH 官方配置重建受管官方预设（0.4.1 起为「传统」与「智能体（PTC）」；0.4.0 线为「标准」「创造」「PTC」；更早或版本未知为「标准」「创造」，preset id 仍为 standard / ptc / cordis），只额外关闭自动压缩（compaction-basic.auto）；你对这些预设的所有手改（包括 auto 以外的字段）会在启动或预设重新加载时被覆盖。自定义预设不受影响；只写受管 preset 行，不碰其它 profile 行（例如 llm-*、顶层的 skill-filesystem）。如果目标行被全局 home 配置覆盖（高级用法），本功能不支持；检测到会直接跳过，不会写全局；此时关闭开关也不会自动还原，需先处理 home patch。开启前先确认，否则不要开。

本插件依赖 DSH 的基础组件（工具注册面、系统提示组装、会话读回）才能工作。在支持的宿主上，DSH 0.4.1 起默认的智能体模式（PTC）也可用：插件不替换工具根，只在当前工具根上按会话临时加入 compress / context_map，关闭后按原样还原；插件保留原工具根已有的全部直接工具，把 compress / context_map 也作为可直接调用的工具，并把 EC 这两个工具从 PTC 程序的 SDK 绑定里隐藏；session_event_read 仍是 SDK 绑定。presetSync 在 0.4.0 线及以后、宿主版本可读时也管理 PTC 预设（0.4.1 起为「传统」与「智能体（PTC）」，0.4.0 线为「标准」「创造」「PTC」），开启后会一并关闭 PTC 预设的 compaction-basic.auto，不再需要手动关。聊天模式（complete persona）、极简，以及没有开启基础组件、缺少会话读回工具或被外部限制掉 EC 工具的会话，本插件不会工作；聊天、极简与自定义预设不要关闭原生自动压缩，在 presetSync 管理 PTC 的宿主上（0.4.0 线及以后且版本可读），PTC 若因这些条件 no-op 但已开启 presetSync，其官方预设的 auto 也已关闭，需先解决该会话的限制或停用该开关；更早或版本未知时 PTC 不受管理，原生自动压缩仍可能开着。关闭开关、停用或卸载本插件时，恢复开启本功能前受管预设的配置：原来没有覆盖时回到官方预设，原来已有覆盖时恢复原覆盖；开启期间的手改也会被这次还原覆盖。直接删除插件目录或离线卸载时没有机会执行，需要手动改回。`,
      },
      en: {
        title: 'Ebbing Context',
        hint: 'Click "Save" at the bottom when done; leaving this page discards changes.',
        loading: 'Reading configuration…',
        unavailable: 'This client cannot read this plugin\'s configuration.',
        readonly: 'This profile does not allow configuration writes.',
        late: 'Stuck here means the host-side plugin did not start. The DSH log will contain a load error (search for "import"), and the plugin card will stay at "not running" instead of "running".',
        save: 'Save',
        saving: 'Saving…',
        discard: 'Discard changes',
        detail: 'Details',
        hide: 'Hide',
        saved: 'Saved.',
        nothing: 'No changes.',
        refused: 'The host rejected this save, so nothing was applied. A value may be out of the allowed range, or this field may not be settable this way.',
        failed: 'Save failed: ',
        invalid: 'These values were not submitted: ',
        note: `Ebbing Context note: "Disable native auto-compaction in managed official presets" is off by default; this plugin does not change host configuration unless you enable it. When on, it rebuilds the managed official presets from the current DSH official configuration (DSH 0.4.1+: Traditional and Agent Mode (PTC); DSH 0.4.0 line: Standard, Creator, and PTC; earlier or unknown version: Standard and Creator; preset ids remain standard / ptc / cordis) and only additionally turns off auto-compaction (compaction-basic.auto); all your edits to those presets (including fields other than auto) are overwritten at startup or when the presets are reloaded. Custom presets are unaffected; only managed preset rows are written, and other profile rows (for example llm-* or the top-level skill-filesystem) are not touched. If the target row is overridden by a global home patch (advanced setup), this feature is unsupported; when detected it skips without writing globally; while the home patch is present, turning the option off does not restore either—handle the home patch first. Confirm before enabling.

This plugin needs DSH base components (tool registry, system-prompt assembly, session read-back) to work. On supported hosts, Agent Mode (PTC), the default for new sessions in DSH 0.4.1+, also works: the plugin does not replace the tool root; it temporarily adds compress and context_map to the current root per session and restores the original methods when disabled, keeps every direct tool the original root already provides and exposes compress and context_map as additional directly callable tools, while hiding those two EC tools from the PTC program SDK bindings; session_event_read remains an SDK binding. presetSync also manages the PTC preset on the DSH 0.4.0 line and later when the host version is readable (Traditional and Agent Mode (PTC) on 0.4.1+; Standard, Creator, and PTC on the 0.4.0 line) and turns off PTC's compaction-basic.auto when enabled, so no manual step is needed. Chat (complete persona), Minimal, and sessions without the base components, without session read-back, or with EC tools restricted externally do not run this plugin; do not turn off native auto-compaction in Chat, Minimal, or custom presets, and on hosts where presetSync manages PTC (the 0.4.0 line and later with a readable version), if a PTC session is a no-op for one of those reasons while presetSync is on, the official PTC preset's auto setting is already off—resolve the session restriction or turn the option off first; on earlier or unknown versions PTC stays unmanaged, so native auto-compaction may still be on. Turning the option off, disabling, or uninstalling this plugin through DSH restores the configuration these managed presets had before this feature was enabled: if there was no override, they return to the official presets; if there was an override, that override is restored; edits made while it was on are also rolled back by this restore. Deleting the plugin directory or uninstalling offline gives it no chance to restore, so you must revert manually.`,
      },
    }

    // 首次安装提示：标题先说清「插件已启用」；「默认关闭」只修饰下面这个选项，不放到
    // 插件名旁边，避免被读成整个插件默认关闭。文案与设置页的选项名逐字一致。
    const INTRO = {
      zh: {
        title: 'Ebbing Context 已安装并启用',
        subtitle: '有一个可选设置，是否开启由你决定。',
        optionName: '关闭受管官方预设的原生自动压缩',
        optionTag: '开关默认关闭',
        optionDesc: '为受管官方预设关掉 DSH 自带的自动压缩（0.4.1 起为「传统」与「智能体（PTC）」；0.4.0 线为「标准」「创造」「PTC」；更早或版本未知为「标准」「创造」，preset id 仍为 standard / ptc / cordis），避免它把分层摘要拍平。需要宿主提供 configEditor；没有时不会同步受管预设。如果目标行被全局 home 配置覆盖（高级用法），本功能不支持；检测到会直接跳过，不会写全局；此时关闭开关也不会自动还原，需先处理 home patch。开启前先确认。运行中安装/重载本插件后，presetSync 需重启 DSH 才生效。',
        items: [
          { lead: '默认关闭：', text: '安装插件不会改动 DSH 配置，只有你手动开启才会生效。' },
          {
            lead: '开启会覆盖手改：',
            text: '开启后，插件按 DSH 官方配置重建受管官方预设，只关掉它们的自动压缩；',
            emphasis: '你对这些预设的所有手改（包括 auto 以外的字段）会在启动或预设重新加载时被覆盖。',
          },
          {
            lead: '关闭会还原：',
            text: '关闭开关、停用或卸载插件，会恢复到开启前的配置（开启期间的手改也会被这次还原覆盖）；',
            emphasis: '直接删除插件目录或离线卸载不会还原，需要手动改回。',
          },
        ],
        note: '自定义预设不受影响。想开启时，去「设置 → EC上下文设置 → 行为」手动开启。这个提示在同一浏览器只出现一次。',
        close: '知道了',
        closeLabel: '关闭',
      },
      en: {
        title: 'Ebbing Context is installed and enabled',
        subtitle: 'There is one optional setting; it is up to you whether to turn it on.',
        optionName: 'Disable native auto-compaction in managed official presets',
        optionTag: 'Switch off by default',
        optionDesc: "Turns off DSH's built-in auto-compaction for the managed official presets (DSH 0.4.1+: Traditional and Agent Mode (PTC); DSH 0.4.0 line: Standard, Creator, and PTC; earlier or unknown version: Standard and Creator; preset ids remain standard / ptc / cordis), so it cannot flatten your layered summaries. Requires host configEditor; without it no managed preset is synced. If the target row is overridden by a global home patch (advanced setup), this feature is unsupported; when detected it skips without writing globally; while the home patch is present, turning the option off does not restore either—handle the home patch first. Confirm before enabling. After installing/reloading the plugin at runtime, restart DSH before presetSync can take effect.",
        items: [
          { lead: 'Off by default: ', text: 'installing the plugin does not change any DSH configuration; it takes effect only if you turn it on.' },
          {
            lead: 'Turning it on overwrites your edits: ',
            text: 'the plugin rebuilds the managed official presets from the official DSH configuration and only turns off their auto-compaction; ',
            emphasis: 'all edits you made to those presets (including fields other than auto) are overwritten at startup or when the presets are reloaded.',
          },
          {
            lead: 'Turning it off restores: ',
            text: 'turning the setting off, or disabling or uninstalling the plugin, restores the configuration from before you turned it on (edits made while it was on are overwritten by this restore); ',
            emphasis: 'deleting the plugin directory or uninstalling offline does not restore anything, so you have to revert it manually.',
          },
        ],
        note: 'Custom presets are not affected. To turn it on, go to Settings → Ebbing Context → Behavior. This notice appears only once per browser.',
        close: 'Got it',
        closeLabel: 'Close',
      },
    }

    const INTRO_KEY = 'dsh-ebbing-context:preset-sync-intro-v1'
    const introSeen = () => {
      try {
        const store = globalThis.localStorage
        return Boolean(store && store.getItem(INTRO_KEY) === '1')
      } catch {
        return false
      }
    }
    const markIntroSeen = () => {
      try {
        const store = globalThis.localStorage
        if (store) store.setItem(INTRO_KEY, '1')
      } catch {
        /* localStorage 不可用时，本次页面会话内仍然可以关闭 */
      }
    }

    // 宿主侧把“开启失败”写回 false 后，开关会自然显示为关；这里只负责把这次
    // 回退认出来并弹窗。pending 只存时间戳、保存所基于的 revision（最多再带格式
    // 版本），不存错误文本或用户配置；成功开启时它在窗口过期后自然失效，用户手动
    // 关闭则由保存回调主动清除。只有观察到比该基线更新的 revision，才把 false
    // 当成保存之后的回退；旧时间戳或拿不到 revision 时不弹“已自动回退”的断言。
    // 另一页手动关闭时还会写一条临时关闭标记（基于哪个 revision 关闭）：它只用于
    // 压住更老基线的迟到开启成功回包，避免把用户的手动关闭误报成自动回退。
    const PRESET_SYNC_ENABLE_PENDING_KEY = 'dsh-ebbing-context:preset-sync-enable-pending-v1'
    const PRESET_SYNC_ENABLE_PENDING_VERSION = 2
    const PRESET_SYNC_ENABLE_PENDING_MS = 60 * 1000
    const PRESET_SYNC_MANUAL_CLOSE_KEY = 'dsh-ebbing-context:preset-sync-manual-close-v1'
    const PRESET_SYNC_MANUAL_CLOSE_VERSION = 1
    let presetSyncEnablePendingMemory = null
    let presetSyncEnablePendingWriteFailed = false
    const presetSyncEnablePendingListeners = new Set()
    const notifyPresetSyncEnablePending = () => {
      for (const listener of [...presetSyncEnablePendingListeners]) {
        try { listener() } catch {}
      }
    }
    const subscribePresetSyncEnablePending = (listener) => {
      if (typeof listener !== 'function') return () => {}
      presetSyncEnablePendingListeners.add(listener)
      return () => presetSyncEnablePendingListeners.delete(listener)
    }
    const pendingRecordFresh = (record, now) => Boolean(record
      && record.v === PRESET_SYNC_ENABLE_PENDING_VERSION
      && Number.isFinite(record.at) && record.at > 0
      && now - record.at >= 0 && now - record.at <= PRESET_SYNC_ENABLE_PENDING_MS)
    const readPresetSyncEnablePending = () => {
      const now = Date.now()
      try {
        const store = globalThis.localStorage
        if (store) {
          const raw = store.getItem(PRESET_SYNC_ENABLE_PENDING_KEY)
          if (raw !== null) {
            let record
            try { record = JSON.parse(raw) } catch {}
            if (pendingRecordFresh(record, now)) return record
            try { store.removeItem(PRESET_SYNC_ENABLE_PENDING_KEY) } catch {}
            presetSyncEnablePendingMemory = null
            return null
          }
          // 存储健康且键明确不存在（例如另一页手动关闭清除了它）时，不得回退到本页旧内存。
          if (!presetSyncEnablePendingWriteFailed) {
            presetSyncEnablePendingMemory = null
            return null
          }
        }
      } catch { /* 只有读取失败才使用本页内存兜底 */ }
      if (pendingRecordFresh(presetSyncEnablePendingMemory, now)) return presetSyncEnablePendingMemory
      presetSyncEnablePendingMemory = null
      return null
    }
    const readPresetSyncManualClose = () => {
      const now = Date.now()
      try {
        const store = globalThis.localStorage
        if (!store) return null
        const raw = store.getItem(PRESET_SYNC_MANUAL_CLOSE_KEY)
        if (raw === null) return null
        let record
        try { record = JSON.parse(raw) } catch {}
        if (record && record.v === PRESET_SYNC_MANUAL_CLOSE_VERSION
          && Number.isFinite(record.at) && record.at > 0
          && Number.isFinite(record.revision)
          && now - record.at >= 0 && now - record.at <= PRESET_SYNC_ENABLE_PENDING_MS) {
          return record
        }
        try { store.removeItem(PRESET_SYNC_MANUAL_CLOSE_KEY) } catch {}
      } catch {}
      return null
    }
    const markPresetSyncManualClose = (revision) => {
      if (!Number.isFinite(revision)) return
      const record = {
        v: PRESET_SYNC_MANUAL_CLOSE_VERSION,
        at: Date.now(),
        revision,
      }
      try {
        const store = globalThis.localStorage
        if (store) store.setItem(PRESET_SYNC_MANUAL_CLOSE_KEY, JSON.stringify(record))
      } catch {}
      notifyPresetSyncEnablePending()
    }
    const markPresetSyncEnablePending = (revision) => {
      const manualClose = readPresetSyncManualClose()
      if (manualClose && Number.isFinite(revision) && revision < manualClose.revision) return
      const record = {
        v: PRESET_SYNC_ENABLE_PENDING_VERSION,
        at: Date.now(),
        revision: Number.isFinite(revision) ? revision : null,
      }
      presetSyncEnablePendingMemory = record
      try {
        const store = globalThis.localStorage
        if (store) {
          store.setItem(PRESET_SYNC_ENABLE_PENDING_KEY, JSON.stringify(record))
          presetSyncEnablePendingWriteFailed = false
        }
      } catch {
        presetSyncEnablePendingWriteFailed = true
      }
      notifyPresetSyncEnablePending()
    }
    const clearPresetSyncEnablePending = () => {
      presetSyncEnablePendingMemory = null
      presetSyncEnablePendingWriteFailed = false
      try {
        const store = globalThis.localStorage
        if (store) store.removeItem(PRESET_SYNC_ENABLE_PENDING_KEY)
      } catch {}
      notifyPresetSyncEnablePending()
    }
    const shouldShowPresetSyncEnableFailure = (snapshot) => {
      const pending = readPresetSyncEnablePending()
      if (!pending) return false
      const manualClose = readPresetSyncManualClose()
      if (manualClose && Number.isFinite(pending.revision) && pending.revision < manualClose.revision) return false
      if (!(snapshot && snapshot.status === 'ready'
        && snapshot.value && snapshot.value.presetSync === false)) return false
      return Number.isFinite(pending.revision) && Number.isFinite(snapshot.revision)
        && snapshot.revision > pending.revision
    }

    const PRESET_SYNC_FAILED = {
      zh: {
        title: '开启失败，开关已回到关闭',
        subtitle: '未能确认受管官方预设的自动压缩已关闭，因此这个设置没有保持开启。',
        body: '相关日志：DSH 日志中 ebbing-context 的 preset-sync-enable-failed、preset-sync-give-up，以及同次前序诊断（如 preset-sync-unavailable、preset-sync-candidates-overflow、preset-sync-prior-uncertain）。',
        aiHint: '不想自己查的话，复制下面这段话让 AI 帮你排查并修复：',
        aiPrompt: '我的 DSH 里 Ebbing Context 的 presetSync 开启失败，开关已被自动关回。请先查看 ebbing-context 日志（通常为 $DSH_HOME/logs/ebbing-context.log；建不了目录时会退到系统临时目录的 ebbing-context.log），读取 preset-sync-enable-failed、preset-sync-give-up 及同次前序事件（如 preset-sync-unavailable、preset-sync-candidates-overflow、preset-sync-prior-uncertain），按实际 reason 排查。可能原因包括 configEditor 不可用、受管官方预设行缺失、全局 home patch 覆盖、状态文件不可读或候选溢出、权限问题。若遇到全局覆盖、候选冲突、权限或原因不明，请先说明证据并保留状态文件，不要直接删除状态或修改全局配置。确认安全后修复当前 profile，再让我重新开启 presetSync；不要改无关配置。',
        promptLabel: '排查提示词',
        copyPrompt: '复制提示词',
        copied: '已复制',
        close: '知道了',
        closeLabel: '关闭',
      },
      en: {
        title: 'Could not turn it on — the switch is back off',
        subtitle: 'The plugin could not confirm that auto-compaction in the managed official presets was disabled, so this setting did not stay on.',
        body: 'Relevant log entries: preset-sync-enable-failed or preset-sync-give-up under ebbing-context in the DSH log, plus earlier diagnostics from the same attempt (such as preset-sync-unavailable, preset-sync-candidates-overflow, or preset-sync-prior-uncertain).',
        aiHint: 'If you would rather not investigate yourself, copy this prompt to an AI assistant:',
        aiPrompt: "Ebbing Context's presetSync failed to enable in my DSH and the switch was turned back off. First read the ebbing-context log (normally $DSH_HOME/logs/ebbing-context.log; if its directory cannot be created, the log falls back to ebbing-context.log in the system temp directory), including the preset-sync-enable-failed or preset-sync-give-up entries and earlier events from the same attempt (such as preset-sync-unavailable, preset-sync-candidates-overflow, preset-sync-prior-uncertain), and diagnose from the actual reason. Possible causes include configEditor being unavailable, a missing managed official preset row, a global home-patch override, an unreadable state file or candidate overflow, and permission problems. If a global override, candidate conflict, permission issue, or unclear reason is involved, report the evidence first and preserve the state files; do not delete state or modify global configuration directly. After confirming it is safe, fix the current profile so I can enable presetSync again; do not change unrelated configuration.",
        promptLabel: 'Troubleshooting prompt',
        copyPrompt: 'Copy prompt',
        copied: 'Copied',
        close: 'Got it',
        closeLabel: 'Close',
      },
    }

    // 设置面板里的标题跟宿主语言走：中文「EC上下文设置」、英文「Ebbing Context」。
    // 只认一个判据（宿主 locale 的 active），正文与标题不会分叉；拿不到 locale 服务时退回中文。
    let localeApi = null // 用来读 active、订阅语言切换；在 apply 里从 ctx.get('locale') 取
    const activeLocale = () => {
      try {
        const snap = localeApi && typeof localeApi.getLocale === 'function' ? localeApi.getLocale() : null
        return snap && snap.active ? String(snap.active) : 'zh'
      } catch {
        return 'zh'
      }
    }
    const pageTitle = () => (activeLocale().startsWith('zh') ? TEXT.zh.title : TEXT.en.title)

    // 每一项：分组、标签、路径、类型、范围、详情（中英各一份，行为完全一致）
    const FIELDS = [
      {
        group: '配额', groupEn: 'Quota', label: 'L1 占比', labelEn: 'L1 share', path: ['budget', 'l1'], kind: 'number', step: 0.01, min: 0, max: 1,
        detail: '第一层把「原文」折成块，整层合计最多占实际输入上限的比例。0.10 表示最多占 10%。三层合计默认 0.19（10% + 6% + 3%）；调大后留给原文的空间会变小。',
        detailEn: 'The first layer folds raw text into blocks; this caps the whole layer as a share of the actual input limit. 0.10 means at most 10%. The three layers total 0.19 by default (10% + 6% + 3%); raising them leaves less room for raw text.',
      },
      {
        group: '配额', groupEn: 'Quota', label: 'L2 占比', labelEn: 'L2 share', path: ['budget', 'l2'], kind: 'number', step: 0.01, min: 0, max: 1,
        detail: '第二层把「L1 块」再折一次，整层合计最多占实际输入上限的比例。',
        detailEn: 'The second layer folds L1 blocks again; this caps the whole layer as a share of the actual input limit.',
      },
      {
        group: '配额', groupEn: 'Quota', label: 'L3 占比', labelEn: 'L3 share', path: ['budget', 'l3'], kind: 'number', step: 0.01, min: 0, max: 1,
        detail: '第三层只放关键词句，用来保住任务目标、约束和结论。整层合计最多占实际输入上限的比例。',
        detailEn: 'The third layer keeps only keywords and key sentences, preserving task goals, constraints and conclusions; this caps the whole layer as a share of the actual input limit.',
      },
      {
        group: '最小可压占比', groupEn: 'Min compress share', label: 'L1 最小可压占比', labelEn: 'L1 minimum compress share', path: ['minCompressPct', 'l1'], kind: 'number', step: 1, min: 0, max: 100,
        detail: 'L1 整层自估已用达到本层上限（实际输入上限 × budget.l1）的这个百分比才可压；低于时 L1 本步按没有可压块处理。默认 45；0 = 关闭 L1 门槛。占用达到总长线（triggerPct，默认 75%）时按 0 生效，回到线下恢复；原文区（L0）不受影响。L1 未达门槛时不算「还能压」，所以 L2 可以单独压，原级联不变。',
        detailEn: 'L1 can be compressed only when the whole layer\'s self-estimated usage reaches this percentage of its own cap (actual input limit × budget.l1); below it, L1 is treated as having no compressible blocks this step. Default 45; 0 disables the L1 threshold. When usage reaches the total line (triggerPct, default 75%), the threshold takes effect as 0 for that step and restores below the line; the raw layer (L0) is unaffected. A below-threshold L1 does not count as "still compressible", so L2 can be compressed on its own; the cascade rule is unchanged.',
      },
      {
        group: '最小可压占比', groupEn: 'Min compress share', label: 'L2 最小可压占比', labelEn: 'L2 minimum compress share', path: ['minCompressPct', 'l2'], kind: 'number', step: 1, min: 0, max: 100,
        detail: 'L2 整层自估已用达到本层上限（实际输入上限 × budget.l2）的这个百分比才可压；低于时 L2 本步按没有可压块处理。默认 45；0 = 关闭 L2 门槛。占用达到总长线（triggerPct，默认 75%）时按 0 生效，回到线下恢复；原文区（L0）不受影响。',
        detailEn: 'L2 can be compressed only when the whole layer\'s self-estimated usage reaches this percentage of its own cap (actual input limit × budget.l2); below it, L2 is treated as having no compressible blocks this step. Default 45; 0 disables the L2 threshold. When usage reaches the total line (triggerPct, default 75%), the threshold takes effect as 0 for that step and restores below the line; the raw layer (L0) is unaffected.',
      },
      {
        group: '最小可压占比', groupEn: 'Min compress share', label: 'L3 最小可压占比', labelEn: 'L3 minimum compress share', path: ['minCompressPct', 'l3'], kind: 'number', step: 1, min: 0, max: 100,
        detail: 'L3 整层自估已用达到本层上限（实际输入上限 × budget.l3）的这个百分比才可压；低于时 L3 本步按没有可压块处理。默认 45；0 = 关闭 L3 门槛。占用达到总长线（triggerPct，默认 75%）时按 0 生效，回到线下恢复；原文区（L0）不受影响。',
        detailEn: 'L3 can be compressed only when the whole layer\'s self-estimated usage reaches this percentage of its own cap (actual input limit × budget.l3); below it, L3 is treated as having no compressible blocks this step. Default 45; 0 disables the L3 threshold. When usage reaches the total line (triggerPct, default 75%), the threshold takes effect as 0 for that step and restores below the line; the raw layer (L0) is unaffected.',
      },
      {
        group: '单块上限', groupEn: 'Block limit', label: 'L1 单块上限', labelEn: 'L1 block limit', path: ['segment', 'l1'], kind: 'number', step: 100, min: 64,
        detail: '一个 L1 块正文最多多少 token（按等效 token 算：中文 1 字约 0.6、英文 1 字约 0.3）。超了这次调用会被整批拒绝，拒绝里给出实际值与上限；怎么调整由模型自己判断（换一段更小的范围再压），不要为了塞进上限删内容。',
        detailEn: 'Maximum tokens of one L1 block body (equivalent-token basis: about 0.6 per Chinese character, 0.3 per English character). If exceeded, the whole call is rejected and the rejection reports the actual value and the limit; the model decides how to adjust (compress a smaller range), and must not delete content just to fit.',
      },
      {
        group: '单块上限', groupEn: 'Block limit', label: 'L2 单块上限', labelEn: 'L2 block limit', path: ['segment', 'l2'], kind: 'number', step: 100, min: 64,
        detail: '一个 L2 块正文最多多少 token。超过同样整批拒绝，并给出实际值与上限。',
        detailEn: 'Maximum tokens of one L2 block body. Exceeding it likewise rejects the whole batch and reports the actual value and the limit.',
      },
      {
        group: '单块上限', groupEn: 'Block limit', label: 'L3 单块上限', labelEn: 'L3 block limit', path: ['segment', 'l3'], kind: 'number', step: 100, min: 64,
        detail: '一个 L3 块正文最多多少 token。压 l2 时新块追加在 L3 区末尾、旧 L3 块不动；压 l3 时整个 L3 区并成一块，旧块一起并进去——所以这一块的上限也决定了 L3 区最后一次压缩能留下多少。',
        detailEn: 'Maximum tokens of one L3 block body. Compressing l2 appends a new block at the end of the L3 region (old L3 blocks stay); compressing l3 folds the whole L3 region into one block, old blocks included — so this limit also decides how much the final L3 compaction can keep.',
      },
      {
        group: '单块上限', groupEn: 'Block limit', label: '块标题上限', labelEn: 'Block title limit', path: ['title', 'maxTokens'], kind: 'number', step: 5, min: 4,
        detail: '每个块正文首行那个标题最多多少 token。标题是模型之后认块用的，太短会认错，太长浪费。',
        detailEn: 'Maximum tokens of the title on the first line of a block. The model uses titles to recognize blocks later: too short and it misidentifies them, too long wastes tokens.',
      },
      {
        group: '提醒', groupEn: 'Reminders', label: '开启提醒', labelEn: 'Enable reminders', path: ['notice', 'enabled'], kind: 'boolean',
        detail: '主动提醒的总开关。开着时：75% 到线在当步轮内直接提醒（主/子代理都一样）；根会话的增长/区超限在轮末叫醒，子代理在每轮开头内联提醒；旧地图过期校正也会发送。提醒都附当前地图，让模型自己决定压不压——它从不替模型压缩。关掉就不发这些主动提醒（含旧地图校正），压缩本身不受影响；请求失败时的超窗提示属于故障诊断，不受这个开关影响，仍会显示。',
        detailEn: 'Master switch for proactive reminders. When on: a 75% line crossing is shown inline in the current step (root and subagent alike); root growth/quota reminders wake the model at turn end, subagent ones are inline at turn start; stale-map corrections are also sent. Every reminder carries the current map and lets the model decide — it never compresses on the model\'s behalf. Off disables these proactive reminders (including stale-map corrections); compression itself is unaffected. Request-failure overflow notices are diagnostics and still appear regardless of this switch.',
      },
      {
        group: '提醒', groupEn: 'Reminders', label: '增长提醒阈值', labelEn: 'Growth reminder threshold', path: ['notice', 'growthTokens'], kind: 'number', step: 1000, min: 0,
        detail: '到线之前的另一条路：自上次提醒后又长了这么多 token 就提醒一次，即使总量还没到线。写 0 只关掉这一条（到线与某层超出设计占比仍会提醒）。长到这个数却一层都压不动时，门槛会自动砍到一半、基线前移，再长半个门槛就重新判一次。',
        detailEn: 'A second path besides the usage line: remind once the session has grown by this many tokens since the last reminder, even before the total hits the line. 0 disables only this path (the usage line and per-layer quota still remind). If the threshold is reached but no layer can be compressed, the threshold is halved and the baseline moves forward, then another half-threshold of growth re-evaluates.',
      },
      {
        group: '提醒', groupEn: 'Reminders', label: '模型主动拒绝之后门槛重设到原额的百分比', labelEn: 'Threshold reset after the model declines (%)', path: ['notice', 'growthResetPct'], kind: 'number', step: 10, min: 0, max: 100,
        detail: '增长提醒发出去之后，模型如果决定这一轮不压（内容还没做完、或者比较重要），下一个门槛就按原额的百分之多少重设。40（默认）= 原额 65000 的话，再长 26000 才重新触发；100 = 全额重攒；0 = 门槛降到 1 token，下一轮只要再长一点就重新触发。只影响「又长了」这条触发，不影响到线提醒。增长到量但一层都压不动时走另一条路：门槛固定降到一半、基线前移，再长半个门槛重新判一次，直到某次真压得动为止。',
        detailEn: 'After a growth reminder goes out, if the model decides not to compress this turn (content unfinished or important), the next threshold is reset to this percentage of the original. 40 (default) = with an original threshold of 65000, another 26000 tokens are needed to trigger again; 100 = save the full amount again; 0 = the threshold drops to 1 token, so the next bit of growth triggers again. Only affects the "grew again" path, not the usage line. When growth has occurred but no layer can be compressed, another path applies: the threshold halves and the baseline moves forward, re-evaluated every half-threshold until a compaction actually succeeds.',
      },
      {
        group: '提醒', groupEn: 'Reminders', label: '子代理也参与', labelEn: 'Include subagents', path: ['notice', 'notifySubagents'], kind: 'boolean',
        detail: '开（默认）：子代理在每轮开头收到一次内联提醒（到线时当步提醒），不会被另开一轮叫醒。它也会碰到已压缩的表层，没有轮次标记就看不出「这块盖住了哪几轮」，压过的信息在它眼里等于丢了。关：子代理不提醒、不写轮次标记、不报红字，同时松开子代理的压缩轮首闸门（它仍可自行压缩）。请求失败时的超窗提示属于故障诊断，仍会显示，不受这个选项影响。',
        detailEn: 'On (default): a subagent is reminded inline at the start of each turn (line crossings are immediate) and is never woken as a separate turn. It also sees compressed surfaces; without turn markers it cannot tell which turns a block covers. Off: no reminders, no turn markers, no red errors for subagents, and the subagent compress start-of-turn gate is released (it can still compress on its own). Request-failure overflow notices are diagnostics and still appear regardless of this option.',
      },
      {
        group: '提醒', groupEn: 'Reminders', label: '提醒触发占比', labelEn: 'Reminder trigger share', path: ['triggerPct'], kind: 'number', step: 0.01, min: 0.1, max: 0.99,
        detail: '那条线画在哪。0.75 表示用到「实际输入上限」的 75% 开始提醒。实际输入上限 = 上下文窗口 − 输出预留，不是裸窗口大小。越过这条线时在当步内联提醒一次；之后按「到线后重复提醒步长」再提醒，掉到线下（比如压完之后）才复位。',
        detailEn: 'Where the line is drawn. 0.75 means start reminding at 75% of the actual input limit. Actual input limit = context window − output reserve, not the raw window size. It reminds inline once when crossing the line; afterwards it repeats by the "repeat reminder step after the line"; falling below the line (e.g. after compaction) resets it.',
      },
      {
        group: '提醒', groupEn: 'Reminders', label: '到线后重复提醒步长（百分点）', labelEn: 'Repeat reminder step after the line (percentage points)', path: ['lineRepeatStepPct'], kind: 'number', step: 1, min: 0, max: 100,
        detail: '首次越过提醒线仍提醒一次。之后按固定档位重复提醒：从提醒线起每这么多百分点一档（例如 75% 的提醒线、步长 5 时是 80%、85%、90%……），占用进入下一档才提醒，掉回线下复位；默认 5。0 = 关闭重复提醒（只保留首次越线提醒）。一步跨多档只发一条，下一次取当前位置之上的固定档（例如 79.9% 时下一次是 80%）。每次都是当步内联提醒并附最新完整地图，不另开压缩专用轮；提醒总开关关闭时这一路也关闭。',
        detailEn: 'The first crossing of the reminder line still reminds once. After that, repeat reminders use fixed bands anchored at the reminder line: one band per this many percentage points (for example, with a 75% line and step 5, the bands are 80%, 85%, 90%…). Usage is reminded when it enters a new band, until it falls below the line and resets; default 5. 0 disables repeat reminders (only the first crossing remains). A jump across several bands produces one reminder, and the next fixed band above the current usage is used (for example, after 79.9% the next band is 80%). Every reminder is inline in the current step with the latest full map, never a separate compaction-only turn; this path is also off when the master reminder switch is off.',
      },
      {
        group: '行为', groupEn: 'Behavior', label: '原文区留住最后几轮', labelEn: 'Raw turns kept', path: ['keepTurns'], kind: 'number', step: 1, min: 1, max: 50, integer: true,
        detail: '原文区必须留住的最后 N 轮：compress 的 l0 最多只写到「当前轮 − 1 − N」。当前轮本来就压不了；这条是给最近几轮留缓冲，免得刚压完就要按事件号取回原文。当前占用达到总长线（triggerPct，默认 75%）时，运行时临时按 0 生效（不写回配置）；占用回到线下自动恢复。',
        detailEn: 'The last N turns the raw region must keep: compress l0 can only write up to "current turn − 1 − N". The current turn can never be compressed; this buffer keeps the most recent turns intact so raw text does not have to be fetched back by event number right after a compaction. When current usage reaches the total-length line (triggerPct, default 75%), the runtime temporarily uses 0 (without writing back to config) and restores the configured value once usage drops below the line.',
      },
      {
        group: '行为', groupEn: 'Behavior', label: '自估满 100% 时压缩前剪枝', labelEn: 'Prune before compaction at 100% self-estimate', path: ['pruneFirst'], kind: 'boolean',
        detail: '默认开启。只有本插件自估的上下文总占用（系统头 + 各层 + 原文，使用地图同一把估算尺）达到实际输入上限的 100% 时，显式压缩才会在预演前调用宿主的工具结果剪枝服务，并且只剪本次要压缩区间里的旧工具结果；不剪当前轮、未选中的旧轮或摘要块。判定以执行压缩时的实时自估为准，包含本次调用参数，可能高于刚才的地图读数；等号也触发。宿主剪枝服务优先用当前 agent 预设的实例（旧宿主或取不到时回退全局），默认挖掉超过 8,192 字符单条结果的中间，原文仍在会话日志里可按事件号取回。达到 100% 前不会因这条开关改历史；若先剪后预演仍失败或中途抛错，回执会说明已剪短或可能已剪短，不能再说没有改动会话记录。关闭此开关只停本插件的主动剪枝，宿主自己的压力剪枝与溢出恢复仍可能处理上下文。',
        detailEn: 'On by default. Only when this plugin\'s self-estimated total context usage (system head + all layers + raw text, using the same estimator as the map) reaches 100% of the actual input limit does explicit compaction call the host\'s tool-result pruning service before preflight. The check uses the live self-estimate at the moment compaction executes, including this call\'s arguments, so it can exceed the map reading shown just before; equality also triggers. It prunes only old tool results inside the ranges this compression will cover; never the current turn, unselected old turns, or summary blocks. The host pruning service is taken from the current agent preset when available (falling back to the global service on older hosts or when unavailable); by default it cuts the middle of individual tool results longer than 8,192 characters, and the raw text remains retrievable by event number from the session log. Below 100% this option does not rewrite history. If preflight still fails after pruning, or pruning throws mid-way, the receipt reports what was shortened or that shortening may have occurred; it will not claim the session record was untouched. Turning this switch off stops only this plugin\'s active pruning; the host\'s own pressure pruning and overflow recovery may still handle context.',
      },
      {
        group: '行为', groupEn: 'Behavior', label: '折叠压缩调用记录', labelEn: 'Fold compaction call records', path: ['foldCallRecord'], kind: 'boolean',
        detail: '压缩成功后，把「这次调用 compress + 它的返回」一起折成一句短注（说明调过、成功了、压了什么）。摘要正文本来就已经写成顶部的块，留在调用参数里的那份是纯重复。宿主不允许改写助手消息本身，只删调用又会留下孤儿返回，所以这一对只能在下一次请求之前整体换成一句用户消息——代价是你看不到那次调用的完整返回。',
        detailEn: 'After a successful compaction, fold "this compress call + its return" into one short note (saying it was called, succeeded, and what was compressed). The summary body is already at the top as a block, so the copy in the call arguments is pure duplication. The host does not allow rewriting assistant messages, and deleting only the call would leave an orphan result, so the pair is replaced as a whole with one user message before the next request — at the cost of not seeing that call\'s full return.',
      },
      {
        group: '行为', groupEn: 'Behavior', label: '关闭受管官方预设的原生自动压缩', labelEn: 'Disable native auto-compaction in managed official presets', path: ['presetSync'], kind: 'boolean',
        detail: '默认关闭。开启后，本插件会在启动或预设重新加载时按 DSH 官方配置重建受管官方预设（0.4.1 起为「传统」与「智能体（PTC）」；0.4.0 线为「标准」「创造」「PTC」；更早或版本未知为「标准」「创造」，preset id 仍为 standard / ptc / cordis），只额外关闭它们的自动压缩（compaction-basic.auto）；这会覆盖你对这些预设的所有手改（包括 auto 以外的字段）。自定义预设不受影响；只写受管 preset 行，不碰其它 profile 行（例如 llm-*、顶层的 skill-filesystem）。如果目标行被全局 home 配置覆盖（高级用法），本功能不支持；检测到会直接跳过，不会写全局；此时关闭开关也不会自动还原，需先处理 home patch。开启前先确认，否则不要开。关闭开关、停用或卸载本插件时恢复开启本功能前受管预设的配置：原来没有覆盖时回到官方预设，原来已有覆盖时恢复原覆盖；开启期间的手改也会被这次还原覆盖。直接删除插件目录或离线卸载不会执行还原。需要宿主提供 configEditor 才能同步受管预设；没有时不会写预设行。开启未能生效时（包括缺少 configEditor、目标行缺失、home 护栏、状态文件不可读或无法确认写入），插件会尝试把开关写回关闭；本次浏览器保存后约一分钟内若观察到宿主配置确实回到关闭（revision 比保存基线新），会弹出提示并给出可复制给 AI 的简短排查提示词。启动时发现失败、宿主没有可用的配置写口或写回失败时，只留在日志里，不能保证开关显示为关。运行中安装/重载本插件后，presetSync 需重启 DSH 才生效。',
        detailEn: 'Off by default. When on, the plugin rebuilds the managed official presets from the current DSH official configuration (DSH 0.4.1+: Traditional and Agent Mode (PTC); DSH 0.4.0 line: Standard, Creator, and PTC; earlier or unknown version: Standard and Creator; preset ids remain standard / ptc / cordis) at startup or when the presets are reloaded and only additionally turns off their auto-compaction (compaction-basic.auto); this overwrites all your edits to those presets (including fields other than auto). Custom presets are unaffected; only managed preset rows are written, and other profile rows (for example `llm-*` or the top-level `skill-filesystem`) are not touched. If the target row is overridden by a global home patch (advanced setup), this feature is unsupported; when detected it skips without writing globally; while the home patch is present, turning the option off does not restore either—handle the home patch first. Confirm before enabling. Turning the option off, disabling, or uninstalling through DSH restores the configuration these managed presets had before this feature was enabled: if there was no override, they return to the official presets; if there was an override, that override is restored; edits made while it was on are also rolled back by this restore. Deleting the plugin directory or uninstalling offline cannot run the restore. Requires the host configEditor to sync managed presets; without it, no preset row is written. If enabling cannot take effect or be verified (including a missing configEditor, a missing target row, the home-patch guard, an unreadable state file, or an unconfirmed write), the plugin attempts to write the switch back to off; if it observes within about one minute after a browser save that the host configuration actually returned to off (at a revision newer than the save baseline), it shows a popup with a short, copyable prompt for asking an AI assistant to diagnose and fix it. Failures discovered at startup, or a host with no usable configuration write port or a failed write-back, stay only in the log; the switch is not guaranteed to display off. After installing/reloading the plugin at runtime, restart DSH before presetSync can take effect.',
      },
      {
        group: '行为', groupEn: 'Behavior', label: '要求可取回原文', labelEn: 'Require raw-text retrieval', path: ['requireSessionQuery'], kind: 'boolean',
        detail: '它不改变压缩本身：开或关，compress 都照常工作。它只决定「没有取回工具时要不要停用」——开着时，一旦发现没装「会话搜索」，两个工具就停用并说明原因，提醒也不再叫醒，宁可上下文大着也不做取不回的事；关掉时照常压；能不能按事件号查回来，取决于这台机器装没装会话搜索。',
        detailEn: 'Does not change compaction itself: on or off, compress works as usual. It only decides whether to disable when the retrieval tool is missing: when on, if "session search" is not installed, both tools are disabled with the reason, reminders stop, and the context is left large rather than compacting something that cannot be retrieved; when off, compaction proceeds as usual, and whether it can be looked up by event number depends on whether session search is installed on this machine.',
      },
      {
        group: '行为', groupEn: 'Behavior', label: '输出预留兜底', labelEn: 'Output reserve fallback', path: ['reservedTokens'], kind: 'number', step: 1000, min: 0,
        detail: '读不到宿主的输出预留值时，用它扣减实际输入上限。0 表示不扣。注意：宿主能给出预留值时这一项不生效。',
        detailEn: 'Used to subtract from the actual input limit when the host\'s output reserve value cannot be read. 0 means subtract nothing. Note: this has no effect when the host provides the reserve value.',
      },
    ]

    // 设置面板左侧导航的独立页要读写的命名空间 = profile 里 Loader 行的入口 id。
    // 不是包名、也不是「插件」页的 slot key（`<包名>#<行 id>`）；这条 id 写在
    // dsh.bundle.patch.yml 的 insert 行里，和插件行 id 相同。改安装方式时这里要跟着改。
    const CONFIG_NS = 'dsh-ebbing-context'

    function readPath(obj, path) {
      let cur = obj
      for (const k of path) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
        cur = cur[k]
      }
      return cur
    }

    const keyOf = (item) => item.path.join('.')

    const rowStyle = {
      display: 'flex',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: '16px',
      padding: '10px 0',
      borderTop: '1px solid color-mix(in srgb, currentColor 12%, transparent)',
    }
    const labelStyle = { fontSize: '13px', fontWeight: 600, lineHeight: '20px' }
    const detailStyle = { fontSize: '12px', opacity: 0.7, marginTop: '6px', lineHeight: '18px', maxWidth: '640px' }
    const inputStyle = {
      width: '104px',
      padding: '4px 8px',
      fontSize: '13px',
      textAlign: 'right',
      color: 'inherit',
      background: 'color-mix(in srgb, currentColor 6%, transparent)',
      border: '1px solid color-mix(in srgb, currentColor 18%, transparent)',
      borderRadius: '6px',
      outlineOffset: '2px',
    }
    const groupStyle = { fontSize: '12px', fontWeight: 600, opacity: 0.55, marginTop: '18px', marginBottom: '2px' }
    // 使用注意：常驻、不折叠、不和错误横幅抢位置——它讲的是"会让插件效果打折"的既有事实。
    const noteStyle = {
      fontSize: '12px',
      lineHeight: '19px',
      whiteSpace: 'pre-wrap',
      maxWidth: '640px',
      margin: '10px 0 4px',
      padding: '8px 10px',
      borderRadius: '6px',
      borderLeft: '3px solid color-mix(in srgb, currentColor 30%, transparent)',
      background: 'color-mix(in srgb, currentColor 5%, transparent)',
      opacity: 0.85,
    }
    const linkStyle = {
      fontSize: '12px', opacity: 0.7, background: 'none', border: 'none',
      padding: 0, marginLeft: '8px', cursor: 'pointer', color: 'inherit', textDecoration: 'underline',
    }
    const buttonStyle = (primary, disabled) => ({
      padding: '6px 16px',
      fontSize: '13px',
      fontWeight: 600,
      color: primary ? '#fff' : 'inherit',
      background: primary ? '#247bbf' : 'transparent',
      border: primary ? '1px solid #247bbf' : '1px solid color-mix(in srgb, currentColor 22%, transparent)',
      borderRadius: '8px',
      cursor: disabled ? 'not-allowed' : 'pointer',
      opacity: disabled ? 0.5 : 1,
    })
    const bannerStyle = (kind) => ({
      fontSize: '12px',
      lineHeight: '18px',
      padding: '8px 10px',
      marginBottom: '10px',
      borderRadius: '6px',
      border: '1px solid ' + (kind === 'error' ? 'color-mix(in srgb, #d33 45%, transparent)' : 'color-mix(in srgb, currentColor 18%, transparent)'),
      background: kind === 'error' ? 'color-mix(in srgb, #d33 10%, transparent)' : 'color-mix(in srgb, currentColor 5%, transparent)',
    })
    const introOverlayStyle = {
      position: 'fixed', inset: 0, zIndex: 10000, padding: '24px',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.55))',
      overscrollBehavior: 'contain',
    }
    const introCardStyle = {
      width: 'min(560px, 100%)',
      maxHeight: 'min(86vh, calc(100dvh - 24px))',
      display: 'flex', flexDirection: 'column', overflow: 'hidden',
      background: 'var(--dsw-alias-bg-layer-2, Canvas)',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      border: 0, borderRadius: 'var(--dsw-radius-panel, 16px)',
      boxShadow: 'var(--dsw-elevation-prominent, 0 24px 80px rgba(0, 0, 0, 0.38))',
      fontSize: 'var(--dsh-content-font-size, 14px)', lineHeight: '1.5',
    }
    const introHeaderStyle = { flex: '0 0 auto', padding: '22px 14px 12px 24px' }
    const introTitleRowStyle = { display: 'flex', alignItems: 'flex-start', gap: '12px' }
    const introTitleStyle = {
      flex: 1, minWidth: 0, margin: 0,
      fontSize: 'calc(var(--dsh-content-font-size, 14px) + 2px)',
      lineHeight: '24px', fontWeight: 600,
    }
    const introSubtitleStyle = {
      margin: '4px 28px 0 0',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      fontSize: 'var(--dsh-content-font-size, 14px)', lineHeight: '22px',
    }
    const introCloseStyle = {
      flex: '0 0 auto', width: '28px', height: '28px', padding: 0,
      border: 'none', borderRadius: 'var(--dsw-radius-sm, 7px)', background: 'transparent',
      color: 'var(--dsw-alias-label-secondary, currentColor)',
      fontSize: '18px', lineHeight: '28px', cursor: 'pointer',
    }
    const introScrollStyle = {
      flex: '1 1 auto', minHeight: 0, overflowY: 'auto',
      overscrollBehavior: 'contain', padding: '0 24px',
    }
    const introOptionStyle = {
      padding: '12px 14px',
      border: '0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3))',
      borderRadius: 'var(--dsw-radius-md, 8px)',
      background: 'transparent',
    }
    const introOptionHeadStyle = {
      display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px',
      marginBottom: '4px',
    }
    const introOptionNameStyle = {
      minWidth: 0, fontSize: 'var(--dsh-content-font-size, 14px)',
      lineHeight: '22px', fontWeight: 600,
    }
    const introOptionTagStyle = {
      display: 'inline-block', height: '20px', padding: '0 8px',
      color: 'var(--dsw-alias-label-secondary, CanvasText)',
      background: 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12))',
      border: '0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3))',
      borderRadius: '999px', fontSize: '12px', lineHeight: '19px',
    }
    const introOptionDescStyle = {
      color: 'var(--dsw-alias-label-secondary, currentColor)',
      fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: '20px',
    }
    const introListStyle = { margin: '14px 0 0', padding: 0, listStyle: 'none' }
    const introItemStyle = {
      display: 'flex', alignItems: 'flex-start', gap: '8px', marginBottom: '8px',
    }
    const introBulletStyle = {
      flex: '0 0 auto', width: '14px', textAlign: 'center',
      color: 'var(--dsw-alias-label-tertiary, currentColor)', lineHeight: '20px',
    }
    const introItemBodyStyle = {
      flex: 1, minWidth: 0,
      color: 'var(--dsw-alias-label-secondary, currentColor)',
      fontSize: 'var(--dsh-content-font-size, 14px)', lineHeight: '20px',
    }
    const introLeadStyle = { fontWeight: 600, color: 'var(--dsw-alias-label-primary, CanvasText)' }
    const introEmphasisStyle = { color: 'var(--dsw-alias-label-primary, CanvasText)' }
    const introNoteStyle = {
      margin: '6px 0 0',
      color: 'var(--dsw-alias-label-secondary, currentColor)',
      fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: '20px',
    }
    const introFooterStyle = {
      flex: '0 0 auto', display: 'flex', justifyContent: 'flex-end',
      padding: '14px 24px 24px',
    }
    const introPrimaryStyle = {
      minHeight: '36px', padding: '0 16px',
      fontSize: 'var(--dsh-content-font-size, 14px)', fontWeight: 600,
      color: 'var(--dsw-alias-label-primary-foreground, #fff)',
      background: 'var(--dsw-alias-button-primary-fill, #247bbf)',
      border: '1px solid transparent',
      borderRadius: 'var(--dsw-radius-md, 8px)', cursor: 'pointer',
    }
    const introPromptStyle = {
      margin: '8px 0 4px', padding: '10px 12px',
      border: '0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3))',
      borderRadius: 'var(--dsw-radius-md, 8px)',
      background: 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08))',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: '12px', lineHeight: '19px',
      whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text',
    }
    const failureCardStyle = {
      ...introCardStyle,
      width: 'min(600px, 100%)',
      boxSizing: 'border-box',
      border: '1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.26))',
    }
    const failureHeaderStyle = {
      flex: '0 0 auto', display: 'flex', alignItems: 'flex-start', gap: '12px',
      padding: '20px 18px 16px 22px',
      background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d33) 7%, transparent)',
      borderBottom: '1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24))',
    }
    const failureIconStyle = {
      flex: '0 0 auto', width: '34px', height: '34px', marginTop: '2px',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      borderRadius: '50%',
      border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d33) 30%, transparent)',
      background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d33) 12%, transparent)',
      color: 'var(--dsw-alias-state-error-primary, #b3261e)',
      fontSize: '18px', fontWeight: 700, lineHeight: 1,
    }
    const failureTitleBlockStyle = { flex: '1 1 auto', minWidth: 0 }
    const failureTitleStyle = {
      margin: 0,
      fontSize: 'calc(var(--dsh-content-font-size, 14px) + 3px)',
      lineHeight: '24px', fontWeight: 600,
      color: 'var(--dsw-alias-label-primary, CanvasText)',
    }
    const failureSubtitleStyle = {
      margin: '6px 0 0',
      color: 'var(--dsw-alias-label-secondary, CanvasText)',
      fontSize: 'var(--dsh-content-font-size, 14px)', lineHeight: '21px',
    }
    const failureCloseStyle = {
      flex: '0 0 auto', width: '30px', height: '30px', padding: 0, marginTop: '-2px',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      border: '1px solid transparent',
      borderRadius: 'var(--dsw-radius-sm, 8px)', background: 'transparent',
      color: 'var(--dsw-alias-label-tertiary, currentColor)',
      fontFamily: 'inherit', fontSize: '20px', lineHeight: 1, cursor: 'pointer',
    }
    const failureBodyStyle = {
      flex: '1 1 auto', minHeight: 0, overflowY: 'auto',
      overscrollBehavior: 'contain', padding: '16px 22px',
      display: 'flex', flexDirection: 'column', gap: '14px',
    }
    const failureNoteBoxStyle = {
      padding: '10px 12px',
      borderRadius: 'var(--dsw-radius-md, 10px)',
      border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d33) 18%, transparent)',
      borderLeft: '3px solid var(--dsw-alias-state-error-primary, #d33)',
      background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d33) 6%, transparent)',
    }
    const failureNoteStyle = {
      margin: 0,
      color: 'var(--dsw-alias-label-secondary, currentColor)',
      fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: '21px',
    }
    const failurePromptSectionStyle = {
      display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0,
    }
    const failureAiHintStyle = {
      margin: 0,
      color: 'var(--dsw-alias-label-secondary, currentColor)',
      fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: '20px', fontWeight: 500,
    }
    const failurePromptCardStyle = {
      minWidth: 0, overflow: 'hidden',
      border: '1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.28))',
      borderRadius: 'var(--dsw-radius-lg, 12px)',
      background: 'var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.07))',
    }
    const failurePromptHeadStyle = {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
      padding: '8px 10px 8px 12px',
      borderBottom: '1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.2))',
    }
    const failurePromptLabelStyle = {
      minWidth: 0,
      color: 'var(--dsw-alias-label-secondary, CanvasText)',
      fontSize: '12px', lineHeight: '18px', fontWeight: 600, letterSpacing: '0.02em',
    }
    const failureCopyStyle = {
      flex: '0 0 auto', minHeight: '28px', padding: '0 10px',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      background: 'var(--dsw-alias-bg-layer-2, Canvas)',
      border: '1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3))',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      fontFamily: 'inherit', fontSize: '12px', lineHeight: '18px', fontWeight: 600,
      cursor: 'pointer', whiteSpace: 'nowrap',
    }
    const failurePromptStyle = {
      margin: 0, padding: '12px 14px',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      fontFamily: 'var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
      fontSize: '12px', lineHeight: '19px',
      whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text',
    }
    const failureFooterStyle = {
      flex: '0 0 auto', display: 'flex', alignItems: 'center', justifyContent: 'flex-end',
      gap: '10px', padding: '14px 22px 18px',
      borderTop: '1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.22))',
    }
    const failurePrimaryStyle = { ...introPrimaryStyle, minWidth: '88px' }

    function ConfigPage(props) {
      const { view, form } = props
      const [draft, setDraft] = useState({})
      const [open, setOpen] = useState({})
      const [banner, setBanner] = useState(null)
      const [busy, setBusy] = useState(false)
      // 「宿主侧根本没起来」和「配置还在路上」在界面上长得一样，靠时间把它们分开。
      const [late, setLate] = useState(false)
      // 宿主语言切换时重画标题（「插件」页那一份没有 locale 注入，只能自己订阅）。
      const [, bumpLocale] = useState(0)
      useEffect(() => {
        if (!localeApi || typeof localeApi.subscribe !== 'function') return undefined
        return localeApi.subscribe(() => bumpLocale((n) => n + 1))
      }, [])

      useEffect(() => {
        if (form) return undefined
        const timer = setTimeout(() => setLate(true), 4000)
        return () => clearTimeout(timer)
      }, [form])

      // 界面只显示当前语言（跟随宿主 locale），不再中英同屏。
      // 字段的 label/detailEn、TEXT.zh/TEXT.en 仍然两套都保留——改文案时两边都要改。
      const zh = activeLocale().startsWith('zh')
      const T = zh ? TEXT.zh : TEXT.en

      const st = (form && form.state) || {}
      const revision = st.revision

      useEffect(() => { setDraft({}); setBanner(null) }, [revision])

      if (view !== 'page') return null
      // form 由「插件」面板的宿主侧拼出来（{ state, mutate }），插件条目还没进配置目录时它是 undefined：
      // 那是"还没读到"，不是"没有配置项"，别骗用户说没声明。
      if (!form) {
        return h('div', { style: { fontSize: '13px', opacity: 0.7, lineHeight: 1.6 } },
          late ? T.late : T.loading)
      }
      if (st.status === 'loading') {
        return h('div', { style: { fontSize: '13px', opacity: 0.7 } }, T.loading)
      }
      if (st.status === 'unavailable') {
        return h('div', { style: { fontSize: '13px', opacity: 0.7 } }, T.unavailable)
      }

      const value = st.value || {}
      const readonly = st.writable === false

      function effective(item) {
        const k = keyOf(item)
        if (Object.prototype.hasOwnProperty.call(draft, k)) return draft[k]
        return readPath(value, item.path)
      }

      function setField(item, next) {
        setBanner(null)
        setDraft((prev) => ({ ...prev, [keyOf(item)]: next }))
      }

      const changed = FIELDS.filter((item) => {
        const k = keyOf(item)
        if (!Object.prototype.hasOwnProperty.call(draft, k)) return false
        const now = readPath(value, item.path)
        // 数字按数值比，不按字符串比：把 0.1 写成 0.10 / 00.1 / 1e-1 提交的还是同一个数，
        // 不该算成"改了一项"。字符串比较只留给空值与非数字种类。
        if (item.kind === 'number') {
          if (now === undefined || now === null) return draft[k] !== ''
          const num = Number(draft[k])
          if (draft[k] === '' || !Number.isFinite(num)) return true
          return num !== Number(now)
        }
        if (now === undefined) return draft[k] !== ''
        return String(draft[k]) !== String(now)
      })

      async function save() {
        if (busy || readonly) return
        if (changed.length === 0) { setBanner({ kind: 'ok', zh: TEXT.zh.nothing, en: TEXT.en.nothing }); return }

        const bad = []
        const ops = []
        for (const item of changed) {
          const raw = draft[keyOf(item)]
          if (item.kind === 'boolean') {
            ops.push({ op: 'set', path: item.path, value: raw === true })
            continue
          }
          const num = Number(raw)
          if (raw === '' || !Number.isFinite(num)) {
            bad.push({ zh: item.label + '（不是数字）', en: item.labelEn + ' (not a number)' })
            continue
          }
          if (item.min !== undefined && num < item.min) {
            bad.push({ zh: item.label + '（不能小于 ' + item.min + '）', en: item.labelEn + ' (must be ≥ ' + item.min + ')' })
            continue
          }
          if (item.max !== undefined && num > item.max) {
            bad.push({ zh: item.label + '（不能大于 ' + item.max + '）', en: item.labelEn + ' (must be ≤ ' + item.max + ')' })
            continue
          }
          if (item.integer && !Number.isInteger(num)) {
            bad.push({ zh: item.label + '（必须是整数）', en: item.labelEn + ' (must be an integer)' })
            continue
          }
          ops.push({ op: 'set', path: item.path, value: num })
        }

        if (bad.length > 0) {
          setBanner({
            kind: 'error',
            zh: TEXT.zh.invalid + bad.map((b) => b.zh).join('；'),
            en: TEXT.en.invalid + bad.map((b) => b.en).join('; '),
          })
          return
        }

        setBusy(true)
        const presetSyncOp = ops.find((op) => op
          && op.path && op.path.length === 1 && op.path[0] === 'presetSync')
        // 先清再来提交关闭：宿主在 mutate 返回前就可能把新快照推给 overlay，
        // 等到 await 之后再清会把手动关闭误认成“开启失败后的回退”。
        if (presetSyncOp && presetSyncOp.value === false) {
          clearPresetSyncEnablePending()
          markPresetSyncManualClose(revision)
        }
        try {
          const ok = await form.mutate(ops, revision)
          if (ok) {
            if (presetSyncOp && presetSyncOp.value === true) markPresetSyncEnablePending(revision)
            setDraft({})
            setBanner({ kind: 'ok', zh: TEXT.zh.saved, en: TEXT.en.saved })
          } else {
            setBanner({ kind: 'error', zh: TEXT.zh.refused, en: TEXT.en.refused })
          }
        } catch (err) {
          const msg = err && err.message ? err.message : String(err)
          setBanner({ kind: 'error', zh: TEXT.zh.failed + msg, en: TEXT.en.failed + msg })
        } finally {
          setBusy(false)
        }
      }

      const control = (item) => {
        const v = effective(item)
        const accessibleName = zh ? item.label : item.labelEn
        if (item.kind === 'boolean') {
          return h('input', {
            type: 'checkbox',
            'aria-label': accessibleName,
            checked: v === true,
            disabled: readonly || busy,
            onChange: (e) => setField(item, e.target.checked),
            style: { width: '16px', height: '16px', marginTop: '2px', cursor: readonly ? 'not-allowed' : 'pointer' },
          })
        }
        return h('input', {
          type: 'number',
          'aria-label': accessibleName,
          value: v === undefined ? '' : String(v),
          disabled: readonly || busy,
          step: item.step,
          min: item.min,
          max: item.max,
          onChange: (e) => setField(item, e.target.value),
          style: inputStyle,
        })
      }

      const groups = []
      for (const item of FIELDS) {
        if (groups.length === 0 || groups[groups.length - 1].name !== item.group) {
          groups.push({ name: item.group, nameEn: item.groupEn, items: [] })
        }
        groups[groups.length - 1].items.push(item)
      }

      return h('div', { style: { fontSize: '13px', color: 'inherit' } },
        h('div', { style: { fontSize: '14px', fontWeight: 600 } }, pageTitle()),
        h('div', { style: { ...detailStyle, marginTop: '2px', marginBottom: '8px' } },
          readonly ? T.readonly : T.hint),
        h('div', { style: noteStyle }, T.note),
        banner ? h('div', { style: bannerStyle(banner.kind) }, zh ? banner.zh : banner.en) : null,
        groups.map((g) => h('div', { key: g.name },
          h('div', { style: groupStyle }, zh ? g.name : g.nameEn),
          g.items.map((item) => {
            const k = keyOf(item)
            const detailId = 'ec-detail-' + k.replace(/[^A-Za-z0-9_-]/g, '-')
            return h('div', { key: k },
              h('div', { style: rowStyle },
                h('div', null,
                  h('span', { style: labelStyle }, zh ? item.label : item.labelEn),
                  h('button', {
                    type: 'button',
                    style: linkStyle,
                    'aria-expanded': open[k] === true,
                    'aria-controls': detailId,
                    onClick: () => setOpen((prev) => ({ ...prev, [k]: !prev[k] })),
                  }, open[k] ? T.hide : T.detail),
                  h('div', { id: detailId, hidden: open[k] !== true, style: detailStyle }, zh ? item.detail : item.detailEn),
                ),
                control(item),
              ),
            )
          }),
        )),
        h('div', { style: { display: 'flex', gap: '10px', marginTop: '18px', paddingTop: '14px', borderTop: '1px solid color-mix(in srgb, currentColor 12%, transparent)' } },
          h('button', {
            type: 'button',
            style: buttonStyle(true, readonly || busy),
            disabled: readonly || busy,
            onClick: save,
          }, busy ? T.saving : T.save),
          h('button', {
            type: 'button',
            style: buttonStyle(false, readonly || busy || changed.length === 0),
            disabled: readonly || busy || changed.length === 0,
            onClick: () => { setDraft({}); setBanner(null) },
          }, T.discard),
          h('span', { style: { fontSize: '12px', opacity: 0.6, alignSelf: 'center' } },
            changed.length > 0 ? (zh ? '待保存 ' + changed.length + ' 项' : changed.length + ' unsaved') : ''),
        ),
      )
    }

    return {
      // 只硬依赖 slots（两个入口都靠它）；configForms / locale 用 ctx.inject 等宿主提供后再接：
      // 缺失时降级——插件行配置页照常工作、设置页不出现、标题退回中文，
      // 不会因为新服务缺失让整个 client 半侧不激活（配置页凭空消失）。
      // 假设宿主 cordis 4 的 ctx.inject 存在（本插件最低宿主即 4；该方法缺失时 apply 会抛）。
      inject: ['slots'],
      apply(ctx) {
        // 每次 apply 都先复位：插件被重载/停用后不能留着上一份宿主 runtime 的引用。
        localeApi = null

        // 标题跟宿主语言走；只读 active，不注册词典（标题和正文用同一个判据）。
        // 用 ctx.inject 而不是 ctx.get：服务如果比本插件晚就位，回调会等它出现再跑。
        ctx.inject(['locale'], (scope) => {
          scope.effect(() => {
            localeApi = scope.locale && typeof scope.locale.getLocale === 'function' ? scope.locale : null
            return () => { localeApi = null }
          }, 'ebbing-context: locale')
        })

        // 「内置插件」→ 本插件 → 配置：保留。和设置面板里的页编辑同一份配置。
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-ebbing-context#dsh-ebbing-context',
        }, ConfigPage))

        // 设置弹窗左侧导航里的独立页（和「通知提醒」同一层）。不能往别的插件注册的页里塞行：
        // settings.section 的 ownerProps 只有 close，dsh-notify-me 的页也没有留子槽；
        // 所以自己占一项，数据走 configForms.get(入口 id) 的共享读写队列。
        // 同时等 configForms 与 locale：设置页第一次渲染就要拿到正确语言（宿主 locale 的 apply
        // 是 async、可能晚于本插件；缺一个就整页不挂，不拿中文顶替）。行页不受影响。
        // whileServed：宿主没把这条命名空间发出来时（例如插件被停用）页面不出现，
        // 不会留一个点开就报「读不到配置」的空页。
        ctx.inject(['configForms', 'locale'], (scope) => {
          const forms = scope.configForms
          if (!forms || typeof forms.get !== 'function' || typeof forms.whileServed !== 'function') return
          localeApi = scope.locale && typeof scope.locale.getLocale === 'function' ? scope.locale : null
          const formController = forms.get(CONFIG_NS)

          function PresetSyncIntro() {
            const [snap, setSnap] = useState(() => formController.getSnapshot())
            const [seen, setSeen] = useState(introSeen)
            const dialogRef = useRef(null)
            const dismiss = () => { markIntroSeen(); setSeen(true) }
            useEffect(() => {
              const update = () => setSnap(formController.getSnapshot())
              update()
              return formController.subscribe(update)
            }, [])
            const st = snap || { status: 'loading' }
            const enabled = st.status === 'ready' && st.value && st.value.presetSync === true
            const visible = st.status === 'ready' && st.writable !== false && !enabled && !seen
            useEffect(() => {
              if (enabled && !seen) dismiss()
            }, [enabled, seen])
            // 真模态：Escape/Tab 在 document capture 阶段处理，焦点不在卡片里也能拉回；
            // 打开期间锁背景滚动，关闭时恢复。宿主自己的 Escape 处理会被 capture 拦下。
            useEffect(() => {
              if (!visible || typeof document === 'undefined') return undefined
              const root = document.documentElement
              const previousOverflow = root.style.overflow
              const previousFocus = document.activeElement
              root.style.overflow = 'hidden'
              const onKey = (event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  dismiss()
                  return
                }
                if (event.key !== 'Tab') return
                const dialog = dialogRef.current
                if (!dialog) return
                const nodes = dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
                if (!nodes.length) return
                const first = nodes[0]
                const last = nodes[nodes.length - 1]
                const active = document.activeElement
                if (!dialog.contains(active)) {
                  event.preventDefault()
                  ;(event.shiftKey ? last : first).focus()
                  return
                }
                if (event.shiftKey && active === first) {
                  event.preventDefault()
                  last.focus()
                } else if (!event.shiftKey && active === last) {
                  event.preventDefault()
                  first.focus()
                }
              }
              document.addEventListener('keydown', onKey, true)
              return () => {
                document.removeEventListener('keydown', onKey, true)
                root.style.overflow = previousOverflow
                if (previousFocus && typeof previousFocus.focus === 'function' && document.contains(previousFocus)) {
                  previousFocus.focus()
                }
              }
            }, [visible])
            if (!visible) return null
            const t = activeLocale().startsWith('zh') ? INTRO.zh : INTRO.en
            return h('div', {
              style: introOverlayStyle,
              onClick: (event) => { if (event.target === event.currentTarget) dismiss() },
            },
            h('div', {
              id: 'ebbing-context-intro-dialog',
              ref: dialogRef,
              style: introCardStyle,
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'ebbing-context-intro-title',
              'aria-describedby': 'ebbing-context-intro-subtitle ebbing-context-intro-option',
            },
            h('div', { style: introHeaderStyle },
              h('div', { style: introTitleRowStyle },
                h('h2', { style: introTitleStyle, id: 'ebbing-context-intro-title' }, t.title),
                h('button', {
                  type: 'button',
                  style: introCloseStyle,
                  'aria-label': t.closeLabel,
                  onClick: dismiss,
                }, '×'),
              ),
              h('p', { style: introSubtitleStyle, id: 'ebbing-context-intro-subtitle' }, t.subtitle),
            ),
            h('div', { style: introScrollStyle },
              h('div', { style: introOptionStyle, id: 'ebbing-context-intro-option' },
                h('div', { style: introOptionHeadStyle },
                  h('h3', { style: introOptionNameStyle }, t.optionName),
                  h('span', { style: introOptionTagStyle }, t.optionTag),
                ),
                h('div', { style: introOptionDescStyle }, t.optionDesc),
              ),
              h('ul', { style: introListStyle },
                ...t.items.map((item, index) => h('li', { key: index, style: introItemStyle },
                  h('span', { style: introBulletStyle, 'aria-hidden': 'true' }, '•'),
                  h('span', { style: introItemBodyStyle },
                    h('strong', { style: introLeadStyle }, item.lead),
                    item.text,
                    item.emphasis ? h('span', { style: introEmphasisStyle }, item.emphasis) : null,
                  ),
                )),
              ),
              h('p', { style: introNoteStyle }, t.note),
            ),
            h('div', { style: introFooterStyle },
              h('button', {
                type: 'button',
                style: introPrimaryStyle,
                autoFocus: true,
                onClick: dismiss,
              }, t.close),
            )),
            )
          }

          // 首次安装/首次打开时弹一次；用户已开启或点过「知道了」后不再出现。
          // 只用 localStorage 记「看过」，不把 UI 状态写进宿主配置。
          scope.effect(() => scope.slots.inject('shell.overlay', () => scope.slots.register({
            name: 'shell.overlay',
            id: 'ebbing-context-preset-sync-intro',
            order: 95,
          }, PresetSyncIntro)), 'ebbing-context: preset sync intro')

          function PresetSyncFailedNotice() {
            const [failure, setFailure] = useState(
              () => shouldShowPresetSyncEnableFailure(formController.getSnapshot()),
            )
            const [copied, setCopied] = useState(false)
            const dialogRef = useRef(null)
            const promptRef = useRef(null)
            const copyTimerRef = useRef(null)
            const copySessionRef = useRef(0)
            useEffect(() => {
              const check = () => {
                if (!shouldShowPresetSyncEnableFailure(formController.getSnapshot())) return
                clearPresetSyncEnablePending()
                setFailure(true)
              }
              check()
              const unsubscribeForm = formController.subscribe(check)
              const unsubscribePending = subscribePresetSyncEnablePending(check)
              const win = typeof window !== 'undefined' ? window : null
              const onStorage = (event) => {
                if (!event || event.key === PRESET_SYNC_ENABLE_PENDING_KEY) check()
              }
              if (win && typeof win.addEventListener === 'function') win.addEventListener('storage', onStorage)
              return () => {
                unsubscribeForm()
                unsubscribePending()
                if (win && typeof win.removeEventListener === 'function') win.removeEventListener('storage', onStorage)
              }
            }, [])
            useEffect(() => {
              if (!failure || typeof document === 'undefined') return undefined
              const root = document.documentElement
              const previousOverflow = root.style.overflow
              const previousFocus = document.activeElement
              root.style.overflow = 'hidden'
              const onKey = (event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setFailure(false)
                  return
                }
                if (event.key !== 'Tab') return
                const dialog = dialogRef.current
                if (!dialog) return
                const nodes = dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
                if (!nodes.length) return
                const first = nodes[0]
                const last = nodes[nodes.length - 1]
                const active = document.activeElement
                if (!dialog.contains(active)) {
                  event.preventDefault()
                  ;(event.shiftKey ? last : first).focus()
                  return
                }
                if (event.shiftKey && active === first) {
                  event.preventDefault()
                  last.focus()
                } else if (!event.shiftKey && active === last) {
                  event.preventDefault()
                  first.focus()
                }
              }
              document.addEventListener('keydown', onKey, true)
              return () => {
                document.removeEventListener('keydown', onKey, true)
                root.style.overflow = previousOverflow
                if (previousFocus && typeof previousFocus.focus === 'function' && document.contains(previousFocus)) {
                  previousFocus.focus()
                }
              }
            }, [failure])
            useEffect(() => {
              copySessionRef.current += 1
              if (copyTimerRef.current) {
                clearTimeout(copyTimerRef.current)
                copyTimerRef.current = null
              }
              setCopied(false)
              return () => {
                copySessionRef.current += 1
                if (copyTimerRef.current) {
                  clearTimeout(copyTimerRef.current)
                  copyTimerRef.current = null
                }
              }
            }, [failure])
            if (!failure) return null
            const t = activeLocale().startsWith('zh') ? PRESET_SYNC_FAILED.zh : PRESET_SYNC_FAILED.en
            const copyPrompt = () => {
              const session = copySessionRef.current
              const selectPromptText = () => {
                if (session !== copySessionRef.current) return
                const pre = promptRef.current
                if (!pre || typeof window === 'undefined' || typeof document === 'undefined') return
                try {
                  const selection = window.getSelection()
                  if (!selection) return
                  const range = document.createRange()
                  range.selectNodeContents(pre)
                  selection.removeAllRanges()
                  selection.addRange(range)
                } catch {}
              }
              const markCopied = () => {
                if (session !== copySessionRef.current) return
                setCopied(true)
                if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
                copyTimerRef.current = setTimeout(() => {
                  if (session !== copySessionRef.current) return
                  copyTimerRef.current = null
                  setCopied(false)
                }, 1800)
              }
              try {
                const clipboard = typeof navigator !== 'undefined' && navigator.clipboard
                if (clipboard && typeof clipboard.writeText === 'function') {
                  const pending = clipboard.writeText(t.aiPrompt)
                  if (pending && typeof pending.then === 'function') {
                    pending.then(markCopied, selectPromptText)
                    return
                  }
                  markCopied()
                  return
                }
              } catch {}
              selectPromptText()
            }
            return h('div', {
              style: introOverlayStyle,
              onClick: (event) => { if (event.target === event.currentTarget) setFailure(false) },
            },
            h('div', {
              id: 'ebbing-context-preset-sync-failed-dialog',
              ref: dialogRef,
              style: failureCardStyle,
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'ebbing-context-preset-sync-failed-title',
              'aria-describedby': 'ebbing-context-preset-sync-failed-subtitle ebbing-context-preset-sync-failed-body ebbing-context-preset-sync-failed-prompt',
            },
            h('div', { style: failureHeaderStyle },
              h('span', { style: failureIconStyle, 'aria-hidden': 'true' }, '!'),
              h('div', { style: failureTitleBlockStyle },
                h('h2', {
                  style: failureTitleStyle,
                  id: 'ebbing-context-preset-sync-failed-title',
                }, t.title),
                h('p', {
                  style: failureSubtitleStyle,
                  id: 'ebbing-context-preset-sync-failed-subtitle',
                }, t.subtitle),
              ),
              h('button', {
                type: 'button',
                style: failureCloseStyle,
                'aria-label': t.closeLabel,
                onClick: () => setFailure(false),
              }, '×'),
            ),
            h('div', { style: failureBodyStyle },
              h('div', { style: failureNoteBoxStyle },
                h('p', {
                  style: failureNoteStyle,
                  id: 'ebbing-context-preset-sync-failed-body',
                }, t.body),
              ),
              h('div', { style: failurePromptSectionStyle },
                h('p', {
                  style: failureAiHintStyle,
                }, t.aiHint),
                h('div', { style: failurePromptCardStyle },
                  h('div', { style: failurePromptHeadStyle },
                    h('span', { style: failurePromptLabelStyle }, t.promptLabel),
                    h('button', {
                      type: 'button',
                      style: failureCopyStyle,
                      'aria-live': 'polite',
                      onClick: copyPrompt,
                    }, copied ? t.copied : t.copyPrompt),
                  ),
                  h('pre', {
                    ref: promptRef,
                    style: failurePromptStyle,
                    id: 'ebbing-context-preset-sync-failed-prompt',
                  }, t.aiPrompt),
                ),
              ),
            ),
            h('div', { style: failureFooterStyle },
              h('button', {
                type: 'button',
                style: failurePrimaryStyle,
                autoFocus: true,
                onClick: () => setFailure(false),
              }, t.close),
            ),
            ))
          }

          scope.effect(() => scope.slots.inject('shell.overlay', () => scope.slots.register({
            name: 'shell.overlay',
            id: 'ebbing-context-preset-sync-failed',
            order: 96,
          }, PresetSyncFailedNotice)), 'ebbing-context: preset sync failed notice')

          function SettingsPage() {
            const [snap, setSnap] = useState(() => formController.getSnapshot())
            useEffect(() => {
              const update = () => setSnap(formController.getSnapshot())
              update()
              return formController.subscribe(update)
            }, [])
            const st = snap || { status: 'loading' }
            const status = st.status === 'ready' || st.status === 'unavailable' ? st.status : 'loading'
            // ConfigPage 认的 form 形状和「插件」页给的一样：{ state, mutate }。
            // 直接接共享表单的 snapshot 与写队列，两个入口的保存语义完全一致。
            // useMemo：snapshot 没变时保持 form 引用稳定，ConfigPage 的 [form] effect 不会每轮重跑。
            const pageForm = useMemo(() => ({
              state: { status, value: st.value, revision: st.revision, writable: st.writable },
              mutate: (ops, revision) => formController.mutate(ops, revision),
            }), [status, st.value, st.revision, st.writable])
            return h(ConfigPage, { view: 'page', form: pageForm })
          }

          scope.effect(() => forms.whileServed([CONFIG_NS], () => scope.slots.inject('settings.section', () => scope.slots.register({
            name: 'settings.section',
            id: 'ebbing-context',
            order: 46, // 两个第三方页都是 45（通知提醒 dsh-notify-me / 归档会话 archive-manager，后者被它自己的开关挡着才不显示）；46 排在它们之后、MCP 连接器（80）之前
            label: () => pageTitle(),
          }, SettingsPage))), 'ebbing-context: settings page')
        })
      },
    }
  },
})
