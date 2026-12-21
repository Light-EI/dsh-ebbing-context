# Ebbing Context

[![test](https://github.com/Light-EI/dsh-ebbing-context/actions/workflows/test.yml/badge.svg)](https://github.com/Light-EI/dsh-ebbing-context/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**中文** | [English](README.en.md)

**模拟记忆衰退的 DSH 分层上下文压缩插件。**

模型自己决定压哪里、自己写摘要；插件只把四条宿主本来就认识的会话事件写进日志，把旧内容一层层降成更粗的表示：

```
原文（逐字）  →  L1 块（一段的结论与数据）  →  L2 块  →  L3 块（只剩关键词句）
```

越旧的内容分辨率越低，但**从来没有被删掉**——原文仍在会话日志里，装了「会话搜索」插件就能按事件号取回。

名字里的 `ebbing` 是“渐渐消退”。它模拟的是记忆的自然衰退，不是曲线、也不是定时任务：降不降、降多少，由模型看着上下文压力自己决定。

---

## 状态（0.2.33 未发布候选）

代码完整，测试全绿（`blocks` 150 / `callfold` 25 / `client` 33 / `client-render` 54 / `compress` 49 / `compress-e2e` 139 / `config` 28 / `imageprice` 19 / `log` 7 / `map` 71 / `mode` 26 / `preset-sync` 24 / `prestep` 125 / `scope` 7 / `state` 41 / `usage` 8，共 806 项）。**0.2.33 是未发布候选（2026-12-21）**：修复宿主跳过的空消息节点阻断 L1/L2/L3 压缩的问题——空节点对区间纯度检查透明，但仍计入被遮蔽事件号范围与取回线索；同时补精确映射守卫（条数相同但错位时也拒绝精确路径）、退化路径成本估算与地图说明。兼容上限仍为 `<=0.3.0-rc.4`，不改配置、阈值或级联。**0.2.32 是当前已发布版本（2026-12-20）**：压缩提示词收口——压不压看“可预见未来是否还需要”，旧块自身已闭环但当前任务仍需要也留下；地图 l1/l2/l3 行去掉 `to=1`/最大号等两端强调、统一预算公式并修复 `max=1` 重复；仅提示词与文档改动，兼容上限仍为 `<=0.3.0-rc.4`，不改变压缩判定与配置。**0.2.31 是上一版（2026-12-18）**：新增 DSH 0.3.0-rc.4 源码级兼容（peer 上限 `<=0.3.0-rc.4`）；rc.4 相对 rc.3 只有 4 个提交；宿主 Bash 工具执行时支持省略 `description`（模型 schema 仍要求），并同步终端卡片展示与测试，EC 不消费 tool-bash/ui-tool，运行时代码未变。**0.2.30 是更早一版（2026-12-16）**：新增 DSH 0.3.0-rc.3 源码级兼容（peer 上限 `<=0.3.0-rc.3`）；rc.3 把官方 chat 的 native tool registry 收紧为只放行 `web_search`/`web_fetch`，EC 的两个工具不进入其装配结果，零痕迹路径先判 `tools-missing`（仍 no-op、无写入）；EC 消费的其余接缝未变。**0.2.29 是更早一版（2026-12-14）**：新增 DSH 0.3.0-rc.2 兼容（peer 上限 `<=0.3.0-rc.2`），无运行时代码改动；**0.2.28 是更早一版（2026-12-13）**：rc.1 兼容、chat 零痕迹判定与 `presetSync` home patch 安全护栏，包含 0.2.27 的 `keepTurns` 收口与 alpha.1 适配。完整版本史见仓库 `CHANGELOG.md`。

真机上碰到过、已经修掉的三个问题：

- 0.1.0：`compress` 的参数 schema 用了布尔 `required`，provider 直接拒整个请求（`Invalid schema for function 'compress'`）。
- 0.1.2 及以前：监听 `agent/turn-stopping` 时误用了 waterfall 的 `next`，每轮收尾抛 `next is not a function`（内容不丢，但收尾叫醒失效）。
- 0.1.11：安装模板里 `notifySubagents` 缩进错层，照模板装会启动失败——0.1.12 已修并会把老配置就地迁移。

装的时候建议：先备份 profile；装完看插件卡片是否「运行中」；确认 `context_map` / `compress` / `/context-status` 都在；先拿新会话试，别拿长会话试。

目标宿主：**DSH 0.2.1-rc.3 ~ 0.3.0-rc.4（0.2.33/0.2.32/0.2.31 的上限；0.2.30 只到 0.3.0-rc.3；0.2.29 只到 0.3.0-rc.2；0.2.28 只到 0.3.0-rc.1；0.2.27 只到 0.3.0-alpha.1；0.2.26 只到 0.2.3-alpha.4；0.2.22 只到 0.2.3-alpha.2，0.2.21 及更早只到 0.2.2-rc.5）**。rc.1/rc.2/rc.3/rc.4 桌面版自带 Electron 44.11.5（内置 Node 24.22.3，满足 `^24.22.3 || >=26.13.1`），PATH 上的 Node 24.15.0 不是 DSH 插件运行时，不能用它判断能否安装；rc.1 已在本机实装并跑通地图/真实压缩/presetSync 写入，rc.2/rc.3/rc.4 尚未真机冒烟。alpha.4 起 `Session` 接口不再声明 `log`，插件走 `snapshotEvents()` 兜底；alpha.1 把投影读口从 `snapshot()` 改名为 `getProjections()`，插件按 `getProjections` → `snapshot` → `stateOf` 回退；rc.3 相对 rc.2 的 98 个提交里 EC 消费的 24 个 package 与 4 个 vendor src 无源代码变化，官方 chat 的 `tool-registry-native allow` 收紧导致 EC 先判 `tools-missing`（no-op 不变）；rc.4 相对 rc.3 的 4 个提交只改 Bash 参数与宿主终端卡片展示，EC 消费面无变化；`ctx.emit`/`Session.create` 未使用。**零痕迹闸门在 0.2.2-rc.4/rc.5 走 `when`；其余已核对宿主（0.2.2-rc.4 之前及 0.2.3-alpha.1 起，含 0.3.0-rc.1–rc.4）走 `restrict`；rc.1 的基本会话已实装，restrict 混合树与 PTC 嵌套仍无真机。** §5.3 四项受控冒烟仍待逐项留证。宿主再出新版后要先核对再升插件，否则会被兼容性闸门拒绝安装（`0.3.0` 正式版及更新版本算新版，会被拒；`0.2.2`/`0.2.2-rc.6` 仍落在带 prerelease 的区间内，会被放行）。

---

## 它怎么工作

- **不支持会话对模型零痕迹**：PTC、极简、聊天模式（complete persona）、自定义 complete persona、缺会话搜索时，**在正常受支持宿主上**，模型工具表里没有 `compress` / `context_map`，系统提示里没有 `ebbing-context` 段；不写标记、提醒、折叠注或状态。判定不看 preset 名字：内置标准/创造，以及任何“native 工具根 + 非 complete persona + 会话搜索可用”的自定义 preset 都正常；PTC/complete/被 restrict/缺搜索则 no-op。`/context-status` 仍可查看“不参与 + 原因”。若宿主连 `when`/`restrict` 都没有，工具可能仍可见，但 execute 会以 `host-hide-unavailable` 拒绝。

0.3.0 的官方 Web 预设共有五个：**标准、聊天、创造、PTC、极简**。聊天是官方预设，和 PTC、极简同级；EC 在标准/创造及符合条件的自定义预设工作，聊天（`persona.complete`）与 PTC、极简一样不工作。
- **两个工具 + 一条命令**：`context_map`（看当前分层结构与占用）、`compress`（执行一次压缩）、`/context-status`（只读，内容和地图一致）。
- **键名 = 要压的那一层**：`l0` 压原文区头部 → 产物是 L1 块；`l1` 压 L1 区头部 → L2 块；`l2` 压 L2 区头部 → L3 块；`l3` 把整个 L3 区压成一块（唯一不写 `to` 的键）。
- **`to` 只能从地图上抄**：`l0` 写轮号（`T19`），`l1` / `l2` 写该区从 1 起的块序号。写错就被拒，拒绝回执里带着刷新后的地图。
- **级联**：压深层时，比它浅、且还能压的层必须在同一批里一起给，否则整批拒绝。这样做是为了只断一次前缀缓存。
- **零数据库**：不建数据库；每轮的层级从 `session.surface.nodes` 现算，块的身份写在块正文第一行（`〔L1｜T16–T19｜ev 4121–4390〕标题`）。增长基线/门槛/到线灯只写一个按会话分文件的小状态（`DSH_HOME/logs/ebbing-context-state/<sessionId>.json`），用于重启续用。
- **轮次标记**：每轮收尾写一条 `〔轮次标记〕下一轮 T57` 的小消息，压掉若干轮之后你仍能看出"这块盖住了哪几轮"。它是插件写的，不是用户说的话；系统提示里已注明。
- **提醒，但不代劳**：占用到 75% 时，插件在当步轮内直接提醒（主/子代理都一样）；增长/区超限时，根会话在轮末叫醒、子代理在每轮开头内联提醒。提醒都附一张新地图——压不压、压哪里，仍由模型决定。它**从不自动压缩**，也不催你敲宿主的 `/compact`。

---

## 安装

**npm 已上架（0.2.32）**：`dsh plugin add dsh-ebbing-context`，或 `npm i -g dsh-ebbing-context` 后从源码目录安装。下面三种方式都可用。

**方式零（npm）**

```bash
npm i -g dsh-ebbing-context
dsh plugin add dsh-ebbing-context
```

**方式一（推荐，源码目录）**

```bash
dsh plugin add "C:\path\to\dsh-ebbing-context"
```

**方式二**：在 profile 的 `cordis.patch.yml` 里加一行 insert：

```yaml
- id: dsh-ebbing-context
  name: ./index.js        # 或包名 dsh-ebbing-context
```

> ⚠️ `name` 只写目录、没写入口文件时，Loader 解析不到会**只写一行日志就放弃**，插件不会启动，界面只显示「未运行」。所以要么用 `dsh plugin add`，要么把 `name` 写成 `./index.js`。

**卸载**：`dsh plugin remove dsh-ebbing-context` 之后还要做两步——删掉 profile 的 `cordis.patch.yml` 里本插件那一节（含你改过的 `config`；不删会每次启动打印一条指向缺失条目的警告），以及按需删除 `$DSH_HOME/logs/ebbing-context.log`（含 `.1`，卸载不会自动删）。若开启过 `presetSync`，正常停用/卸载会还原两个 preset 的覆盖行；直接删插件目录或离线卸载没有代码执行机会，需要手动删覆盖行或把 `auto` 改回。

---

## 配置

设置入口：**系统设置 → 「EC上下文设置」**（英文环境显示为 Ebbing Context），或**侧栏「插件」→ 找到 Ebbing Context → 行详情页**；两处编辑的是同一份配置，改哪边都一样。

18 项，全部是普通配置项，保存在 profile 的 `cordis.patch.yml` 里：

| 分组 | 项 |
|---|---|
| 配额 | `budget.l1` / `budget.l2` / `budget.l3`（各层占实际输入上限的百分比） |
| 单块上限 | `segment.l1` / `segment.l2` / `segment.l3` / `title.maxTokens` |
| 提醒 | `notice.enabled` / `notice.growthTokens` / `notice.growthResetPct`（模型主动拒绝之后门槛重设到原额的百分比，默认 40）/ `notice.notifySubagents`（子代理是否也参与，默认开）/ `triggerPct` |
| 行为 | `keepTurns`（原文区至少留几轮）/ `presetSync`（可选：关闭标准/创造模式的原生自动压缩，默认关）/ `pruneFirst` / `foldCallRecord` / `requireSessionQuery` / `reservedTokens` |

`keepTurns` 有一个运行时例外：当前占用达到总长线（`triggerPct`，默认 75%）时，插件临时按 0 生效，让最近几个已结束轮也进入可压范围；占用回到线下自动恢复配置值。只覆盖本次运行，不写回配置；当前轮永远不可压。

**可选：关闭标准/创造模式的原生自动压缩**（`presetSync`，默认关）。开启后，插件在启动或预设重新加载时按 DSH 官方配置重建 `preset-standard` / `preset-cordis`，只额外把 `compaction-basic.auto` 设为 `false`；它镜像官方配置的**整份 config**，所以会覆盖你对这两个预设的所有手改（包括 `auto` 以外的字段），启动或预设重新加载时继续覆盖。自定义预设不受影响；**它只写这两个 preset 行，不碰其它 profile 行（例如 `llm-*`、顶层的 `skill-filesystem`）；如果某项写在这两个 preset 的 `config.plugins` 内部，它属于目标行，会被覆盖**。检测到 `<DSH_HOME>/cordis.patch.yml` 提到这两个 preset 行、或读不出这份 home patch 时，功能直接跳过、不写全局（`preset-sync-home-patch-unsupported` / `preset-sync-home-patch-unreadable`）；因此 home patch 存在时关闭开关也不会自动还原，需先处理 home patch 或手动删这两个 profile 覆盖行。关闭开关、停用/卸载会恢复开启本功能前的状态：原来没有覆盖就回到官方预设，原来已有覆盖就恢复原覆盖；开启期间的手改也会被这次还原覆盖。直接删插件目录或离线卸载不会执行还原。需要宿主提供 `configEditor`。运行中安装/重载本插件后，`presetSync` 需重启 DSH 才生效。

**例外**：PTC、极简、聊天模式，以及没有开启本插件所需 DSH 基础组件的自定义预设里，本插件不工作；这些预设**不要**关闭原生自动压缩，它是唯一的自动兜底。首次安装会弹一次说明，讲清默认关闭与覆盖行为，建议手动开启；该提示存在浏览器 localStorage，换浏览器或清缓存会再弹。

---

## 依赖与边界

- **需要「会话读回」工具 `session_event_read`**。`requireSessionQuery` 默认为 `true`：一旦按事件号读回原文的能力不存在，`compress` 与 `context_map` 都会拒绝执行并说明原因——宁可上下文大着，也不做不可逆的事。`session_search` / `session_event_search` 是全文检索加分项，不要求存在；想在没有读回工具的情况下也能压，把这个开关关掉（但压掉的原文只能去日志里找）。
- 不依赖任何特定模型；不调用模型。
- 不实现 `ctx.compaction`、不改宿主压缩插件代码、不注册 message projection、不拦截网络。可选的 `presetSync` 只通过 `configEditor` 写 profile 的 preset 覆盖行，默认关闭。

---

## 已知限制

- **不自动压缩**：所有压缩都由模型在对话中主动发起；提醒只负责在轮内/轮首/轮末给地图并让模型决定。
- **同一条消息里只能发一个 `compress`**：这一批里有第二个时整批拒掉（压缩会整段替换表层，两个一起发没法保证先后顺序），回执会告诉模型一个一个来。
- **图片台账只记前 6 个事件号**：张数永远是真数，但编号只列前几个（写全会吃掉几百 token），剩下的要按范围去会话搜索里找。
- **轮次大纲乱序/两源都不可信时整轮报红**：这种真损坏会让本对话停用，只能开新会话或先关掉插件。**缺轮不是损坏**：会先用〔轮次标记〕补，补不上只让块头标签粗一档，切点仍是真边界（`turnNotes` 可查）。
- **区占用是插件自估**：中文 1 字约 0.6 token、英文 1 字约 0.3 token，跟宿主计量通常只差几个百分点，但不是账单口径。
- **并行工具调用不折叠**：同一条助手消息里有兄弟调用时不整段折（会删掉兄弟、留下孤儿返回），摘要正文会作为调用参数留在上下文里。
- **折叠只在下一次请求前**：错过窗口的调用记录不折叠，原样保留。
- **`presetSync` 是完整 preset 覆盖**：开启会覆盖标准/创造的手改；正常停用/卸载会还原，直接删目录/离线卸载不会。首次安装提示存在浏览器 `localStorage`，换浏览器或清缓存会再弹。
- 子代理默认参与（可关）：它们同样会遇到已压缩的表层，没有轮次标记就会误读块覆盖了哪几轮。
---

## 许可与出处

MIT。

插件里检查点前导语（`This is an automatically generated checkpoint …`）与被压内容边界标签（`<compacted-summary>` / `</compacted-summary>`）的**文字**抄自 DSH 自带的 `@deepseek-ai/dsh-compaction-basic`（MIT）——宿主界面与日志靠这段文字识别检查点，必须逐字节一致。除此之外没有复制任何代码。

当前实现的完整规范见 [docs/SPEC.md](https://github.com/Light-EI/dsh-ebbing-context/blob/main/docs/SPEC.md)。

---

## 参与

欢迎开 Issue 与 Discussion：使用中遇到的问题、对分层策略的想法、真机验证结果都很有用。

Pull Request 同样欢迎，但请先开 Issue 说明要改什么——这个插件的多数行为（提示词措辞、拒绝条件、折叠时机）都是针对宿主具体行为定的，改错一处可能让整个会话压不动，所以大改动需要先对齐设计。

本地跑测试（无依赖，Node ≥ 20）：

```bash
npm test
```

同一个测试集在 CI 里跑 Node 20 与 22 两档（见 `.github/workflows/test.yml`）。

安全问题**不要开公开 Issue**，走 [私密报告](https://github.com/Light-EI/dsh-ebbing-context/security/advisories/new)，细节见 [SECURITY.md](https://github.com/Light-EI/dsh-ebbing-context/blob/main/SECURITY.md)。
