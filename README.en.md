# Ebbing Context

[![test](https://github.com/Light-EI/dsh-ebbing-context/actions/workflows/test.yml/badge.svg)](https://github.com/Light-EI/dsh-ebbing-context/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[中文](README.md) | **English**

**A layered context-compaction plugin for DSH that simulates memory decay.**

The model decides where to compress and writes the summaries itself; the plugin only writes session events the host already understands, degrading old content step by step into coarser representations:

```
raw text (verbatim) → L1 block (conclusions and data of a span) → L2 block → L3 block (keywords and sentences only)
```

The older it is, the coarser it gets — but **nothing is ever deleted**. The raw text stays in the session log and can be retrieved by event number with the session-read tool (`session_event_read`); full-text search is optional.

`ebbing` means "fading away": whether to compress, and how far, is the model's own decision under context pressure — not a scheduled job.

> **Status**: 0.2.33 is an unpublished candidate (2026-12-21): fixes host-skipped empty message nodes blocking L1/L2/L3 compression — empty nodes are transparent to range purity checks while remaining in the shadowed event-number range and retrieval clues; it also hardens exact-mapping guards (rejecting the exact path when counts match but nodes are misaligned), degraded-path cost estimation and map wording. The compatibility ceiling remains `<=0.3.0-rc.4`; configuration, thresholds and cascade are unchanged. 0.2.32 is the latest published release (2026-12-20), tightening the compaction-prompt wording: decide what to compress by whether it will be needed in the foreseeable future; an old block that has completed its own task but is still needed by the active task is kept. The l1/l2/l3 map rows drop repeated `to=1`/maximum-end emphasis, use a uniform budget formula, and fix the duplicate `to=1` at `max=1`. Prompt and docs only; the peer ceiling remains `<=0.3.0-rc.4`, with no changes to compression checks or configuration. 0.2.31 is the previous release (2026-12-18), adding source-level DSH 0.3.0-rc.4 compatibility (peer ceiling `<=0.3.0-rc.4`): rc.4 is four commits after rc.3; the host's Bash tool accepts an omitted `description` at execution time (the model schema still requires it), with matching terminal-card and test updates; EC consumes neither tool-bash nor ui-tool, so runtime code is unchanged. 0.2.30 is an earlier release (2026-12-16): DSH 0.3.0-rc.3 compatibility (peer ceiling `<=0.3.0-rc.3`), where rc.3 tightens the official Chat preset's native tool registry to `web_search`/`web_fetch` only, so EC's two tools are absent and zero-trace takes the `tools-missing` path (still a no-op, no writes). 0.2.29 is an earlier release (2026-12-14): DSH 0.3.0-rc.2 compatibility (peer ceiling `<=0.3.0-rc.2`), with no runtime code changes. 0.2.28 is an earlier release (2026-12-13): DSH 0.3.0-rc.1 compatibility (projection read face falls back `getProjections` → `snapshot` → `stateOf`), zero-trace handling for the official Chat preset, and the `presetSync` home-patch guard; it also includes the 0.2.27 keepTurns work and alpha.1 adaptation. Feature-complete, with all **806 tests across 16 files** green. Within the DSH 0.3.0 line, real-machine compaction has been verified only on rc.1 with 0.2.28; rc.2/rc.3/rc.4 have not been smoke-tested on a real host. What is missing is a **reproducible verification record** — the maps, logs and before/after comparisons were not archived. Target host: DSH 0.2.1-rc.3 ~ 0.3.0-rc.4 (compatibility ceiling 0.3.0-rc.4; newer hosts are rejected at install time). The rc.1/rc.2/rc.3/rc.4 desktop builds bundle Electron 44.11.5, whose embedded Node 24.22.3 satisfies its `^24.22.3 || >=26.13.1` engine; the PATH Node is not the runtime DSH uses for plugins. rc.1 has been installed on this machine and passed map/real-compression/presetSync-write checks (mixed restrict tree etc. still unverified); rc.2/rc.3/rc.4 have not been smoke-tested on a real host. Back up your profile first and try it in a fresh session.
> Per-version changes: [CHANGELOG](https://github.com/Light-EI/dsh-ebbing-context/blob/main/CHANGELOG.md).

---

## How it works

- **Two tools + one command**: `context_map` (layer structure and usage), `compress` (perform one compaction), `/context-status` (read-only, same map).
- **Key name = the layer to compress**: `l0` compresses raw text → L1 blocks; `l1` compresses L1 → L2; `l2` compresses L2 → L3; `l3` folds the whole L3 region into one block (the only key without `to`).
- **`to` must be copied from the map**: `l0` takes a turn number (`T` + the real turn from the map); `l1`/`l2` take the 1-based block index within that region. A wrong value is rejected, and the rejection carries a refreshed map.
- **Cascade**: when compressing a deeper layer, every shallower layer that can still be compressed must be given in the same batch, otherwise the whole batch is rejected (the prefix cache is invalidated only once).
- **Zero ledger**: no database; layers are recomputed from the session surface every turn, and a block's identity is its first line `〔L1｜T16–T19｜ev 4121–4390〕title`. Growth-reminder baselines/thresholds and the two turn numbers used for the current scenario are kept in `DSH_HOME/logs/ebbing-context-state/<sessionId>.json`, so they survive a restart; delete it to start over.
- **Turn markers**: at the end of every turn the plugin writes a small `〔轮次标记〕下一轮 T57` message, so after turns are compacted you can still see which turns a block covers. It is written by the plugin, not by the user; the system prompt says so.
- **Reminds, never acts**: a 75% line crossing is reminded inline in the current step (root and subagent alike); root growth/quota reminders wake the model at the end of the turn; subagent growth/quota reminders are inline at turn start. Every reminder carries a fresh map. It never compresses by itself and never pushes you toward `/compact`.
- **Zero trace in unsupported sessions**: **on supported hosts**, under PTC, Chat (a `complete` persona), Minimal, or a host without event-by-number readback, the two tools are hidden, the prompt section is empty, all hooks are no-ops, and no session node is written. If the host has neither `when` nor `restrict`, the tools may remain visible, but `execute` rejects with `host-hide-unavailable`.

0.3.0 ships five official Web presets: **Standard, Chat, Creator, PTC, and Minimal**. Chat is an official preset on the same level as PTC/Minimal; EC works in Standard/Creator and qualifying custom presets, and is a no-op in Chat (`persona.complete`), PTC, and Minimal.

The full design (layer model, cascade, protection boundaries, configuration, host contracts, limitations) is in [docs/SPEC.md](https://github.com/Light-EI/dsh-ebbing-context/blob/main/docs/SPEC.md) (currently in Chinese).

---

## Install

> Published on npm (0.2.32): `dsh plugin add dsh-ebbing-context` (or `npm install dsh-ebbing-context`). The three methods below still work.

**Method 1: from npm (recommended)**

```bash
dsh plugin add dsh-ebbing-context
```

**Method 2: from a source checkout**

```bash
git clone https://github.com/Light-EI/dsh-ebbing-context.git
dsh plugin add ./dsh-ebbing-context
```

**Method 3: mount into the profile manually**

1. Put the repository contents into the profile's `node_modules/dsh-ebbing-context/`
2. Add a `dsh-ebbing-context:` line to the profile's `cordis.patch.yml` (path rules are in [docs/SPEC.md](https://github.com/Light-EI/dsh-ebbing-context/blob/main/docs/SPEC.md)).
3. Restart DSH

After installing, confirm three things: the plugin card shows **running**, both `context_map` / `compress` tools are present, and `/context-status` renders the map.

**Uninstall** (`dsh plugin remove dsh-ebbing-context` leaves two more steps):

1. Open the profile's `cordis.patch.yml` and delete the `dsh-ebbing-context` section (including any `config` you changed in the panel). If you leave it, every start prints a warning on stderr about a patch pointing at a missing entry — harmless, but it keeps printing.
2. The log lives at `$DSH_HOME/logs/ebbing-context.log` (plus `.1` when rotated). Uninstalling does not delete it; remove it manually once you no longer need it for troubleshooting.
3. If you enabled `presetSync`, a normal disable/uninstall restores the two preset overrides; deleting the plugin directory or uninstalling offline cannot, so remove those overrides manually.
**Optional: disable the host's built-in auto-compaction for Standard/Creator** (`presetSync`, off by default). When enabled, the plugin rebuilds `preset-standard` / `preset-cordis` from the current official DSH configuration at startup or when presets reload, and only additionally sets `compaction-basic.auto` to `false`; this mirrors the **entire config** of those presets, so it overwrites all your edits to those two presets (including fields other than `auto`, and keeps overwriting them on startup/reload). Custom presets are unaffected; **it writes only those two preset rows and does not touch other profile rows (for example `llm-*` or the top-level `skill-filesystem`); an item written inside those two presets' `config.plugins` belongs to the target row and is overwritten**. If `<DSH_HOME>/cordis.patch.yml` mentions either preset row, or cannot be read, the feature skips entirely and writes nothing global (`preset-sync-home-patch-unsupported` / `preset-sync-home-patch-unreadable`); therefore, while the home patch is present, turning the option off does not restore either—remove the home patch or the two profile overrides manually first. Turning the option off, disabling, or uninstalling through DSH restores the configuration from before it was enabled: if there was no override, the presets return to official; if there was an override, that override is restored; edits made while it was on are also rolled back. Deleting the plugin directory or uninstalling offline cannot run the restore. Requires host `configEditor`. After installing/reloading the plugin at runtime, restart DSH before `presetSync` can take effect.

**Exception**: under PTC, Chat, minimal presets, or custom presets that do not enable the DSH basics this plugin needs, the plugin does not run; do **not** turn off native auto-compaction there — it is the only automatic fallback. A one-time notice at first install explains the default and the overwrite behavior, and suggests turning it on.

---

## Configuration

18 items (`triggerPct`, `keepTurns`, `presetSync`, `pruneFirst`, `foldCallRecord`, `requireSessionQuery`, `reservedTokens`, `budget.*`, `segment.*`, `title.maxTokens`, `notice.*`), edited in Settings → Ebbing Context (the dedicated settings page) or the plugin row's detail page; changes take effect only after you click "Save".

Defaults, meanings and rejection rules are in [docs/SPEC.md](https://github.com/Light-EI/dsh-ebbing-context/blob/main/docs/SPEC.md) (Chinese).

---

## Dependencies and boundaries

- Requires the host to provide `agent/pre-step`, `agent/turn-stopping`, `agent/followup` and the session-surface API.
- By default it requires the session-read tool `session_event_read`; if raw text cannot be retrieved, compression is disabled. `session_search` / `session_event_search` are optional full-text search extras.
- It only performs paired replacements or edits the body of a `tool/result`; it never deletes a single node.
- No network and no telemetry. It does not read arbitrary files; the optional `presetSync` only reads `<DSH_HOME>/cordis.patch.yml` to detect a conflict.

## Known limitations

- Parallel tool calls are not folded (and their results are not rewritten); the summary body stays in the context as an argument; the tool description asks you to send `compress` alone.
- Folding happens only before the next request goes out; a call that misses that window is not folded, and its record stays as is.
- Only one `compress` call is allowed in one assistant message; a second one rejects the whole batch.
- Image content is not retrievable by the plugin; the image ledger keeps only the first 6 event numbers (the count is exact).
- `presetSync` is a full preset override: enabling it overwrites edits to Standard/Creator; normal disable/uninstall restores the pre-enable state, but deleting the directory or uninstalling offline cannot.
- If both turn-outline sources disagree and each is non-monotonic (out-of-order turns/events), the plugin reports a red error and stops working on this conversation until it is fixed (turn the plugin off to keep using the history). Missing turns are not corruption: they are repaired with turn markers; if repair fails, only the block header label gets coarser, and the cut still stays on a real boundary.
- Subagents participate by default (can be turned off); they also see compacted surfaces and need turn markers to know which turns a block covers.
- Region usage is self-estimated by the plugin (about 0.6 token per Chinese character, 0.3 per English character); it tracks the host's meter closely but can differ by a few percent.
- The one-time first-install notice is stored in `localStorage`; clearing it or using another browser may show it again.

## License

MIT.

The wording of the checkpoint preamble (`This is an automatically generated checkpoint …`) and the `<compacted-summary>` / `</compacted-summary>` boundary labels is copied from DSH's `@deepseek-ai/dsh-compaction-basic` (MIT) — the host UI and log parser identify checkpoints by these exact bytes. No other code is copied.

## Contributing

Issues / PRs are welcome. Before you start, read the "host contracts" section of [docs/SPEC.md](https://github.com/Light-EI/dsh-ebbing-context/blob/main/docs/SPEC.md); those contracts are the precondition for correctness.
