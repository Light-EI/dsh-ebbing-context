// 一次压缩的事务：校验 -> 按"从最前面往后"的顺序逐个落盘。
// 每个子事务四步：压缩开始 -> 摘要 -> 替代表层 -> 压缩结束。
// 失败必须补结束事件：留下未配对的开始会让这条会话此后任何压缩都被拒。

import { userMessage } from './messages.js'
import { estimateTokens, hostTokens, messageTokens, IMAGE_TOKENS } from './tokens.js'
import { imagePrices } from './imageprice.js'
import {
  CHECKPOINT_PREAMBLE,
  SUMMARY_CLOSE_TAG,
  SUMMARY_OPEN_TAG,
  TITLE_CLOSE,
  TITLE_OPEN,
} from './config.js'
import { canCompressZone, isTurnBoundaryPair, lastCompressibleTurn, minimumCompressibleCost, minCompressState, openCompaction, productFloor, readZones, resolveTurnAnchor, resolveZoneIndex, writableTurns, formatThresholdPct } from './blocks.js'
import { routeOf, readMeasuredRangeTokens, readMeasuredRangeHeuristicTokens, readSessionEvents } from './host/index.js'
import { check, consume } from './license.js'
import { siblingCompressCount } from './callfold.js'
import { selfUsageOf } from './map.js'

const CHECKPOINT_KIND = 'compact-checkpoint'
const TIER_OF_KEY = { l0: 1, l1: 2, l2: 3, l3: 3 }
const KEYS = ['l3', 'l2', 'l1', 'l0']
const FIELD_NAMES = ['title', 'summary', 'to']
const AMBIGUOUS_SURFACE_REASON =
  '这一版不敢压：表层里有空步骤（宿主把没内容的消息跳过了），而表层上已经有压缩块，' +
  '插件拿不到逐节点的映射，块的位置推不出来。压错了会把旧摘要再压成一份新的，原文找不回来。' +
  '别用宿主自带的 /compact 顶替（它会把分层拍平）；先照常对话，等宿主恢复逐节点投影后会自动好转'

// 填表格式校验：格式错就一次性说清楚错在哪、该长什么样，别让模型猜。
export function checkShape(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, reason: '参数必须是对象，形如 {"l1":{"title":"…","summary":"…","to":"…"},"l0":{"title":"…","summary":"…","to":"T…"}}（l0 的 to 是轮号、照地图「可压位置」抄，l1/l2 的 to 是块序号，l3 不写 to）' }
  }
  const unknown = Object.keys(args).filter((k) => !KEYS.includes(k))
  if (unknown.length) {
    return {
      ok: false,
      reason: `不认识这些键：${unknown.join('、')}。只能写 l3 / l2 / l1 / l0，每个键的值是 {title, summary, to}（l3 不写 to）`,
    }
  }
  const given = KEYS.filter((k) => args[k] !== undefined)
  if (!given.length) return { ok: false, reason: '至少要给 l3 / l2 / l1 / l0 里的一个键' }
  for (const key of given) {
    const spec = args[key]
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      return { ok: false, reason: `${key} 的值必须是一个对象，形如 {"title":"…","summary":"…","to":"…"}` }
    }
    const extra = Object.keys(spec).filter((k) => !FIELD_NAMES.includes(k))
    if (extra.length) {
      return { ok: false, reason: `${key} 里不认识这些字段：${extra.join('、')}；只接受 title / summary / to` }
    }
    if (typeof spec.title !== 'string') return { ok: false, reason: `${key}.title 必须是字符串` }
    if (typeof spec.summary !== 'string') return { ok: false, reason: `${key}.summary 必须是字符串` }
    const to = spec.to
    // 只收字符串（契约收紧）：数字进来会在别处被隐式转成 "3"，而 "T19" 这种轮锚点
    // 一旦被写成数字就彻底变味。写清楚该写什么，比悄悄接受两种形态可靠。
    if (to !== undefined && typeof to !== 'string') {
      return {
        ok: false,
        reason: `${key}.to 要写成字符串：l0 写轮号（照地图「可压位置」抄），l1/l2 写块序号（形如 3）；l3 不写 to`,
      }
    }
    if (key === 'l3' && to !== undefined) return { ok: false, reason: 'l3 不写 to：它一次把整个 L3 区压成一块' }
    if (key !== 'l3' && to === undefined) {
      return { ok: false, reason: `${key} 必须写 to：${key === 'l0' ? '轮号——照地图「可压位置」里的 T 号写' : '该区从 1 起的块序号——照地图「可压位置」抄'}` }
    }
    // 地图里「可写 to 的轮号：T99、T100、T101」/「可写 to 的序号：1…6」是"可选范围"
    // （写其中任意一个号），不是让照抄整段区间。另一个会话的模型实测把区间整段抄进 to；
    // 这里提前给一句"应该写哪个"。分隔符既认旧写法（–、~、至、到），也认旧地图用过的
    // 省略号（…），以及连写两个的「……」。
    const range = /^\s*[Tt]?(\d+)\s*[-–—~～至到…]{1,2}\s*[Tt]?(\d+)\s*$/.exec(String(to).trim())
    if (range) {
      return { ok: false, reason: `${key}.to 只写一个${key === 'l0' ? '轮号' : '块序号'}，不要写区间「${String(to).trim()}」——这里应写 ${key === 'l0' ? 'T' : ''}${range[2]}` }
    }
  }
  return { ok: true }
}

// 模型偶尔把 to 写到顶层（`{"l0":{…},"to":"T2"}`，实测 17 次）。只有一种零歧义情形
// 可以自动纠正：顶层有字符串 to、只给了一个层键、该层是 l0/l1/l2、且层里没有自己的 to。
// 多层时不知道这个 to 属于谁，l3 本来就不写 to——这两种仍按"不认识这些键"拒绝。
export function normalizeTopLevelTo(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { args, hoisted: null }
  const top = args.to
  if (typeof top !== 'string') return { args, hoisted: null }
  const layers = KEYS.filter((k) => args[k] !== undefined)
  if (layers.length !== 1) return { args, hoisted: null }
  const key = layers[0]
  if (key === 'l3') return { args, hoisted: null }
  const spec = args[key]
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return { args, hoisted: null }
  if (spec.to !== undefined) return { args, hoisted: null }
  const next = {}
  for (const k of Object.keys(args)) {
    if (k === 'to') continue
    next[k] = k === key ? { ...spec, to: top } : args[k]
  }
  return { args: next, hoisted: { key, to: top } }
}

// 显式请求的 l1/l2/l3 低于最小可压占比时的拒绝文案，与地图共用这一处，
// 保证地图、预检与最终拒因只说同一组数字。
function minGateRejection(zones, args, config, gate) {
  if (!gate) return null
  for (const key of ['l3', 'l2', 'l1']) {
    if (!args[key]) continue
    const usageNow = gate.usage || null
    const windowNow = Number.isFinite(gate.window)
      ? gate.window
      : (usageNow && Number.isFinite(usageNow.budget) ? usageNow.budget : null)
    const state = minCompressState(zones, key, config, usageNow, windowNow)
    if (!state.blocked) continue
    const pct = (Math.round(state.pct * 10) / 10).toFixed(1)
    const linePct = Number.isFinite(config.triggerPct) ? Math.round(config.triggerPct * 100) : null
    return `${key} 本步不能压：本层自估已用 ${state.used} token，占本层上限 ${state.cap} token 的 ${pct}%，` +
      `低于最小可压占比 ${formatThresholdPct(state.configured)}%。按当前配置，本层本步按没有可压块处理` +
      (linePct === null ? '' : `；总占用达到 ${linePct}% 时这个阈值才按 0 生效`) +
      '。原文（l0）不受这个门槛影响。'
  }
  return null
}

// 0.4.1 起官方预设把 toolResultPruner 放进每个 agent 的预设隔离作用域；
// 根上下文的 ctx.get('toolResultPruner') 看不到它。仍按宿主代际取实例：
// 优先 agentPresets.serviceFor(agent, 'toolResultPruner')，取不到再回退全局。
function toolResultPrunerFor(ctx, agent) {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    const presets = ctx.get('agentPresets')
    if (agent && presets && typeof presets.serviceFor === 'function') {
      const scoped = presets.serviceFor(agent, 'toolResultPruner')
      if (scoped && typeof scoped.pruneSession === 'function') return scoped
    }
  } catch {}
  try {
    const direct = ctx.get('toolResultPruner')
    if (direct && typeof direct.pruneSession === 'function') return direct
  } catch {}
  return undefined
}

// 只把本次显式压缩区间里的 tool/result 交给宿主剪枝器。宿主 pruneSession 只接受
// 全会话，这里给它一个受限视图：surface.nodes 只有目标节点，其余接口仍转发真实会话，
// 由宿主自己决定阈值、写影子价和替换事件。当前轮与未选中的旧轮不进入视图。
function compressedToolResultSeqs(zones, ops, session) {
  if (!Array.isArray(ops) || !Array.isArray(zones && zones.nodes)) return []
  let bySeq = null
  const eventOf = (seq) => {
    if (bySeq === null) {
      bySeq = new Map()
      const log = readSessionEvents(session)
      if (Array.isArray(log)) {
        for (const event of log) {
          if (event && typeof event.seq === 'number') bySeq.set(event.seq, event)
        }
      }
    }
    let event = bySeq.get(seq)
    if (!event && typeof session.eventAt === 'function') {
      try { event = session.eventAt(seq) } catch {}
    }
    return event
  }
  const seen = new Set()
  const targets = []
  for (const op of ops) {
    if (!op || !Number.isInteger(op.startIdx) || !Number.isInteger(op.endIdx)) continue
    for (let i = op.startIdx; i <= op.endIdx; i += 1) {
      const seq = zones.nodes[i]
      if (typeof seq !== 'number' || seen.has(seq)) continue
      const event = eventOf(seq)
      if (!event || event.type !== 'tool/result') continue
      seen.add(seq)
      targets.push(seq)
    }
  }
  return targets
}

function scopedPruneSession(session, nodes) {
  return new Proxy(session, {
    get(target, prop) {
      if (prop === 'surface') {
        const surface = target.surface
        return surface && typeof surface === 'object'
          ? { ...surface, nodes: nodes.slice() }
          : surface
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export async function runCompress(ctx, agent, args, config, log, gate = null) {
  const session = ctx.sessions.get(agent.id)
  if (!session) return fail('拿不到当前会话，无法压缩')

  // 0) 先把"to 写到顶层"的零歧义形态自动挪进层对象（只挪单层；多层/ l3 仍拒），
  // 再走格式校验。挪过就留一条日志，方便统计模型行为是否真的变了。
  const normalized = normalizeTopLevelTo(args)
  args = normalized.args
  if (normalized.hoisted && typeof log === 'function') log('compress-hoisted-to', normalized.hoisted)

  // 0.1) 先看填表格式对不对：格式错就没必要再往下算区间，也不用读表层（回归修复）。
  const shape = checkShape(args)
  if (!shape.ok) return fail(shape.reason)

  // 同一条助手消息里并行的第二个 compress：立刻拒，别赌顺序（并发边界）。
  // 压缩会整段替换表层，两个一起发时后一个手里的区间已经是旧的；宿主没有事务可回滚，
  // 与其写出半成品，不如让模型一个一个来。
  if (siblingCompressCount(session, log) > 1) {
    return fail(
      '这条消息里同时发了不止一个 compress 调用。压缩会整段替换表层，两个一起发没法保证先后顺序，' +
      '所以这一批一个都没执行——请一次只发一个，等结果回来再发下一个。'
    )
  }

  // 先查许可证：没看过地图、或地图之后这几层的块变过，都不许压。
  // 判据是"块指纹"（见 license.js），不是宿主的 replaceGeneration——后者会被宿主自己的
  // 提示词重写、图片离线化 +1，把刚发的地图白白打废。
  const licenseZones = readZones(ctx, session, agent, log)
  const license = check(agent.id, session, licenseZones)
  if (license) return fail(license)

  // 日志里若停着一个没闭合的压缩事务，这一版绝不再写第二个。
  // 宿主重放校验器：未闭合 start 之后的任何 turn/* 都会让整份日志判 SessionFormatError，
  // 也就是"再聊一轮，这条会话就重开打不开了"（见 blocks.js 的 openCompaction）。
  const stuck = openCompaction(session)
  if (stuck) {
    return fail(
      '这条会话的日志里停着一个没闭合的压缩事务（`compaction/start` 没有对应的 `compaction/end`），' +
        '通常意味着上一次压缩在写盘时因特殊原因中断（进程被杀、磁盘出错）。现在再压会再写一个 start，让日志更没法解析。' +
        '这一版不再压缩。**不要先打开这条会话**：宿主打开/恢复会话时会先补写 turn/end，' +
        '那一步会让日志再也修不回来（重放会报 SessionFormatError）。' +
        '修法是离线的：完全退出 DSH → 备份这条会话的日志 → 补一条配对的 compaction/end' +
        '（同一个 compactionId、同一个 turn，带 error 字段），或者从那条 compaction/start 之后截断 → ' +
        '确认能正常重放之后再打开。'
    )
  }

  // 0.5) 结构/重叠/门槛/级联预检必须在剪枝前：会被这些校验拒绝的调用不能先改历史。
  //      剪枝只改工具结果正文，不改变块的位置、层数或轮次边界；因此剪前能确认的
  //      拒绝在这里返回，拒因与剪后路径相同。
  if (licenseZones.ambiguous) return fail(AMBIGUOUS_SURFACE_REASON)
  const preOps = []
  for (const key of ['l3', 'l2', 'l1', 'l0']) {
    const spec = args[key]
    if (!spec) continue
    const built = buildOp(key, spec, licenseZones, config)
    if (!built.ok) return fail(built.reason)
    preOps.push(built.op)
  }
  for (let i = 0; i < preOps.length; i += 1) {
    for (let j = i + 1; j < preOps.length; j += 1) {
      if (overlaps(preOps[i], preOps[j])) {
        return fail(`${preOps[i].key} 和 ${preOps[j].key} 选的区间有重叠，一次只能压互不相交的几段`)
      }
    }
  }
  const gateBeforePrune = minGateRejection(licenseZones, args, config, gate)
  if (gateBeforePrune) return fail(gateBeforePrune)
  const cascadeBeforePrune = checkCascade(args, licenseZones, config.keepTurns, config, gate)
  if (!cascadeBeforePrune.ok) return fail(cascadeBeforePrune.reason)

  // 0.6) 默认开启，但只在**本插件自估总占用达到实际输入上限的 100%** 时才在显式压缩前
  //      剪一次。这里的“100%”是地图自估口径（estimateTokens / costOfMessage），
  //      不是宿主 usage.ratio；宿主的压力剪枝与溢出恢复仍由宿主自己决定。
  //      只剪本次显式请求区间里的 tool/result，当前轮与未选中的旧轮不进入视图。
  let prunedChars = 0
  let pruneUncertain = false
  if (config.pruneFirst) {
    const limit = gate && Number.isFinite(gate.window) && gate.window > 0 ? gate.window : null
    let selfUsed = null
    if (limit !== null) {
      try { selfUsed = selfUsageOf(licenseZones) } catch {}
    }
    if (limit !== null && selfUsed !== null && selfUsed >= limit) {
      let pruneStarted = false
      try {
        const pruner = toolResultPrunerFor(ctx, agent)
        if (pruner) {
          const nodes = compressedToolResultSeqs(licenseZones, preOps, session)
          if (nodes.length > 0) {
            pruneStarted = true
            const r = pruner.pruneSession(scopedPruneSession(session, nodes))
            prunedChars = (r && typeof r.charsRemoved === 'number') ? r.charsRemoved : 0
          }
        }
      } catch (error) {
        // pruneSession 是逐条替换的：中途抛错时，之前的替换可能已经落盘。
        if (pruneStarted) {
          pruneUncertain = true
          if (typeof log === 'function') {
            log('compress-prune-failed', { error: String((error && error.message) || error) })
          }
        }
      }
      if (pruneStarted && typeof log === 'function') {
        log('compress-prune-triggered', { selfUsed, limit, prunedChars, pruneUncertain })
      }
    }
  }

  // 读一次表层：剪枝可能换掉了目标工具结果的 seq，之后所有区间都要用这份新表层重算。
  const zones = readZones(ctx, session, agent, log)
  if (zones.ambiguous) return fail(AMBIGUOUS_SURFACE_REASON)

  // 1) 先把每个键翻译成一段真实区间，全部算完再落盘（一个键失败整批不写）。
  //    遍历顺序按时间线：最老的一层先算，跟模型填表的顺序一致。
  const ops = []
  for (const key of ['l3', 'l2', 'l1', 'l0']) {
    const spec = args[key]
    if (!spec) continue
    const built = buildOp(key, spec, zones, config)
    if (!built.ok) return fail(built.reason)
    ops.push(built.op)
  }
  if (!ops.length) return fail('没有指定要压哪一层：至少要给 l0 / l1 / l2 / l3 里的一个')

  // 2) 区间不能重叠
  for (let i = 0; i < ops.length; i++) {
    for (let j = i + 1; j < ops.length; j++) {
      if (overlaps(ops[i], ops[j])) {
        return fail(`${ops[i].key} 和 ${ops[j].key} 选的区间有重叠，一次只能压互不相交的几段`)
      }
    }
  }

  // 2.5) 最小可压占比：l0 不受这个门槛影响；没有传 gate 的旧调用点/纯测试不启用这项检查。
  const gateFailure = minGateRejection(zones, args, config, gate)
  if (gateFailure) return fail(gateFailure)

  // 3) 级联前提：压第 n 层，比它浅的层必须一起压。
  //    模型可能只想动 l2，但 l0/l1 还没压完——那样 l2 的产物底下压着的原文并没有变少。
  const cascade = checkCascade(args, zones, config.keepTurns, config, gate)
  if (!cascade.ok) return fail(cascade.reason)

  // 4) 整批预演：每一层先在"只校验、不写入"的模式下走一遍。
  //    预演本身不写分层摘要；若此前在自估 100% 时已经剪过工具结果，失败回执要按
  //    prunedChars/pruneUncertain 说明；只有完全没剪时才能说没有改动会话记录。
  ops.sort((a, b) => a.startIdx - b.startIdx)
  for (const op of ops) {
    const pre = commitOne(ctx, session, agent, op, config, zones, true, log)
    if (!pre.ok) {
      const pruneNote = prunedChars > 0
        ? `已把旧工具结果剪短 ${prunedChars} 个字符（原文仍在会话日志里，可按事件号查回）。`
        : pruneUncertain
          ? '剪枝中途失败，可能已有旧工具结果被剪短（原文仍在会话日志里，可按事件号查回）。'
          : ''
      return fail(
        (pruneNote
          ? `整批预演没通过，本次没有写入分层摘要；${pruneNote}`
          : '整批预演没通过，本次没有写入分层摘要，也没有改动会话记录。') + pre.reason
      )
    }
  }

  // 5) 逐个子事务落盘：**按表层位置升序**（先 l3、再 l2、l1、l0），与填表顺序一致。
  //    宿主没有事务，写进去的撤不回；能控制的只有顺序与每个子事务内部的写前复核。
  //    每个子事务在表层上只做一次 replace，不会写一半；某个子事务失败时，已落地的都是
  //    "上层已经并好、下层还是原文"，留下的仍是合法金字塔（`zoneOrderFault` 兜底）。
  //    升序还有个好处：上面的层先写，下面的下标整体往前挪，每个子事务前重读 live 即可。
  const writeOrder = ops
  const results = []
  for (const op of writeOrder) {
    // 每个子事务前重算一次被遮蔽节点：前面的写入会改变下标
    const r = commitOne(ctx, session, agent, op, config, zones, false, log)
    // applied 要冒到整批结果上：调用方靠它决定「基线要不要重设、要不要提醒模型别再压同一段」。
    if (!r.ok) {
      const failed = fail(r.reason, results)
      if (r.applied === true) failed.applied = true
      return failed
    }
    results.push(r.result)
  }
  // 压成功了，这张地图用掉了：想再压必须重新看一遍地图。
  consume(agent.id)
  return { ok: true, results, prunedChars, pruneUncertain }
}

function buildOp(key, spec, zones, config) {
  const title = typeof spec.title === 'string' ? spec.title.trim() : ''
  const summary = typeof spec.summary === 'string' ? spec.summary : ''
  const maxTitle = (config.title && config.title.maxTokens) || 50
  if (!title) return { ok: false, reason: `${key} 少了一句标题：地图每块只显示这一句，必须给` }
  const titleTokens = estimateTokens(title)
  if (titleTokens > maxTitle) {
    return { ok: false, reason: `${key} 的标题约 ${titleTokens} token，上限 ${maxTitle}，请改成电报体` }
  }
  if (!summary.trim()) return { ok: false, reason: `${key} 的摘要正文是空的` }
  // 长度按等效 token 算（中文 1 字 = 0.6，英文 1 字 = 0.3）：同一把尺子，中英文不会被同一个数字卡出两种结果。
  const summaryTokens = estimateTokens(summary)
  const targetLayer = key === 'l0' ? 'l1' : key === 'l1' ? 'l2' : 'l3'
  const cap = config.segment[targetLayer]
  if (summaryTokens > cap) {
    return {
      ok: false,
      reason: `${key} 的摘要正文约 ${summaryTokens} token，超过 ${targetLayer.toUpperCase()} 单块上限 ${cap}`,
    }
  }

  if (key === 'l0') {
    const r = resolveTurnAnchor(zones, spec.to, config.keepTurns)
    if (!r.ok) return { ok: false, reason: r.reason }
    // 大纲自检没过时，锚点可能指到别的轮上；这类情况只有 l0 受影响（l1/l2 按块序号）。
    // 说"轮次大纲损坏"而不是"不连续"：用户要的是看到就知道哪坏了，而不是猜。
    if (zones.outlineFault) {
      return {
        ok: false,
        reason:
          '轮次大纲损坏：乱序，判不准每一轮到哪儿结束，压不了 l0。' +
          '自检都过不去的东西不能拿去切表层。别用宿主自带的 /compact 顶替——它会把分层拍平（表层只剩它写的摘要，我们的块不再出现），但原文事件仍在会话日志里，装了会话搜索可按事件号读回来；它不保留分层。这一批不用带 l0 键（判不了轮就没有能压的 l0），l1 / l2 的 to 不受影响',
      }
    }
    const first = zones.zones.l0[0]
    if (!first) return { ok: false, reason: '原文区已经空了，没有可压的原文' }
    // 把 to 一并带进 op：块尾要写"其下的第一条原文轮次是 T(to+1)"（交界声明）。
    const op = makeOp(key, first.seq, r.seq, zones, { title, summary, to: String(spec.to || '').trim(), swallowed: r.swallowed || [] })
    const impure = impureRange(key, op, zones)
    if (impure) return { ok: false, reason: impure }
    // 区间里夹着的旧块，块头写的上限轮不能超过 to，否则说明块头快照跟实际对不上，
    // 压下去会把不在 to 名下的内容一起吸走（块头的轮号还会被新一代继承，错了会一直传）。
    // 注意：l0 区间在 impureRange 那一关就已经因为"含块"被拒（同一区间里不许有块），
    // 所以下面这段在 l0 上走不到——留着是因为它是"按块头判区间"的通用兜底，
    // 将来 impureRange 的判据一旦放开（比如允许吞掉块），这里必须还在（回归修复）。
    const toTurn = Number(/^T(\d+)$/.exec(String(spec.to || '').trim())[1])
    for (let i = op.startIdx; i <= op.endIdx; i += 1) {
      const entry = zones.info.get(zones.nodes[i])
      if (!entry || entry.kind !== 'block') continue
      const turns = entry.block && Array.isArray(entry.block.turns) ? entry.block.turns : []
      // 块头知道自己盖到哪儿才有资格比较：`T?`（完全没有轮号）和 `T16–T19+`
      // （下限，实际更宽）都不能用来证明"这块在 to 以内"。宁可拒这一次。
      if (entry.block.turnsOpen || turns.some((t) => typeof t !== 'number')) {
        return {
          ok: false,
          reason:
            `区间里有一块（L${entry.block.tier}）的块头没有轮号，查不出它盖到第几轮，` +
            '压下去可能把 to 之外的轮次一并吸走。先别压 l0：要么先用 l1 把这一区更早的块压进 L2（该区至少两块、且不是最后一块），要么这次先不压',
        }
      }
      const hi = turns[1]
      if (typeof hi === 'number' && hi > toTurn) {
        return {
          ok: false,
          reason:
            `区间里有一块（L${entry.block.tier}，块头写着盖到 T${hi}）超出了 to=T${toTurn} 的范围，` +
            '说明这一块的轮号跟表层对不上，压下去会把它一并吸走。先别压 l0——重看一次地图；确实要腾地方的话，用 l1 把这一区更早的块压进 L2（该区至少两块、且不是最后一块）',
        }
      }
    }
    return { ok: true, op }
  }

  if (key === 'l1') {
    const r = resolveZoneIndex(zones, 'l1', spec.to)
    if (!r.ok) return { ok: false, reason: r.reason }
    const first = zones.zones.l1[0]
    if (!first) return { ok: false, reason: 'L1 区是空的，没有可合并的块' }
    const op = makeOp(key, first.seq, r.seq, zones, { title, summary })
    const impure = impureRange(key, op, zones)
    if (impure) return { ok: false, reason: impure }
    return { ok: true, op }
  }

  if (key === 'l2') {
    const r = resolveZoneIndex(zones, 'l2', spec.to)
    if (!r.ok) return { ok: false, reason: r.reason }
    const first = zones.zones.l2[0]
    if (!first) return { ok: false, reason: 'L2 区是空的，没有可合并的块' }
    // 区间只取 L2 区，不吸收 L3 区：产物自成一块落在 L2 区原位（替换后自然顶到旧 L3 块下面），
    // 旧的 L3 块原样不动、不拼接、不合并（见 commitOne 里 op.l2Recompute 分支）。
    const op = makeOp(key, first.seq, r.seq, zones, { title, summary, l2Recompute: true, l2To: spec.to })
    const impure = impureRange(key, op, zones)
    if (impure) return { ok: false, reason: impure }
    return { ok: true, op }
  }

  // l3：整个 L3 区压成一块，不接受 to
  if (spec.to !== undefined) return { ok: false, reason: 'l3 不能写 to：它一次把整个 L3 区压成一块' }
  const list = zones.zones.l3
  if (!list.length) return { ok: false, reason: 'L3 区是空的，没有可压缩的块' }
  const l3op = makeOp('l3', list[0].seq, list[list.length - 1].seq, zones, { title, summary })
  const l3impure = impureRange('l3', l3op, zones)
  if (l3impure) return { ok: false, reason: l3impure }
  return { ok: true, op: l3op }
}

function makeOp(key, startSeq, endSeq, zones, extra) {
  const startIdx = zones.nodes.indexOf(startSeq)
  const endIdx = zones.nodes.indexOf(endSeq)
  return { key, startSeq, endSeq, startIdx, endIdx, ...extra }
}

// 区间里是不是只有"本区的东西"。
//
// 为什么必须查：块是按**块头**分层的（blocks.js 只看 `〔L2｜…〕` 那行），不看它在表层上的位置。
// 只要出现一个"块头层级与位置不一致"的块（用户先跑过宿主 /compact、别的插件写过检查点、
// 文件被手改过），l1 的区间就可能从第一块量到最后一块、中间夹着原文甚至当前轮。
// 宿主对 replace 只拦 node 0 和工具结果改写，不拦"横跨区界"，于是当前轮会被一起压掉，
// 或者一对调用/结果被切开——下一次请求直接被服务端 400 拒。
// 所以每一层都要求：区间内每个节点的身份都必须属于这一层。
// 导出只为测试：区间纯度与批次快照的判定都要能单独喂样例。
export function impureRange(key, op, zones) {
  if (op.startIdx < 0 || op.endIdx >= zones.nodes.length || op.endIdx < op.startIdx) {
    return (
      `${key} 的区间在表层上找不到（起止下标 ${op.startIdx}/${op.endIdx}，表层共 ${zones.nodes.length} 个节点）` +
      '——重看一次地图再压'
    )
  }
  const want = key === 'l0' ? null : key === 'l1' ? 1 : key === 'l2' ? 2 : 3
  for (let i = op.startIdx; i <= op.endIdx; i += 1) {
    const entry = zones.info.get(zones.nodes[i])
    // 空节点只是宿主留下的占位：不占任何一层，但仍在被遮区间里。纯度检查对它透明；
    // 它仍留在 shadowedSeqs/sourceEventSeqs 与块头 ev 范围里（见 frame）。
    if (entry && entry.kind === 'empty') continue
    const isBlock = !!(entry && entry.kind === 'block')
    if (want === null) {
      if (isBlock) {
        return (
          `原文区这一段的中间夹着一个压缩块（L${entry.block.tier}，块头写着 ${entry.block.title || '无标题'}）。` +
          '块的位置和它的层级对不上，直接压会把这块前后的内容一起遮掉。' +
          '先用 l1 把这一区更早的块压进 L2（该区至少两块、且不是最后一块），把原文区腾成纯原文再压 l0'
        )
      }
      continue
    }
    if (!isBlock) {
      return (
        `${key} 的区间里混进了原文（表层下标 ${i}，从 0 起，不是 ${key.toUpperCase()} 块）。` +
        '块的层级和位置对不上，这一段不能整段替换——先把原文区清干净，或者改压别的层'
      )
    }
    if (entry.block.tier !== want) {
      return (
        `${key} 的区间里混进了一个 L${entry.block.tier} 块（表层下标 ${i}，从 0 起），` +
        `不是 ${key.toUpperCase()} 块。块的层级和位置对不上，这一段不能整段替换——先把它按真层级压上去`
      )
    }
  }
  return null
}

function overlaps(a, b) {
  return a.startIdx <= b.endIdx && b.startIdx <= a.endIdx
}

// 级联前提：要压某一层，比它浅的、还能压的层必须同时压。
// 判据是"还能压"而不是"还有内容"——某层只剩 1 块（最后一块不压）、或者原文区只剩
// 被 keepTurns 护住的最后几轮时，那一层本来就没得压，再要求它一起压就会把整批锁死。
function checkCascade(args, zones, keepTurns = 0, config = null, gate = null) {
  const order = ['l0', 'l1', 'l2', 'l3']
  const label = { l0: '原文区', l1: 'L1 区', l2: 'L2 区' }
  // 报"可压的张数"，不是"张数"：l1/l2 的最后一块按设计不压，
  // 报总数会把模型引去压那一块，然后被"最后一块不能压，最多写到 N−1"再顶回来，白跑一趟。
  const pending = (key) => {
    if (key === 'l0') {
      const cutoff = lastCompressibleTurn(zones, keepTurns)
      if (cutoff === null) return 0
      return (zones.zones.l0 || []).filter((n) => typeof n.turn === 'number' && n.turn <= cutoff).length
    }
    return Math.max(0, (zones.zones[key] || []).length - 1)
  }
  for (const key of ['l3', 'l2', 'l1']) {
    if (!args[key]) continue
    const shallower = order.slice(0, order.indexOf(key))
    const missing = shallower.filter((k) => !args[k] && canCompressZone(zones, k, keepTurns, config, gate))
    if (!missing.length) continue
    const detail = missing.map((k) => `${label[k]}还有 ${pending(k)} ${k === 'l0' ? '段原文' : '块'}没压`).join('、')
    const hints = missing.map((k) => `${k} 的 to 可以写 ${anchorHint(zones, k, keepTurns)}`).join('；')
    return {
      ok: false,
      reason:
        `要压 ${key}，就必须同时压 ${missing.join('、')}——${detail}。` +
        '一次调用把所有该压的键一起给完（填表顺序 l3 → l2 → l1 → l0），别只动深层。' +
        `补的时候：${hints}`,
    }
  }
  return { ok: true }
}

// 拒绝时直接告诉模型"那一层的 to 能写什么"，省掉它再算一遍（多数拒绝只差这一个数字）。
function anchorHint(zones, key, keepTurns = 0) {
  if (key === 'l0') {
    const cutoff = lastCompressibleTurn(zones, keepTurns)
    // 显示必须逐个列“真能写”的轮号：连续区间会把中间的空轮/缺轮一起写进去，模型照抄必被拒。
    const writable = writableTurns(zones, keepTurns)
    if (cutoff === null || !writable.length) return '（暂时没有可压的轮）'
    const list = writable.map((t) => `T${t}`).join('、')
    const missing = (Array.isArray(zones.turnNotes) ? zones.turnNotes : [])
      .filter((n) => n && n.reason === 'missing' && typeof n.turn === 'number')
      .map((n) => n.turn)
      .filter((t) => t <= cutoff)
      .sort((a, b) => a - b)
    return missing.length ? `${list}（缺的轮号 ${missing.map((t) => 'T' + t).join('、')} 写不得）` : list
  }
  const list = zones.zones[key] || []
  const max = list.length - 1
  if (max < 1) return '（这一层暂时没得压）'
  return max === 1 ? '1' : `1–${max} 里的一个`
}

// 低于地板时的下一步建议必须**可执行**：l3 没有 to，两块层的"更靠后的块"不存在，
// l0 的 to 已经是最后可写轮时也没有"更晚的轮次"。写做不到的指令＝让模型白烧一次调用。
function tooSmallAdvice(op, live, config) {
  if (op.key === 'l3') return 'l3 只能整区压，没有更大的区间可换；这一段就这么长的话，先别压它。'
  if (op.key === 'l1' || op.key === 'l2') {
    const count = (live.zones[op.key] || []).length
    return count < 3
      ? `这一层只剩 ${count} 块（最后一块不能压），没有更大的区间可换；先别压它。`
      : '换一个更大的区间（把 to 写到更靠后的块）；这一层的一段就这么长的话，先别压它。'
  }
  // l0：to 已经是最晚可写轮时，就别让它再往后写
  const last = lastCompressibleTurn(live, config.keepTurns)
  // op.to 是 buildOp 写进去的原文（"T2" 这种字符串，见 :229），不是数字——早先按 number 判，
  // 这支永远不触发（回归修复）。从字符串里取轮号。
  const wrote = (() => { const m = /^T(\d+)$/.exec(String(op.to || '').trim()); return m ? Number(m[1]) : null })()
  if (last !== null && wrote !== null && wrote >= last) return '这已经是最后能写的轮了，没有更晚的轮次可并；段本身就这么长的话，这次先别压 l0。'
  return '把 to 写到更晚的轮次、把更多原文并进来；段本身就这么长的话，这次先别压 l0。'
}

function commitOne(ctx, session, agent, op, config, zones, dry = false, log = null) {
  // 每次落盘前重读一次表层：同批里排在前面（更靠上）的层已经写进去了，
  // 它们的替换会把下面的节点下标整体往前挪。沿用批次开始时的快照，
  // 就会出现"用新下标去比旧边界表"——非 exact 分支（消息数与节点数不等）会因此
  // 在第二个键上判边界失败，甚至在偏移后巧合命中别的轮的边界而放行一个没对齐的区间。
  let live = readZones(ctx, session, agent, log)
  let body = op.summary
  let startSeq = op.startSeq
  let endSeq = op.endSeq
  // L3 区是多块区：L2 的产物自成一块，落在 L3 区末尾（区间起点就是 L2 区第一块，
  // 替换之后新块自然顶到旧 L3 块的下面 = L3 区尾部）。旧 L3 块原样不动，不拼接、不合并。
  if (op.l2Recompute) {
    const target = live.zones.l2[Number(op.l2To) - 1]
    if (!target) {
      return { ok: false, reason: 'L2 区的块在写入前变了（同一次调用里被前面的操作改过）——照本次结果里附的新地图改一处再试' }
    }
    startSeq = live.zones.l2[0].seq
    endSeq = target.seq
    body = op.summary
  }

  const nodes = live.nodes
  const startIdx = nodes.indexOf(startSeq)
  const endIdx = nodes.indexOf(endSeq)
  if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) {
    return { ok: false, reason: `${op.key} 选的区间在表层上已经找不到了（地图过期或被别的东西改过）——照本次结果里附的新地图改一处再试` }
  }
  // 写入前**实时**再查一遍区间纯度（防护性检查）：预演用的是一批开始时的快照，
  // 同批里更深的层已经写进去了，表层结构可能已经变了。这里以刚读到的 live 为准，
  // 宁可这一层失败整批作废，也不要凭旧快照把别的层的内容一起遮掉。
  const impure = impureRange(op.key, { startIdx, endIdx }, live)
  if (impure) {
    return { ok: false, reason: `${impure}（这是写入前的实时复核，说明同批里前面的操作已经改过这一层——照新地图重来一次）` }
  }

  // 表层节点与派生消息不一定一一对应：宿主会把派生为空的节点跳过（被 max_tokens 截断的空
  // 助手消息、空的注入消息）。以前这里一律拒绝，结果是一条会话一旦出现空节点，此后永远压不了。
  // 现在：只要能按节点认出"这一条的消息"（`live.messageFor`，来自 blocks.js 的精确投影），
  // 就照旧逐条查工具调用配对（最严，且对块起点也成立）；
  // 只有连精确映射都拿不到时，才退回"区间两端必须是整轮边界"这条更粗的判据。
  const messages = session.deriveMessages()
  const mapped = live.aligned === true
  if (mapped) {
    const unbalanced = checkPairing(live, startIdx, endIdx)
    if (unbalanced) return { ok: false, reason: `${op.key}：${unbalanced}` }
  } else {
    const aligned = isTurnBoundaryPair(live, startIdx, endIdx)
    if (aligned === null) {
      return {
        ok: false,
        reason:
          `会话派生消息数（${messages.length}）与表层节点数（${nodes.length}）对不上，` +
          '而且拿不到轮次大纲，就没法确认区间两端落在整轮边界上。' +
          '这一版压不了——不是坏了，等宿主把轮次大纲投影挂上就能继续。' +
          '宿主自带的 /compact 会把分层全部拍平（表层上只剩它写的那段摘要，我们的块不再出现）；' +
          '原文事件仍在会话日志里，装了会话搜索时可以按事件号读回来。不要用它代替 compress。',
      }
    }
    if (!aligned) {
      return {
        ok: false,
        reason:
          `${op.key} 这个区间两端没落在整轮边界上（拿到的起止下标 ${startIdx}/${endIdx}）。` +
          `这次会话里有 ${nodes.length - messages.length} 个空节点，宿主会跳过它们，消息与节点对不上，` +
          '所以只能整轮整轮地压。把 to 挪到某一轮真正结束的位置（对照地图上可压的轮号），' +
          '（to 只能调小，不能调大。）',
      }
    }
  }

  const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
  const product = frame(op.key, op.title, body, shadowedSeqs, live, session, op.swallowed)

  const compactionId = `ic-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  // 块正文自带一行取回线索：模型要知道"这块底下压着的原文还能按事件编号读回来"，
  // 否则它永远等于不知道有取回这回事，只会越写越啰嗦。
  //
  // 事件号必须是**真的原文事件号**（回归修复）：压 l0 时区间节点就是原文事件，
  // 直接用；压 l1/l2/l3 时区间里是旧块，节点的 seq 是那些块**写入时**的新事件号，
  // 拿它当"原文事件号"会指向完全不同的另一条消息。这时改从被吸收的块头
  // `〔L2｜T16–T19｜ev 4121–4390〕` 里把 ev 范围取出来并成一段。
  const hint = retrievalLine(op.key, shadowedSeqs, live, config)
  // 图片台账落在块正文的**最后一行**（规范 §17）：取回线索常驻、台账按需有，
  // 顺序反了的话，模型顺着"末行"去找会先撞上取回线索。
  const ledger = imageLedger(live, shadowedSeqs, config).line
  // L1/L0 交界声明：只有压 l0 才有意义——它下面紧接着的就是原文区。
  // 为什么必须写在块里：压完之后，原本标着"下一轮 T16"的那条标记被并进了这块
  // （它按表层下标属于 T15，区间必须连续，躲不掉），交界处就再也没有轮号了。
  // 写"本块写就时"而不是"以下是"：以后 T16–T18 再被压成第二块时，这块会落在
  // 第二块正上方，那句话就成了历史陈述而不是假话。
  const boundary = boundaryLine(op.key, op.to, live)
  const message = userMessage({
    content: [{ type: 'text', text: product + hint + boundary + ledger }],
    source: { kind: CHECKPOINT_KIND, compactionId },
  })

  // 收益校验：用我们自己的估算器。宿主那份按 text.length/4 定价，中英文混排时
  // 两侧偏差不同（英文几乎准、中文低估约 4 倍），比值会失真得很厉害。
  // 事件里的 shadowedTokenCount 用宿主影子价协议要的 heuristicTokens（固定估算价）；
  // 路由计价用的 `tokens` 只给自己的回退估值，不写进宿主账本。
  // 只有图片这一项反过来：它按路由声明的真实图价算（A4），拿不到才退回固定 800。
  const before = readMeasuredRangeTokens(ctx, session, shadowedSeqs)
  const shadowedTokenCount = readMeasuredRangeHeuristicTokens(ctx, session, shadowedSeqs)
  // 我们自己那份估值；取不到正文（0）时退回宿主口径，别把校验变成"永远不通过"。
  // 消息与节点对不上时没法按下标取原文，只能把尺子整体降级成宿主口径——但两侧仍然同一把，
  // 不做一边宿主一边自研这种不可比的比较。下面 beforeOwn/afterOwn 的成对选择已经保证了这点。
  // 文本与图片分开算：文本走自研估算，图片走路由实价（两边都不重复计同一张图）。
  const imagePart = mapped ? rangeImageTokens(ctx, agent, live, startIdx, endIdx, log) : { count: 0, tokens: 0 }
  const beforeOwnRaw = mapped ? ownTokens(live, startIdx, endIdx, 0) + imagePart.tokens : 0
  // 实际写进表层的正文含取回线索，校验必须按它算，否则"通过"之后写出来反而更大。
  // 两侧必须同一把尺子：区间里没有我们能估的内容时（例如整段是未支持的块），
  // 两侧一起退回宿主的 text.length/4，绝不允许一边宿主一边自研——那样比值会失真到没有意义。
  const beforeOwn = beforeOwnRaw > 0 ? beforeOwnRaw : before
  const afterOwn = beforeOwnRaw > 0 ? estimateTokens(product + hint + boundary + ledger) : hostTokens(product + hint + boundary + ledger)
  if (afterOwn >= beforeOwn) {
    // 两种成因要分开说：①摘要本身太长（写短就行）；②这一段的原文太少，连块头开销都盖不住
    // （写成负的也不会更小，只能把区间往大了取）。混成一句会让模型一直去改摘要（回归修复）。
    // 归因用 effective minimum = productFloor + 2（非空标题/摘要的最小开销，且必须严格变小），
    // 不是"值不值得叫醒"的 MIN_L0_COST；否则 139/140 会误说"摘要写短一点"，实际只能换更大区间。
    // 每一层都要判，不能只管 l0——l1 首块 96 < 可写下限 141 时同样压得动才怪。
    const floorHere = productFloor(op.key, config)
    const minHere = minimumCompressibleCost(op.key, config)
    const tooSmall = beforeOwn < minHere
    return {
      ok: false,
      reason: tooSmall
        ? `这一段的原文太少（只有 ${beforeOwn} token），连可写摘要的最小产物成本（${minHere} token = 拼装地板 ${floorHere} + 非空标题/摘要至少 2 token）都盖不住，压完不会比原样更小。` +
          tooSmallAdvice(op, live, config)
        : `${op.key} 压完反而更大（被压 ${beforeOwn} token，压后 ${afterOwn} token）。` +
          `宿主要求替换的内容必须比被替换的更小——把摘要写短一点（可写下限 ${minHere} token = 拼装地板 ${floorHere} + 非空标题/摘要 2 token），或者把区间往大了取。`,
    }
  }

  // 路由：地图算过的同一份（zones.route）；退不到再用 agent 的实时选择。
  // 记录里的 provider/model 必须与实际计价的模型一致，否则回执的 savedTokens 会串账。
  const route = (zones && zones.route) || routeOf(agent, null) || {}
  // 标记修补过的 currentTurn 只用于地图里的轮号显示；事务 owner 必须是日志里真实仍
  // 开着的轮，否则异常日志下会和宿主的 open-turn 校验不一致，重开整份日志被拒。
  const turn = live.openTurn === undefined ? live.currentTurn : live.openTurn
  // 预演：所有校验都过了就停在这里，一个字都不写。
  // 调用方先让整批每一层都过一遍预演，全部通过才真的落盘——
  // 这样"第二层不合格"不会发生在"第一层已经写进去"之后。
  if (dry) return { ok: true, result: { key: op.key, dry: true } }
  let started = false
  let stage = 'start'
  try {
    const startEvent = session.append('compaction/start', { compactionId, turn })
    started = true
    stage = 'summary'
    const summaryData = {
      compactionId,
      summary: [{ type: 'text', text: body }],
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs,
      shadowedTokenCount,
      // provider/model 是宿主记录里的常驻字段：读不到路由时写空串而不是省略。
      // 省略在现存日志里没问题，但旧日志升 v4 时会被 assertReleasedEventPayload 判缺字段拒掉。
      provider: typeof route.provider === 'string' ? route.provider : '',
      model: typeof route.model === 'string' ? route.model : '',
    }
    const summaryEvent = session.append('compaction/summary', summaryData)
    stage = 'replace'
    session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
    })
    stage = 'end'
    session.append('compaction/end', { compactionId, turn })
  } catch (error) {
    const why = String(error && error.message ? error.message : error)
    // 必须补结束，否则这条会话此后所有压缩都会被拒。
    // 但如果开始事件本身就没写进去，补一条结束反而制造孤儿记录。
    if (started) {
      try {
        session.append('compaction/end', { compactionId, turn, error: why })
      } catch (endError) {
        // 补不上就是真的补不上了。真实后果比"宿主一直 busy"重得多：
        // 日志里留下未闭合的 `compaction/start`，之后**再聊一轮**就会往后面写 turn 事件，
        // 而重放校验器遇到「未闭合 start 之后的 turn/*」直接判 SessionFormatError
        // （ref/…/session-format-v3-to-v4/lib/index.js:743），这条会话**重开时打不开**。
        // 所以这里必须说清"现在别在这条会话里继续"，而不只是"别再压"。
        return {
          ok: false,
          // 走到 stage === 'end' 说明替换那一步已经落地——块在表层上**已经生效**，
          // 只是结束记录补不进去。回执再说"整批失败"会让模型以为没压成、再压一次。
          applied: stage === 'end',
          reason:
            `${op.key} 写到 ${stage} 这一步时失败：${why}；` +
            `而且结束记录也补不上（${String(endError && endError.message ? endError.message : endError)}）。` +
            '这条会话的日志里留下了一个没闭合的压缩事务：**继续在这条会话里对话**会让它重开时加载失败，' +
            '宿主自带的 /compact 也会一直报 busy。请立刻停手：**别再在这条会话里发消息，也不要先打开它**——' +
            '宿主打开/恢复会话时会先补写 turn/end，那一步会让日志再也修不回来（重放报 SessionFormatError）。' +
            '修法是离线的：完全退出 DSH → 备份日志 → 补一条配对的 compaction/end（同一个 compactionId、同一个 turn，带 error）' +
            '或从那条 compaction/start 之后截断 → 确认能正常重放之后再打开。' +
            (stage === 'end'
              ? '另外：这一层的块**已经写进表层生效了**，不要再压同一段（会重复压缩）；要确认就调 context_map 看块列表。'
              : ''),
        }
      }
    }
    // 已经写进去的 start / summary 会留在日志里：宿主不会因此误锁（它有配对的 end），
    // 但那条 summary 描述了一次没发生的压缩，所以把停在哪一步讲清楚，别让人以为整批都没写。
    // applied 也要带上（回归修复）：走到 stage === 'end' 说明替换已经落地、块已生效，
    // 只是第一次写 end 失败、补写的那次成功了。漏掉它会让调用方以为"整批没发生"：
    // 增长基线不重设（用量已降，增长触发被饿死一段时间），模型还可能再压同一段。
    const where = stage === 'start' ? '连开始记录都没写进去' : `停在 ${stage} 这一步（前面已写入的记录补了结束标记）`
    const landed = stage === 'end'
    return {
      ok: false,
      applied: landed,
      reason: `${op.key} 写入失败：${why}（${where}）` +
        (landed ? '另外：这一层的块**已经写进表层生效了**，不要再压同一段（会重复压缩）；要确认就调 context_map 看块列表。' : ''),
    }
  }

  // 条数与块尾取回线索同一口径：宿主跳过的空节点不占"一条消息"（回归修复）。
  // 两处不一致时，回执说 37 条、块里写 30 条，模型转述给用户就自相矛盾。
  const bodyCount = shadowedSeqs.filter((seq) => {
    const meta = live && live.info && typeof live.info.get === 'function' ? live.info.get(seq) : null
    return !meta || meta.kind !== 'empty'
  }).length
  return {
    ok: true,
    result: {
      key: op.key,
      compactionId,
      title: op.title,
      shadowedCount: bodyCount || shadowedSeqs.length,
      shadowedTokenCount,
      framedTokenCount: afterOwn,
      savedTokens: Math.max(0, beforeOwn - afterOwn),
      // 这次切点跨过了轮次记录里缺失的轮：回执要说明，不然块头标签看起来像"压少了"。
      swallowed: Array.isArray(op.swallowed) ? op.swallowed : [],
    },
  }
}

// 区间边界不能切开一对工具调用与它的结果：切开之后下一轮请求会被服务端拒。
// 判据：区间内开着的工具调用，必须在区间内全部有结果；区间内的结果，也必须有对应的调用。
function checkPairing(zones, startIdx, endIdx) {
  const calls = new Set()
  const results = new Set()
  for (let i = startIdx; i <= endIdx; i++) {
    const seq = zones.nodes[i]
    // 有精确映射时按节点取消息（空节点取到 null，正好跳过），否则退回按下标。
    const message = zones.messageFor ? zones.messageFor(seq) : zones.messages[i]
    if (!message || typeof message !== 'object') continue
    // 结果也可能是独立的 role:'tool' 消息，id 挂在消息顶层（不一定是 content 里的块）。
    if (message.role === 'tool' && message.toolCallId) results.add(String(message.toolCallId))
    const content = message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const id = block.toolCallId || block.id
      if (block.type === 'tool-call' && id) calls.add(String(id))
      if (block.type === 'tool-result' && id) results.add(String(id))
    }
  }
  const unanswered = [...calls].filter((id) => !results.has(id))
  const orphaned = [...results].filter((id) => !calls.has(id))
  if (!unanswered.length && !orphaned.length) return null
  const parts = []
  if (unanswered.length) parts.push(`有 ${unanswered.length} 个工具调用没有结果跟着一起被压`)
  if (orphaned.length) parts.push(`有 ${orphaned.length} 个工具结果找不到对应的调用`)
  return (
    `这个边界会把工具调用和它的结果切开（${parts.join('、')}），` +
    '切开之后下一轮请求会被服务端拒。把 to 调小一轮，让整对调用和结果都落在区间里。'
  )
}


// 用我们自己的估算器给一段区间计价：按派生消息里可见的文本累加。
// 不碰 session.eventAt（官方已标弃用、禁止新增调用）。
function safeJson(value) {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}
function ownTokens(zones, startIdx, endIdx, imageTokens = IMAGE_TOKENS) {
  let total = 0
  for (let i = startIdx; i <= endIdx; i++) {
    const seq = zones.nodes[i]
    total += messageTokens(zones.messageFor ? zones.messageFor(seq) : zones.messages[i], imageTokens)
  }
  return total
}

// 区间里所有图片出现位置的真实价（A4）。拿不到按路由的价就退回固定 800——
// 设计约束的条件：频繁切模型时最坏只是退回固定价，不能报错、不能中断压缩。
function rangeImageTokens(ctx, agent, zones, startIdx, endIdx, log) {
  const images = []
  // 只给"这次请求里真会出现"的图片定价（回归修复）：宿主图片离线化是 message 投影，
  // 投影之后请求里已经没有 image 块了，按原始事件里的图定价会让回执虚高、savedTokens 变负。
  // 投影可用（aligned 且与节点等长）时以投影为准，否则退回逐节点精确映射。
  const projected = zones.aligned === true && Array.isArray(zones.messages) && zones.messages.length === zones.nodes.length
    ? zones.messages
    : null
  for (let i = startIdx; i <= endIdx; i += 1) {
    const seq = zones.nodes[i]
    const message = projected ? projected[i] : (zones.messageFor ? zones.messageFor(seq) : zones.messages[i])
    const content = message && Array.isArray(message.content) ? message.content : []
    for (const block of content) if (block && block.type === 'image') images.push(block)
  }
  if (!images.length) return { count: 0, tokens: 0 }
  const route = (zones && zones.route) || routeOf(agent, null) || {}
  const prices = imagePrices(ctx, route, images, log)
  const tokens = prices ? prices.reduce((a, b) => a + b, 0) : images.length * IMAGE_TOKENS
  return { count: images.length, tokens }
}
// L1/L0 交界声明：块正文里最后一句"其下是什么"。
// 只有 l0 的产品需要——它下面紧接着就是原文区；l1/l2/l3 的产品不产生新的 L0 边界。
// 为什么必须写：压 l0 时，原本标着"下一轮 T16"的轮次标记会被一起折进这块
// （它按表层下标属于 T15，区间必须连续，躲不掉），交界处就再也没有轮号了。
// 措辞用"本块写就时"而不是"以下是"：以后 T16–T18 再被压成第二块时，这块会落在
// 第二块正上方，那句"其下是原文区"就不再是当前事实；加了"写就时"它就永远是历史陈述。
export function boundaryLine(key, to, zones) {
  if (key !== 'l0') return ''
  const m = /^T(\d+)$/.exec(String(to || '').trim())
  if (!m) return ''
  const toTurn = Number(m[1])
  // 别写死 to+1：T(to+1) 可能是空轮（有 turn/start、没有任何表层节点，比如上一轮被取消），
  // 那样模型照着这个号去写 to，`resolveTurnAnchor` 会判"第 N 轮在表层上找不到原文"，
  // 白烧一次调用（回归修复）。所以取"块后第一个真的还有原文的轮"。
  let next = toTurn + 1
  const raw = zones && zones.zones ? zones.zones.l0 : null
  if (Array.isArray(raw)) {
    const after = raw.filter((n) => n && typeof n.turn === 'number' && n.turn > toTurn)
    if (after.length) next = after[0].turn
  }
  return `\n（本块写就时，其下是原文区，第一条原文轮次为 T${next}）`
}

// 块头自带元信息：插件以后不需要任何台账就能知道它是哪一层、盖了哪些轮。
//   〔L2｜T16–T19｜ev 4121–4390〕标题
//
// 图片台账：压掉一块之后，那块里的图片在模型眼里就彻底消失了（宿主的图片离线化只处理
// "最老的图片"，不会因为压缩而单独记一笔）。所以在块正文末尾留一行"这块里有几张图、事件号
// 是多少"，需要看图时能按事件号取回。没有图片时不写这一行——绝大多数块都没有。
// 外来检查点（宿主压缩写的块）块头里没有我们的 `ev`，但它正文的台账行写着事件号范围。
// 折叠这种块时如果不把它并进来，新块头与取回线索会把那一整段历史漏掉（回归修复）。
// 只认〔…〕包起来的台账行，并取**最后一条**：摘要正文里随口写一句「事件号 5000」
// 不能把块头的 ev 上界拉宽（回归修复）。
// 两类台账共用「这块压掉了」前缀：消息台账写「压掉了 12 条」，图片台账写「压掉了 2 张图片」。
// 只认"条消息 / 个字块"那一条，否则块正文里靠后的图片台账会把事件号范围带偏（回归修复）。
const TEXT_EV_RE = /〔这块(?:压掉了 \d+ 条消息|并掉了 \d+ 个字块)[^〕]{0,80}?事件号\s*(\d+)\s*(?:[–-]\s*(\d+))?/g
function ledgerEvents(text) {
  const out = []
  const s = String(text || '')
  TEXT_EV_RE.lastIndex = 0
  let m
  while ((m = TEXT_EV_RE.exec(s)) !== null) {
    const a = Number(m[1])
    const b = m[2] === undefined ? a : Number(m[2])
    if (Number.isFinite(a) && Number.isFinite(b)) out.push(a, b)
  }
  // 有多条就取最后一条（台账总在块尾）；前面的匹配可能来自摘要正文
  return out.length ? out.slice(-2) : null
}

// raw 节点的 originSeq/originEndSeq 才是原文事件号范围：原位替换的副本拿到新 seq，
// 它自己的 sourceEventSeqs 仍指向原文；折叠注可能一条节点同时盖住 call 与 result 两个号。
// 旧的手搓 zones / 没有 zones.l0 的调用方退回节点 seq。
function rawOriginRangeBySeq(zones) {
  const out = new Map()
  const rawNodes = zones && zones.zones && Array.isArray(zones.zones.l0) ? zones.zones.l0 : []
  for (const node of rawNodes) {
    if (node && typeof node.seq === 'number' && typeof node.originSeq === 'number') {
      const hi = typeof node.originEndSeq === 'number' ? node.originEndSeq : node.originSeq
      out.set(node.seq, [node.originSeq, hi])
    }
  }
  return out
}

function imageSeqs(zones, shadowedSeqs) {
  const out = []
  let count = 0
  if (!zones || typeof zones.messageFor !== 'function') return Object.assign(out, { count: 0 })
  const LEDGER_RE = /这块压掉了 (\d+) 张图片（事件号 ([^）]*)）/
  const rawOrigins = rawOriginRangeBySeq(zones)

  for (const seq of shadowedSeqs) {
    let msg = null
    try { msg = zones.messageFor(seq) } catch { msg = null }
    if (!msg || !Array.isArray(msg.content)) continue
    if (msg.content.some((part) => part && part.type === 'image')) {
      out.push((rawOrigins.get(seq) || [seq])[0])
      // 张数按**图片块**数，不按消息数：一条消息带 3 张图就是 3 张。
      // 成本侧（rangeImageTokens/costOfMessage）本来就是按块累加的，这里少算会让
      // 「台账写 2 张、省钱按 5 张算」，模型按台账也找回不全（隔离实验抓到的缺陷）。
      count += msg.content.filter((part) => part && part.type === 'image').length
      continue
    }
    // 合并旧块时图片台账要往下传（回归修复）：图片本体早就在上一层被压掉了，
    // 只留下块尾那行"事件号 …"。不接手的话，L1 并成 L2 之后这些图片就再也点不到名。
    // 张数取上一层的总数（hit[1]），不是"它列出来的几个号"——上层只列前 6 个，
    // 按号数重算会把 100 张缩成 6 张（回归修复）。
    // 只有"我们自己的块"才认台账句：正文里引用同一句话都是模型写的散文，
    // 拿它当台账会产出互斥的两个事件号区间（回归修复）。
    const text = msg.content.map((part) => (part && part.type === 'text' && part.text) || '').join('')
    const info = zones.info && zones.info.get ? zones.info.get(seq) : null
    // 认"我们自己的块"：有 info 就以 info 为准；退化的桩/老数据没有 info 时，
    // 只有块头形态（〔L1｜…〕）才算——纯正文里的引用不算。
    const looksBlock = info ? info.kind === 'block' : /^〔L[123]｜/.test(String(text).trim())
    if (!looksBlock) continue
    // 台账总在块尾，模型摘要里引用的同形句子永远在它前面：有多条就取最后一条，
    // 不能拿 exec 的第一处匹配把真正的块尾台账吞掉。
    const matches = [...text.matchAll(new RegExp(LEDGER_RE.source, 'g'))]
    const hit = matches.length ? matches[matches.length - 1] : null
    if (!hit) continue
    const inherited = Number(hit[1])
    count += Number.isInteger(inherited) && inherited > 0 ? inherited : 0
    for (const piece of hit[2].split(/[、,，\s]+| 等/)) {
      const n = Number(piece)
      if (Number.isInteger(n) && n > 0) out.push(n)
    }
  }
  const seqs = [...new Set(out)]
  // 数量挂在数组上：台账行只列前 6 个号，但"有几张"必须一直是真数。
  seqs.count = count
  return seqs
}

// 台账行的拼装单独抽出来，好让测试直接断言"有图才写、写的是哪几个事件号"。
export function imageLedger(zones, shadowedSeqs, config) {
  const seqs = imageSeqs(zones, shadowedSeqs)
  const count = typeof seqs.count === 'number' ? seqs.count : seqs.length
  // 台账行也是块正文的一部分，跟块尾同一套口径（回归修复）。
  const line = count === 0
    ? ''
    : `\n\n〔这块压掉了 ${count} 张图片（事件号 ${seqs.slice(0, 6).join('、')}${count > 6 ? ' 等' : ''}）。${retrievalHintTool(config)}〕`
  return { seqs, count, line }
}

// 块尾的取回线索：只写真的原文事件号，别把"块写入时的新事件号"当成原文号。
// 取回线索：默认点名 session_event_read（装了会话搜索才有）。用户把 requireSessionQuery 关掉，
// 正是为了"没装也照常用"——那时候点名一个不存在的工具，等于教模型去撞一次失败（回归修复）。
// 两段分开：**"原文还在"永远要说**（安抚是免费的事实），只有"用哪个工具读"才看开关
// （回归修复）。
function retrievalKeep() {
  return '原文还在日志里。'
}

function retrievalToolName(config) {
  return config && config.requireSessionQuery === false ? '' : '用 session_event_read 按事件号读。'
}

function retrievalHintTool(config) {
  return retrievalKeep() + retrievalToolName(config)
}

function retrievalLine(key, shadowedSeqs, live, config) {
  const tail = retrievalHintTool(config)
  if (key === 'l0') {
    // 端点要落在"真有正文"的节点上：空派生节点也占事件号，指向它等于让人去搜一条空气。
    const body = shadowedSeqs.filter((seq) => {
      const meta = live && live.info && typeof live.info.get === 'function' ? live.info.get(seq) : null
      return !meta || meta.kind !== 'empty'
    })
    const list = body.length ? body : shadowedSeqs
    // 原位替换（宿主 pruner）节点的 seq 不是原文事件号；readZones 给 raw 节点
    // 留了 originSeq（来源事件链的第一个原文号）。块头 ev 已经用它，块尾不能另写
    // 一套区间，否则模型按块尾 session_event_read 会读到本轮还没压掉的事件。
    const origins = rawOriginRangeBySeq(live)
    let first = Infinity
    let last = -Infinity
    for (const seq of list) {
      const [lo, hi] = origins.get(seq) || [seq, seq]
      if (lo < first) first = lo
      if (hi > last) last = hi
    }
    // 条数也要按"真有正文"的节点算：端点跳过了空节点、条数却把空气算进去，
    // 就成了"37 条消息（事件号 12–48）"而中间其实只有 30 条（回归修复）。
    return `\n\n〔这块压掉了 ${list.length} 条消息（事件号 ${first}–${last}）。${tail}〕`
  }
  const evs = []
  let blocks = 0
  let unknownBlocks = 0
  for (const seq of shadowedSeqs) {
    const meta = live.info && typeof live.info.get === 'function' ? live.info.get(seq) : null
    if (!meta || meta.kind !== 'block' || !meta.block) continue
    blocks += 1
    if (Array.isArray(meta.block.events) && meta.block.events.some((ev) => typeof ev === 'number')) {
      for (const ev of meta.block.events) if (typeof ev === 'number') evs.push(ev)
    } else {
      const parsed = ledgerEvents(meta.block.text)
      if (parsed) for (const ev of parsed) evs.push(ev)
      else unknownBlocks += 1
    }
  }
  if (!evs.length) {
    // 全都读不出事件号时也不能装没事：块尾必须交代"这一段没有索引"，否则模型会以为
    // 这块压根没盖到历史内容（SPEC §4.8 的登记例外）。
    // 用词要分清：一块都没读懂就是"这 N 块"，只漏了一部分才说"另有 N 块"（回归修复）。
    const blind = unknownBlocks
      ? unknownBlocks === blocks
        ? `（这 ${blocks} 块的事件号在块头里都没有记录，只能从日志里找）`
        : `（另有 ${unknownBlocks} 块的事件号在块头里没有记录，只能从日志里找）`
      : ''
    // 交代盲区的话放在"原文还在"之前：先说清"索引缺了一半"，再说"原文没删"（G3）。
    return `\n\n〔这块并掉了 ${blocks} 个字块。${blind}${tail}〕`
  }
  const first = Math.min(...evs)
  const last = Math.max(...evs)
  const caveat = unknownBlocks ? `（另有 ${unknownBlocks} 块的事件号在块头里没有记录，只能从日志里找）` : ''
  return `\n\n〔这块并掉了 ${blocks} 个字块，它们合计压掉事件号 ${first}–${last}。${caveat}${tail}〕`
}

function frame(key, title, body, shadowedSeqs, zones, session, swallowed) {
  const tier = key === 'l0' ? 1 : key === 'l1' ? 2 : 3
  let lo = null, hi = null, evLo = null, evHi = null
  let turnsUnknown = false
  // 无主原文（首界标之前的节点）没有轮号：它的下界就是"未知"，不能拿别的节点的轮号顶上去。
  let loUnknown = false
  let evUnknown = false
  // 吸收过"事件号上界只是下限"的块（块头写过 `ev …+`）：新一代也必须继续带 `+`，
  // 否则界限会被越传越窄。
  let evOpen = false
  for (const seq of shadowedSeqs) {
    const entry = zones.info.get(seq)
    let turns = null, events = null
    if (entry && entry.kind === 'block') {
      turns = entry.block.turns
      // 无主原文压出来的块，下界是 `null`。再压一次时不能把它当成"有一个未知的上界"
      // （那会写出 `T2+`：下界谎报成 T2、`+` 也是假的，还会被后代继承）。
      // 下界未知 = loUnknown；上界仍然准，所以只把 hi 留给通用循环（回归修复）。
      if (Array.isArray(turns) && turns[0] === null) {
        loUnknown = true
        turns = typeof turns[1] === 'number' ? [turns[1], turns[1]] : turns
      }
      events = entry.block.events
      // 外来块的 events 是 [null, null]（有数组、没有数字），也要走"从正文台账补"这条路。
      if (!Array.isArray(events) || !events.some((ev) => typeof ev === 'number')) {
        const parsed = ledgerEvents(entry.block.text)
        if (parsed) events = parsed
        else evUnknown = true
      }
      // 旧块头写过 `ev …+`：上界本来就只是下限，新一代继续带 `+`。
      if (entry.block.eventsOpen) evOpen = true
      // 块头带 `+`：说明这块吸收过轮号未知的内容，它写的 hi 只是下限。
      // 再把它吸收一次时，新一代的块头必须继续带 `+`，否则界限会被收窄、越传越窄。
      if (entry.block.turnsOpen) turnsUnknown = true
    } else if (entry && entry.kind === 'empty') {
      // 空派生节点：没有轮次可归，但确实占了这一个事件号——只把事件号算进范围，不动轮号。
      events = [seq, seq]
    } else {
      const raw = zones.zones.l0.find((n) => n.seq === seq)
      if (raw) {
        // 无主原文：下界未知（loUnknown），但**上界仍然准确**——它不是"可能更宽"，
        // 所以不该打 `+`（`+` 留给吸收过 turnsOpen 的块）。回归修复。
        if (typeof raw.turn === 'number') turns = [raw.turn, raw.turn]
        else loUnknown = true
        events = [raw.originSeq, typeof raw.originEndSeq === 'number' ? raw.originEndSeq : raw.originSeq]
      }
    }
    if (turns) {
      for (const t of turns) {
        if (typeof t === 'number') { lo = lo === null ? t : Math.min(lo, t); hi = hi === null ? t : Math.max(hi, t) }
        else turnsUnknown = true
      }
    }
    if (events) {
      for (const e of events) if (typeof e === 'number') { evLo = evLo === null ? e : Math.min(evLo, e); evHi = evHi === null ? e : Math.max(evHi, e) }
    }
  }
  // 切点跨过缺失的轮（`swallowed`）：那些轮的内容确实被压进来了，但没有自己的边界。
  // 块头不把它们算进来的话，这块明明含着 T3 的内容、却写"轮 1–2"，地图和下一代判断
  // 都会按更窄的范围理解——回归修复抓到的"永久低报覆盖面"。
  // 做法：把被跨过的轮号并进 hi（它们的边界未知，所以同时打 `+`，表示"至少到此、可能更宽"）。
  if (Array.isArray(swallowed) && swallowed.length) {
    for (const t of swallowed) {
      if (typeof t !== 'number') continue
      lo = lo === null ? t : Math.min(lo, t)
      hi = hi === null ? t : Math.max(hi, t)
    }
    turnsUnknown = true
  }
  // 吸收进来的块里只要有一块不知道自己盖了哪些轮（外来检查点、旧版本写的块），
  // 块头就写成 `T16–T19+`：加号表示"至少到这里，实际可能更宽"。
  // 不标的话，块头会报得比实际窄，之后 l0 的越界检查（块头 hi > to 就拒）就看不见它，
  // 会把不在 to 名下的轮次一起吸进新摘要——静默多压，而且错会被下一代块继承下去。
  // 下界未知（块里含"首界标之前的无主原文"）时不能只写 `T?`——上界其实是知道的，
  // 写 `T?–T2` 才诚实：模型既知道盖到哪一轮，也知道更早还有东西（回归修复）。
  const turnPart = loUnknown || lo === null
    ? (hi === null ? 'T?' : `T?–T${hi}`) + (turnsUnknown ? '+' : '')
    : (lo === hi ? `T${lo}` : `T${lo}–T${hi}`) + (turnsUnknown ? '+' : '')
  // 混进过「事件号读不出来」的块：ev 上界同样只是下限，与轮号的 `+` 同一约定（回归修复）。
  const evPart = evLo === null ? '' : `｜ev ${evLo}–${evHi}${evUnknown || evOpen ? '+' : ''}`
  const head = `${TITLE_OPEN}L${tier}｜${turnPart}${evPart}${TITLE_CLOSE}${title}`
  return `${head}\n${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}${body}${SUMMARY_CLOSE_TAG}`
}



function fail(reason, partial) {
  // 万一真写到一半断了：把"哪几层已经进去了"直接写进给人看的话里，
  // 不能只说"整批没写"——那会让模型和人都以为表层没变，接着拿旧地图去压。
  const done = Array.isArray(partial) && partial.length
    ? partial.map((r) => r && r.key ? r.key : '?').join('、')
    : ''
  const text = done ? `${reason}\n（注意：${done} 这几层已经写进会话表层了，旧地图作废，照本次结果里附的新地图再继续。）` : reason
  // 只要已经落地过任何一层，就必须让调用方知道（`applied`）——否则增长基线不重设，
  // "又长了"这条提醒会被饿死到用量重新长过旧峰值（回归修复）。
  return { ok: false, reason: text, partial: partial || [], applied: Array.isArray(partial) && partial.length > 0 }
}
