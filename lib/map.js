// 地图：给模型看当前表层的结构与占用。压缩前必调。
// 原则：地图只给模型自己算不出来的东西（位置、配额、结构），不给正文内容。

import { MIN_L0_COST, costOfMessage, costOfTurns, layerBudgetOf, minimumCompressibleCost, minCompressState, productFloor, worthCompressing, l0CostOf, lastCompressibleTurn, readZones, writableTurns, zoneRangeCost, keepTurnsState, formatThresholdPct } from './blocks.js'
import { readInputBudget } from './host/index.js'
import { estimateTokens, messageTokens } from './tokens.js'
import { makeLogger } from './log.js'

// 地图自己拿一个写日志的入口：renderMap 可能在 apply() 的作用域之外被调用，
// 拿不到那边的 log（scope 测试会拦这种写法）。延迟到第一次渲染地图时再建，
// 免得"只是 import 了地图"就顺手解析日志路径。
let mapLog = null
function logger() {
  if (!mapLog) mapLog = makeLogger('ebbing-context')
  return mapLog
}

const ZONE_LABEL = { l3: 'L3', l2: 'L2', l1: 'L1', l0: '原文' }

export function renderMap(ctx, agent, config, usage = null, subagent = false, precomputedZones = null, scene = null, compact = false) {
  const session = ctx.sessions.get(agent.id)
  if (!session) return { text: '拿不到当前会话。' }

  const zones = precomputedZones || readZones(ctx, session, agent, logger())
  // 分母与提醒线必须是同一个数（口径一致）：调用方已经算好了就照用，
  // 不要在这里用另一套实现重新推一遍——两处一旦漂移，地图和提醒会互相打架。
  const window = (usage && typeof usage.budget === 'number') ? usage.budget : readInputBudget(ctx, session, config)
  const prices = ownPrices(zones)

  const used = { l3: 0, l2: 0, l1: 0, l0: 0 }
  for (const name of ['l3', 'l2', 'l1']) {
    for (const b of zones.zones[name]) used[name] += prices.get(b.seq) || 0
  }
  for (const n of zones.zones.l0) used.l0 += prices.get(n.seq) || 0
  const total = selfUsageOf(zones, prices)
  const pct = window ? Math.round((total / window) * 1000) / 10 : null
  const minStates = {
    l1: minCompressState(zones, 'l1', config, usage, window),
    l2: minCompressState(zones, 'l2', config, usage, window),
    l3: minCompressState(zones, 'l3', config, usage, window),
  }

  const lines = []
  // 总量并排报两个数：宿主的账单口径（上次请求真实用量 + 之后的估算增量，和提醒线同源）
  // 与插件自估（分层占比的来源）。压完那一刻宿主的数还带过渡估算，用户会看到两个数差得远，
  // 所以不再只报一个——两个口径同时摆出来，谁都能互相核对。
  if (usage && typeof usage.used === 'number') {
    // Number.isFinite 一并挡掉 null / undefined / NaN / Infinity——守卫写 `!= null` 的话
    // 合成的 NaN、Infinity 会渲染成「（NaN%）」；生产路径出不了这些值，但展示层不该有洞。
    const hostPct = Number.isFinite(usage.ratio) ? Math.round(usage.ratio * 1000) / 10 : null
    // 「实际输入上限」不是裸窗口（2026-11-12 改名）：它是窗口减输出预留后的值；
    // 能拿到两个分量时把算式写出来——但只有 budget 真的等于窗口−预留时才写等式，
    // 否则（触发了 10% 地板）要明说“已按地板”，不能摆一个算不平的公式。
    let limitDetail = ''
    if (Number.isFinite(usage.window) && Number.isFinite(usage.reserve)) {
      const rawBudget = usage.window - usage.reserve
      limitDetail = window === rawBudget
        ? `= 窗口 ${fmt(usage.window)} − 输出预留 ${fmt(usage.reserve)}`
        : `已按窗口 ${fmt(usage.window)} 的 10% 取地板`
    }
    const selfPart = pct === null ? `自估 ${fmt(total)}` : `自估 ${fmt(total)}（${pct}%）`
    // 先写分母的来源（616,000 = 窗口 − 输出预留），再写当前占分母多少。
    // 旧顺序是「23.7%；= 窗口 …」，读起来像算式在修饰百分比；用户 2026-11-21 指出看不懂。
    const inside = [limitDetail, hostPct != null ? `当前占 ${hostPct}%` : ''].filter(Boolean).join('；')
    const limitPart = `实际输入上限 ${fmt(window)}${inside ? `（${inside}）` : ''}`
    lines.push(`上下文 ${fmt(usage.used)} token（宿主口径）/ ${selfPart}${window ? ` / ${limitPart}` : ''}`)
    // 成功回执只需要一行占用概况；完整地图在这里提前收住，避免把「可压位置」
    // 又当菜单递给模型。普通地图路径不受影响。
    if (compact) return { text: lines.join('\n'), zones }
    lines.push('下面是分层占用，用插件自估（中文 1 字≈0.6 token、英文 1 字≈0.3 token，按真实用量校准）')
  } else {
    lines.push(`上下文 ${fmt(total)} token（插件自估口径；取不到宿主账单时才会走到这里）${window ? ` / 实际输入上限 ${fmt(window)}（${pct}%）` : ''}`)
    if (compact) return { text: lines.join('\n'), zones }
  }
  lines.push('层序：l3 最深 ← l2 ← l1 ← l0 原文（最浅）；压某层时，比它浅且还能压的层要同批一起给')
  lines.push('')
  lines.push('区域   已用（占本区上限）  区上限（参考）  单块上限')
  // L 层的百分比按各自上限算：上限来自 budget.*，是这一层真正开始挤压的线。
  // 旧实现拿实际输入上限当分母，L1 用了 28% 也只显示 2.8%，读不出"这层快满了"。
  const share = (n, denom) => (denom && denom > 0
    ? `（${(Math.round((n / denom) * 1000) / 10).toFixed(1)}%）`
    : '')
  for (const name of ['l3', 'l2', 'l1']) {
    // 取整方式要和提醒判定（index.js 的 readZoneOver 用 Math.round）一致，
    // 否则同一条线在地图上显示"已超"、在提醒里却不触发，最多差 1 token。
    const cap = layerBudgetOf(config, name, window)
    const over = cap !== null && used[name] > cap ? ' ⚠已超设计容量（只影响提醒，不阻止压缩）' : ''
    lines.push(`${ZONE_LABEL[name].padEnd(6)}${(fmt(used[name]) + share(used[name], cap)).padEnd(20)}${(cap === null ? '—' : fmt(cap)).padEnd(16)}${config.segment[name]} token${over}`)
  }
  // 原文没有区上限；这里保留占实际输入上限的比例，并在表下说明这个例外。
  lines.push(`原文  ${(fmt(used.l0) + share(used.l0, window)).padEnd(20)}—               —`)
  lines.push('（L 层百分比按各自区上限；原文没有区上限，按实际输入上限。）')

  // 运行时 keepTurns：占用达到总长线（triggerPct，默认 75%）时临时按 0 生效（不写回配置）。
  // 必须在模型看可压位置之前说清楚，否则它会以为最后几轮还被保护着。
  const keepNow = keepTurnsState(config, usage)
  if (keepNow.auto && keepNow.configured > 0) {
    const linePct = Math.round(keepNow.line * 1000) / 10
    const numbers = Number.isFinite(usage.used) && Number.isFinite(usage.budget)
      ? `当前占用 ${fmt(usage.used)} token 已达到总长线 ${linePct}%（实际输入上限 ${fmt(usage.budget)}）；`
      : `已到总长线 ${linePct}%；`
    lines.push(
      `注意 keepTurns 本步按 0 生效：${numbers}配置是 ${keepNow.configured}，占用回到线下自动恢复。当前轮仍不可压。`,
    )
  }
  // 最小可压占比：低于门槛的层按没有可压块处理；到总长线时门槛运行时按 0 生效。
  // 和 keepTurns 一样只覆盖本步、不写回配置，回到线下自动恢复。
  const anyMinThreshold = ['l1', 'l2', 'l3'].some((key) => minStates[key].configured > 0)
  if (anyMinThreshold) {
    const pctText = (value) => (Math.round(value * 10) / 10).toFixed(1)
    if (keepNow.auto) {
      const linePct = Math.round(keepNow.line * 1000) / 10
      const configured = ['l1', 'l2', 'l3']
        .map((key) => `${key.toUpperCase()} ${formatThresholdPct(minStates[key].configured)}%`)
        .join(' / ')
      const numbers = Number.isFinite(usage.used) && Number.isFinite(usage.budget)
        ? `当前占用 ${fmt(usage.used)} token 已达到总长线 ${linePct}%（实际输入上限 ${fmt(usage.budget)}）；`
        : `已到总长线 ${linePct}%；`
      lines.push(
        `注意 最小可压占比本步按 0 生效：${numbers}配置为 ${configured}，占用回到线下自动恢复。原文（L0）不受这个门槛影响。`,
      )
    } else {
      const states = ['l1', 'l2', 'l3'].map((key) => {
        const state = minStates[key]
        const head = `${key.toUpperCase()} ${formatThresholdPct(state.configured)}%`
        if (state.configured === 0) return `${head}（关闭）`
        if (!state.evaluable) {
          if (state.cap === 0) return `${head}（本层预算上限为 0，无法计算占比；本步不按门槛拦截）`
          return `${head}（无法判断：取不到本层上限）`
        }
        return `${head}（本层实际 ${pctText(state.pct)}%，${state.blocked ? '未达' : '已达'}）`
      }).join('；')
      lines.push(
        `最小可压占比：${states}。低于门槛的层本步按没有可压块处理；原文（L0）不受这个门槛影响。`,
      )
    }
  }

  // 宿主的 deriveMessages() 会跳过派生为空的节点（截断的空助手回复、空注入）。
  // 这不影响压缩：插件按节点逐个投影（`blocks.js` 的 `deriveExactly`），空节点只是被跳过。
  // 但要在图上说明，否则"节点数≠消息数"看起来像 bug。
  const emptyNodes = zones.messages ? zones.nodes.length - zones.messages.length : 0
  if (emptyNodes > 0) {
    if (zones.aligned === true) {
      // 精确映射（或数量相等可按下标对齐）：空节点确实不占任何一层。
      // 节点 0 的空保护头也计入差值，但它按 sys 处理，单独说明，免得说成“区间里被跳过”。
      let emptyInLayers = 0
      if (zones.info && typeof zones.info.values === 'function') {
        for (const entry of zones.info.values()) if (entry && entry.kind === 'empty') emptyInLayers += 1
      }
      const headEmpty = Math.max(0, emptyNodes - emptyInLayers)
      const layerEmpty = Math.max(0, emptyNodes - headEmpty)
      const emptyDetail = headEmpty
        ? `其中 ${headEmpty} 个是表头节点，按保护头处理、不进任何区间` +
          (layerEmpty ? `；其余 ${layerEmpty} 个不占任何一层，区间扫到时直接跳过，不影响压缩。` : '。')
        : '它们不占任何一层，区间扫到时直接跳过，不影响压缩。'
      lines.push(
        `注意 表层 ${zones.nodes.length} 个节点里有 ${emptyNodes} 个空节点（宿主写的空消息，不产生请求内容）：` +
        emptyDetail,
      )
    } else if (!zones.ambiguous) {
      // 映射拿不到、数量不等、但还没有块：readZones 不能确认哪几个是空节点，会把它们当原文；
      // 此时不能说“会被跳过”，只能如实说按整轮边界保守判断。
      lines.push(
        `注意 表层 ${zones.nodes.length} 个节点、消息只有 ${zones.messages.length} 条：` +
        `宿主跳过了 ${emptyNodes} 个空节点，但插件这次没有可用的逐节点投影（拿不到，或与宿主派生消息的条数对不上），无法确认是哪几个，暂按原文处理；` +
        '压缩只能按整轮边界判断，to 仍照抄下面给出的轮号（那一行说不可用时以它为准）。',
      )
    }
  }

  // 块的序号按区各自从 1 起：`to` 就是这个序号，别混着用。
  const order = []
  for (const name of ['l3', 'l2', 'l1']) {
    const list = zones.zones[name]
    const ordered = name === 'l3' ? list : list.slice()
    ordered.forEach((b, i) => order.push({ ...b, zone: name, no: i + 1 }))
  }

  if (order.length) {
    // 只有"宿主压缩留下、前面没有任何内容"的检查点会进 L3（见 blocks.js）；其余外来检查点
    // 已经按原文处理，不出现在块表里（回归修复）。
    const foreign = order.filter((b) => b.foreign).length
    if (foreign) {
      lines.push(`（其中 ${foreign} 块是宿主压缩留下来的、没有我们的块头：按 L3 收纳，l3 可以把它再折一次）`)
    }
    lines.push('')
    lines.push('块（序号按区各自从 1 起，1 = 该区最老，新压出的块追加在本区末尾）')
    lines.push('序  区    覆盖轮次    token   标题')
    order.forEach((b) => {
      // `+` 表示"覆盖到 T19 之后还没封口"：不显示它，模型会以为这块只盖到 19。
      // 下界未知、上界已知：写 `轮 ?–2`，别只写 `—`（那会让模型以为这块没有轮次信息）。
      const turns = b.turns[0] === null
        ? (typeof b.turns[1] === 'number' ? `轮 ?–${b.turns[1]}${b.turnsOpen ? '+' : ''}` : '—')
        : `轮 ${b.turns[0]}–${b.turns[1]}${b.turnsOpen ? '+' : ''}`
      lines.push(`${String(b.no).padEnd(4)}${ZONE_LABEL[b.zone].padEnd(6)}${turns.padEnd(12)}${String(prices.get(b.seq) || 0).padStart(6)} token  ${b.title || '（无标题）'}`)
    })
  } else {
    lines.push('')
    lines.push('块：还没有任何压缩块。')
  }

  lines.push('')
  lines.push('可压位置（to 就从这里抄，别自己数；下面给的是可选范围，to 只写其中一个号，别照抄成区间）')
  if (zones.ambiguous) {
    lines.push(
      '这张地图只供查看：表层里有内容为空的步骤（宿主把它们跳过了），而表层上已经有压缩块，' +
        '块的位置推不出来。这一版整批拒绝压缩，免得把旧摘要再压成一份新的。别用宿主自带的压缩顶替（那会把分层拍平）'
    )
    // 下面每一行都是"可写 to 的轮号/序号"，在这个状态下它们全是假话（compress 会整批拒绝），
    // 同一张地图里既说"压不了"又说"可写 to 的轮号：T16"只会把模型骗去撞一次拒绝。直接收尾。
    return { text: lines.join('\n'), zones }
  }
  const keepTurns = keepNow.value
  const cutoff = lastCompressibleTurn(zones, keepTurns)
  // 给模型看的数字必须真能写：物理切点落在缺轮上时，可写的 to 要往回退一格（见 writableTo）。
  const writableList = writableTurns(zones, keepTurns)
  const writable = writableList.length ? writableList[writableList.length - 1] : null
  const rawTurns = zones.zones.l0
    .filter((n) => typeof n.turn === 'number' && cutoff !== null && n.turn <= cutoff)
    .map((n) => n.turn)
  const rawTurnList = Array.from(new Set(rawTurns)).sort((a, b) => a - b)
  // 只列真实还有原文、且不在 keepTurns 保护范围里的轮号：早被压进摘要块的轮在表层上已经不存在。
  const rawTurnShown = rawTurnList.slice(0, 14).map((t) => `T${t}`).join(' ')
  const rawTurnMore = rawTurnList.length > 14 ? ` …（共 ${rawTurnList.length} 个）` : ''
  const kept = keepTurns > 0 ? `、最后 ${keepTurns} 轮受保护，不在可选范围内` : ''
  const keepEatsAll = zones.turnStarts !== null && cutoff === null && keepTurns > 0
  const oldest = writableList.length ? writableList[0] : null
  // 「只写到最早那轮」是否值得压：那一轮自己太小的话，压完不会更小，compress 必拒。
  const oldestCost = oldest === null ? null : costOfTurns(zones, [oldest])
  // 整段可压原文的合计（与 compress 的收益校验同一口径）：用来陈述"这一段一共多少 token"。
  const totalL0Cost = l0CostOf(zones, keepTurns).cost
  // 缺轮不是故障，但必须说出来：不然模型只看到"最多压到 T1"却不知道为什么（设计约束）。
  const missing = (Array.isArray(zones.turnNotes) ? zones.turnNotes : [])
    .filter((n) => n && n.reason === 'missing')
    .map((n) => n.turn)
  // 原文区里混进过来历不明的压缩摘要（查不到压缩事务）：按原文算，会跟着同一段一起被压成摘要块。
  const foreignRaw = (zones.zones && Array.isArray(zones.zones.l0) ? zones.zones.l0 : []).filter((n) => n && n.foreign).length
  // 首界标之前的无主原文（回归修复）：没有轮号可归，地图必须点出来，否则模型按轮号索引
  // 会以为那段内容不存在（这些内容会被一起压进第一块）。
  const orphan = zones.orphan
  const orphanNote = orphan
    ? `（原文区最早还有 ${orphan.count} 条没有轮号的消息（事件号 ${orphan.firstSeq === orphan.lastSeq ? String(orphan.firstSeq) : `${orphan.firstSeq}–${orphan.lastSeq}`}）——最早的轮次记录丢了；这些内容会被一起压进第一块，块头会标"T?–"）`
    : ''
  const foreignRawNote = foreignRaw
    ? `（原文区里有 ${foreignRaw} 段来历不明的压缩摘要，已按普通原文算：它没有可核对的边界，会跟着同一段一起压进摘要块）`
    : ''
  // 可写区间内、却又写不得的轮号（缺轮）：单独列出来，别让模型照着主句的区间照抄（回归修复）。
  const missingInRange = missing
    .filter((t) => typeof t === 'number' && oldest !== null && t >= oldest && t <= cutoff)
    .sort((a, b) => a - b)
  const missingNote = missing.length
    ? `（轮次记录里缺了${missing.length > 2 ? `第 ${missing[0]} 轮等 ${missing.length} 个轮次` : `第 ${missing.join('、')} 轮`}；它没有自己的边界，压到它前一轮时会把它的内容一起压进块里——标签会粗一档，切点仍然是真边界）`
    : ''
  const l0Base = zones.outlineFault
    ? '暂不可用：轮次大纲损坏（乱序），判不准每一轮到哪儿结束。l1 / l2 的 to 不受影响'
    : zones.turnStarts === null
    ? '暂不可用：拿不到轮号（宿主的轮次大纲投影没挂载）。这不是"没有原文"，是这一版判不了轮的边界'
    : keepEatsAll
      ? `暂不可用：keepTurns=${keepTurns} 把现有轮次全保住了（当前才第 ${zones.currentTurn ?? '?'} 轮），可压范围是空的；当前轮本身永远不可压；等新的轮次出现、保护范围前移后才可能出现可压区间；要立刻腾空间只能由用户决定是否用宿主压缩（宿主压缩会把分层拍平）`
      : writableList.length
          ? (worthCompressing(zones, 'l0', keepTurns, config)
            ? `可写 to 的轮号：${writableList.map((t) => `T${t}`).join('、')}（原文区最老的是 T${oldest}，当前第 ${zones.currentTurn ?? '?'} 轮${kept}；写哪个号就压到哪个号，to 只写一个号、别写成区间；只压已经收尾、结果已落地的内容；但正在推进任务需要的重要内容，即便自身已经闭环，也需要留下）；` +
              `落在表层上的轮：${rawTurnShown}${rawTurnMore}。` +
              (missingInRange.length
                ? `缺的轮号 ${missingInRange.map((t) => `T${t}`).join('、')} 写不得——它们没有 ` +
                  'turn/start，边界不可知，写了必被拒；写到缺轮前一轮时会把它们的内容一起带走（块头会标 +）。'
                : '') +
              (writableList.length > 1
                ? (Number.isFinite(oldestCost) && oldestCost < MIN_L0_COST
                  // 只给两端的事实：最早那一轮自己压不动，是因为它连块头开销都盖不住。
                  // 不写"该并到哪一轮"——那等于替模型选区间（SPEC §6：只陈述事实）。
                  ? `最早那一轮（T${oldest}）单独是 ${oldestCost} token（${MIN_L0_COST} 是整段的叫醒门槛，不管单轮；能不能压要看地板 ${productFloor('l0', config)}）；写到上限 T${writable} 的后果是将压完整段（合计 ${Number.isFinite(totalL0Cost) ? totalL0Cost : '?'} token），细节只留在摘要里`
                  : `T${oldest} 单独是 ${oldestCost} token；写到上限 T${writable} 的后果是将压完整段（合计 ${Number.isFinite(totalL0Cost) ? totalL0Cost : '?'} token），细节只留在摘要里`)
                : `只写 T${oldest}：被压 ${oldestCost === null ? '?' : oldestCost} token`)
            // 压完必须比被压内容小（§4.7）：剩下这一小段连块头开销都盖不住时，
            // 地图先说"压不了"，别把模型叫来压一次然后被拒（口径一致）。
            : (Number.isFinite(l0CostOf(zones, keepTurns).cost)
              ? `未列入提醒范围：可压的原文合计低于叫醒门槛（${MIN_L0_COST} token）。这是"值不值得叫醒"的门槛，不是压不动的硬边界（地板是 ${productFloor('l0', config)}）；这么短的段落压完通常省不了多少`
              : `暂不可用：可压原文的成本量不出来（拿不到逐节点映射），别按'等它再长'理解；真的要压的时候会自己再判一次`))
          : `暂不可用：没有可压的原文（当前是第 ${zones.currentTurn ?? '?'} 轮${kept}）`
  // orphanNote 必须无条件带上：无主原文最常见的情形恰恰是"算不出可压轮次"那几条分支，
  // 只在可压分支里说，等于最需要说的时候不说（回归修复）。
  lines.push(`l0  压原文区最旧的一段 -> ` + l0Base + orphanNote + missingNote + foreignRawNote)
  // 轮次标记：模型在写 to 时唯一能把"轮号"落到"表层里那一段"的锚。
  // 装插件之前的老轮次没有标记，所以还得回到"按地图给的轮号认"这条老路。
  if (zones.zones.l0.length) {
    lines.push('    （原文区里每条〔轮次标记〕后面紧跟的就是它写的那一轮；装插件之前的老轮次没有标记，按上面给的轮号认）')
  }
  const maxL1 = zones.zones.l1.length - 1
  const maxL2 = zones.zones.l2.length - 1
  // 成本判据：可压区间连改写开销都盖不住时，compress 一定拒——地图先说清楚，
  // 别让模型照着"可写"去撞一次（与 compress 的收益校验同一口径）。
  const floorTok = (key) => productFloor(key, config)
  const costL1 = zoneRangeCost(zones, 'l1')
  const costL2 = zoneRangeCost(zones, 'l2')
  const costL3 = zoneRangeCost(zones, 'l3')
  // 可压段一共多少 token、摘要正文单块上限、以及留给"摘要+标题"的剩余预算。
  // 后者 = 被压段 − 一块的最小产物成本（摘要≈0 时的开销）；l1/l2 把差额算法一并写出，
  // 模型选比最大号更短的 to 时才能按实际压到的段重算。
  const budgetOf = (cost, key) => Math.max(0, cost - floorTok(key))
  // 产物层的单块上限（buildOp 里 summaryTokens > cap 会直接拒）：l1 压出的是 L2 块（2000），
  // 只报"按收益算的预算"会给出一个根本写不出来的数（实测 5406 对 L2 上限 2000）。
  const productCap = (key) => config.segment[key === 'l0' ? 'l1' : key === 'l1' ? 'l2' : 'l3']
  const productLayerName = (key) => (key === 'l0' ? 'l1' : key === 'l1' ? 'l2' : 'l3').toUpperCase()
  const tooSmall = (cost, key) =>
    `暂不可用：可压的块合计 ${cost} token，盖不住一块的最小产物成本（约 ${minimumCompressibleCost(key, config)} token：拼装地板 ${floorTok(key)} + 非空标题/摘要至少 2 token），压完反而更大`
  const budgetNote = (cost, key, withDifference = false) => {
    const byRatio = budgetOf(cost, key)
    const cap = productCap(key)
    return `可压段合计 ${cost} token，摘要正文不超过 ${cap}（${productLayerName(key)} 单块上限），摘要+标题合计不超过 ${byRatio} token 才过收益校验` +
      (withDifference ? `（= 实际压到的块合计 − ${floorTok(key)}）` : '')
  }
  // 首块单独是否够改写开销，决定可写范围从 1 还是 2 起；不再单独打印 to=1 的成本句。
  const firstOnly = (key) => {
    const list = zones.zones[key] || []
    const first = list.length > 0 ? zones.messageFor(list[0].seq) : null
    return first ? costOfMessage(zones, first) : 0
  }
  const firstOk = (key) => { const cost = firstOnly(key); return !cost || cost >= minimumCompressibleCost(key, config) }
  const layeredLine = (key, label, max, count, cost) => {
    if (max < 1) return `${key}  暂不可用：${label} 区不足 2 块（最后一块不能压）`
    if (cost < minimumCompressibleCost(key, config)) return `${key}  ${tooSmall(cost, key)}`
    const minState = minStates[key]
    if (minState.blocked) {
      const actual = (Math.round(minState.pct * 10) / 10).toFixed(1)
      const threshold = formatThresholdPct(minState.configured)
      return `${key}  暂不可用：本层当前自估占本区上限 ${actual}%，低于最小可压占比 ${threshold}%；本步按没有可压块处理`
    }
    const start = firstOk(key) || max < 2 ? 1 : 2
    const range = `可写 to 的序号：${start}${max > start ? `…${max}` : ''}${start === 2 ? '（to=1 单独不可行）' : ''}`
    const choices = max - start + 1
    return `${key}  从 ${label} 层最老块起压到 to 对应的块为止 -> ${range}（该区共 ${count} 块；to 只写一个序号、别写成区间）。` +
      `${budgetNote(cost, key, true)}${choices > 1 ? '；选更短的 to 时按此式重算。' : '。'}`
  }
  lines.push(layeredLine('l1', 'L1', maxL1, zones.zones.l1.length, costL1))
  lines.push(layeredLine('l2', 'L2', maxL2, zones.zones.l2.length, costL2))
  lines.push(
    zones.zones.l3.length
      ? (costL3 >= minimumCompressibleCost('l3', config)
        ? (minStates.l3.blocked
          ? `l3  暂不可用：本层当前自估占本区上限 ${(Math.round(minStates.l3.pct * 10) / 10).toFixed(1)}%，低于最小可压占比 ${formatThresholdPct(minStates.l3.configured)}%；本步按没有可压块处理`
          : `l3  整区（不写 to）：现在有 ${zones.zones.l3.length} 块，可压。${budgetNote(costL3, 'l3')}。`)
        : `l3  ${tooSmall(costL3, 'l3')}`)
      : 'l3  暂不可用：L3 区为空'
  )

  lines.push('')
  lines.push('压缩须知')
  lines.push('· 只压已经结束、结果已经落地的轮次；当前轮和还需要的轮绝对不可压——压掉它们等于把正在做的工作从上下文里删掉。不要一压到底：压到第一个还没收尾的轮次之前就停，拿不准是否收尾就按没收尾处理、留着。地图列出的最大号只是上界，不是默认值：要压就压在可预见未来不再需要的部分：自身已经闭环、但正在推进的任务还要用到的，也留着。')
  // 场景相关的收手/继续只印一条（2026-11-16 真机事故：两条同时出现，模型挑了"继续"）。
  // scene 由调用方给：提醒按生成位算、压缩执行按执行位算，取值见 index.js 的 sceneFor/sceneOf。
  const sceneNow = scene || (subagent ? 'sub-start' : 'plain')
  if (sceneNow === 'root-wake') {
    lines.push('· 这一轮是轮末叫醒的压缩专用轮：本轮只压一次，压完就收手——到此结束，不要继续上一轮的活，也不要转做其它任务；未决的事原样留到下一轮。')
  } else if (sceneNow === 'sub-line' || sceneNow === 'sub-start') {
    lines.push('· 子代理的压缩只为腾地方：压完继续完成任务，最后一条给结论；不要只交压缩回执。')
  } else if (sceneNow === 'root-line') {
    lines.push('· 这一轮是轮内到线提醒：压完继续当前任务，不要结束本轮；本轮不要再压第二次。')
  } else {
    lines.push('· 压完继续当前任务，不要结束本轮；本轮不要再压第二次。')
  }
  lines.push('· 级联：压 l1/l2/l3 时，比它浅、且还能压的层要同批一起给，只给深层会整批被拒。')
  lines.push('· 压完必须比被压掉的内容小，不达标整批不写并返回两侧实测值；区间取多大由你权衡（越大省得越多、细节留得越少）。')

  return { text: lines.join('\n'), zones }
}

// 用插件自己的估算器给每个节点计价：中文 0.6 token/字、英文 0.3 token/字，
// 和真实账单只差几个百分点（宿主按 4 字 1 token，对中文低估约 2.4 倍）。
// 原文区（含系统头）走 costOfMessage：本步有路由图片价时按真实价，否则退回 800。
// 判定链（叫醒/MIN_L0_COST/收益校验）用的是同一把尺子，这里不许另开一套。
export function selfUsageOf(zones, prices = ownPrices(zones)) {
  let total = 0
  for (const name of ['l1', 'l2', 'l3']) {
    for (const b of zones.zones[name]) total += prices.get(b.seq) || 0
  }
  for (const n of zones.zones.l0) total += prices.get(n.seq) || 0
  for (const seq of zones.sys) total += prices.get(seq) || 0
  return total
}

function ownPrices(zones) {
  const prices = new Map()
  for (const name of ['l1', 'l2', 'l3']) {
    for (const b of zones.zones[name]) prices.set(b.seq, estimateTokens(b.text || ''))
  }
  for (const n of zones.zones.l0) {
    prices.set(n.seq, costOfMessage(zones, zones.messageFor(n.seq)))
  }
  for (const seq of zones.sys) {
    prices.set(seq, costOfMessage(zones, zones.messageFor(seq)))
  }
  return prices
}

function fmt(n) {
  if (typeof n !== 'number') return '—'
  return n.toLocaleString('en-US')
}
