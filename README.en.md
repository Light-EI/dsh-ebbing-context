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

> **Status**: 0.2.39 is the current candidate (unreleased, 2026-12-30): it adds an independent minimum compress share for L1/L2/L3 (`minCompressPct`, default 45 each, 0 disables that layer; a layer below its threshold is treated as having no compressible blocks this step, the threshold becomes 0 at the total line, L0 raw text is unaffected) and a repeat line-reminder step (`lineRepeatStepPct`, default 5 percentage points, 0 disables repeats; fixed bands anchored at the line, e.g. 75→80→85, one reminder per band entered, a jump across several bands sends one reminder, falling below the line resets it, and every reminder stays inline with the latest map). Map, reminders, `compress` rejections and cascade, settings and prompts are aligned; the suite has **932 tests across 16 files**. Still a candidate: not released and not installed.
>
> **Latest published release**: 0.2.38 is the latest published release (2026-12-29): source-level DSH 0.4.0-rc.2 compatibility. The rc.2 tag is `dsh-v0.4.0-rc.2` (commit `29eacede0b60be1d4943f53ab40854d55a207ffd`; npm published 2026-12-29T11:51:58.925Z). The complete source-tree comparison with rc.1 has 26,549→26,576 regular files and 587 changed path entries (560 modified, 27 added, 0 deleted). All 672 monitored source/doc/test files in the 24 EC-consumed packages and 4 vendor src roots are byte-identical by SHA-256; the 24 package.json files differ only in their version line; all four vendor directories are unchanged. **No EC production runtime change is required for rc.2 itself.** The only non-UI runtime source change is `util/file-operations` requesting 0644 (subject to umask) instead of 0600 for new text files created by `write`/`apply_patch` on POSIX, plus some chat/sidebar UI and CSS. EC does not call host file tools or `ctx.fs`; the session/tool/compaction/reminder/settings/`presetSync` contracts are unchanged. The peer ceiling is `<=0.4.0-rc.2`; the suite still has **855 tests across 16 files**. rc.2 is not installed here; the current machine has 0.2.37 / DSH 0.4.0-rc.1.
>
> **Previous release**: 0.2.37 (2026-12-27) — source-level DSH 0.4.0-rc.1 compatibility (the 0.2.36 candidate was unreleased and is included), plus fixes for problems found in pre-release checks. The rc.1 check is based on the 53 alpha.2→rc.1 commits and a complete local source-tree comparison: 26,513→26,549 regular files and 831 changed path entries (787 modified, 40 added, 4 deleted; four renames counted as delete + add; 827 full-diff sections on GitHub), with 5,298 insertions and 1,933 deletions. Within the 24 EC-consumed packages and 4 vendor src roots, 47 of 669→672 files changed: 13 src files (11 modified, 2 added), plus tests, README/i18n and tsconfig. **No EC production runtime change was required for rc.1 itself.** The host's compaction summary now forwards the routed `reasoningEffort` when the summary target uses the same route (host-side summary requests only). `MessageSourceMap` declarations moved to `@deepseek-ai/dsh-llm/types`; this is type-only and the runtime root export `createUserMessage` is unchanged. Client-modules graph helpers were moved to a separate file and re-exported with equivalent logic. `session_event_read`, the events EC listens to, the client slots EC uses and the `presetSync` target are unchanged. The 0.2.37 peer ceiling is `<=0.4.0-rc.1`; the suite has **855 tests across 16 files**; rc.1 was not installed at release time. This release also fixes: l0 block headers/tails missing the folded tool-result event number, overflow notices written after cancellation, the map advertising impossible positions at the profit boundary or across empty/missing turns, stale line notices and growth reminders after host overflow compaction, missing accessible names and integer validation in settings, and a quoted fake image ledger shadowing the real one; real-entry regressions were added too. Human messages from the official IM connector (`source.kind='im'`) also count as the user speaking. The 0.2.36 alpha.2 candidate was unreleased and has been superseded.
> Per-version changes: [CHANGELOG](https://github.com/Light-EI/dsh-ebbing-context/blob/main/CHANGELOG.md).

---

## How it works

- **Two tools + one command**: `context_map` (layer structure and usage), `compress` (perform one compaction), `/context-status` (read-only, same map).
- **Key name = the layer to compress**: `l0` compresses raw text → L1 blocks; `l1` compresses L1 → L2; `l2` compresses L2 → L3; `l3` folds the whole L3 region into one block (the only key without `to`).
- **`to` must be copied from the map**: `l0` takes a turn number (`T` + the real turn from the map); `l1`/`l2` take the 1-based block index within that region. A wrong value is rejected, and the rejection carries a refreshed map.
- **Cascade**: when compressing a deeper layer, every shallower layer that can still be compressed must be given in the same batch, otherwise the whole batch is rejected (a layer below its minimum compress share does not count as still compressible; the prefix cache is invalidated only once).
- **Zero ledger**: no database; layers are recomputed from the session surface every turn, and a block's identity is its first line `〔L1｜T16–T19｜ev 4121–4390〕title`. Growth-reminder baselines/thresholds and the two turn numbers used for the current scenario are kept in `DSH_HOME/logs/ebbing-context-state/<sessionId>.json`, so they survive a restart; delete it to start over.
- **Turn markers**: at the end of every turn the plugin writes a small `〔轮次标记〕下一轮 T57` message, so after turns are compacted you can still see which turns a block covers. It is written by the plugin, not by the user; the system prompt says so.
- **Reminds, never acts**: a 75% line crossing is reminded inline in the current step (root and subagent alike); after that, repeat reminders use fixed bands anchored at the line (one per 5 percentage points by default, configurable, 0 disables repeats) and fire when a new band is entered, until usage falls below the line. Root growth/quota reminders wake the model at the end of the turn; subagent growth/quota reminders are inline at turn start. Every reminder carries a fresh map. It never compresses by itself and never pushes you toward `/compact`.
- **Zero trace in unsupported sessions**: **on supported hosts**, under PTC, Chat (a `complete` persona), Minimal, or a host without event-by-number readback, the two tools are hidden, the prompt section is empty, all hooks are no-ops, and no session node is written. If the host has neither `when` nor `restrict`, the tools may remain visible, but `execute` rejects with `host-hide-unavailable`.

0.3.0 ships five official Web presets: **Standard, Chat, Creator, PTC, and Minimal**. Chat is an official preset on the same level as PTC/Minimal; EC works in Standard/Creator and qualifying custom presets, and is a no-op in Chat (`persona.complete`), PTC, and Minimal.

The full design (layer model, cascade, protection boundaries, configuration, host contracts, limitations) is in [docs/SPEC.md](https://github.com/Light-EI/dsh-ebbing-context/blob/main/docs/SPEC.md) (currently in Chinese).

---

## Install

> Published on npm (0.2.38; 0.2.39 is still an unreleased candidate): `dsh plugin add dsh-ebbing-context` (or `npm install dsh-ebbing-context`). The three methods below still work.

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

**Uninstall** (`dsh plugin remove dsh-ebbing-context` leaves three more steps):

1. Open the profile's `cordis.patch.yml` and delete the `dsh-ebbing-context` section (including any `config` you changed in the panel). If you leave it, every start prints a warning on stderr about a patch pointing at a missing entry — harmless, but it keeps printing.
2. The log lives at `$DSH_HOME/logs/ebbing-context.log` (plus `.1` when rotated). Uninstalling does not delete it; remove it manually once you no longer need it for troubleshooting.
3. If you enabled `presetSync`, a normal disable/uninstall restores the two preset overrides; deleting the plugin directory or uninstalling offline cannot, so remove those overrides manually.
**Optional: disable the host's built-in auto-compaction for Standard/Creator** (`presetSync`, off by default). When enabled, the plugin rebuilds `preset-standard` / `preset-cordis` from the current official DSH configuration at startup or when presets reload, and only additionally sets `compaction-basic.auto` to `false`; this mirrors the **entire config** of those presets, so it overwrites all your edits to those two presets (including fields other than `auto`, and keeps overwriting them on startup/reload). Custom presets are unaffected; **it writes only those two preset rows and does not touch other profile rows (for example `llm-*` or the top-level `skill-filesystem`); an item written inside those two presets' `config.plugins` belongs to the target row and is overwritten**. If `<DSH_HOME>/cordis.patch.yml` mentions either preset row, or cannot be read, the feature skips entirely and writes nothing global (`preset-sync-home-patch-unsupported` / `preset-sync-home-patch-unreadable`); therefore, while the home patch is present, turning the option off does not restore either—remove the home patch or the two profile overrides manually first. Turning the option off, disabling, or uninstalling through DSH restores the configuration from before it was enabled: if there was no override, the presets return to official; if there was an override, that override is restored; edits made while it was on are also rolled back. Deleting the plugin directory or uninstalling offline cannot run the restore. Requires host `configEditor`. After installing/reloading the plugin at runtime, restart DSH before `presetSync` can take effect.

**Exception**: under PTC, Chat, minimal presets, or custom presets that do not enable the DSH basics this plugin needs, the plugin does not run; do **not** turn off native auto-compaction there — it is the only automatic fallback. A one-time notice at first install explains the default and the overwrite behavior, and suggests turning it on.

---

## Configuration

22 items (`triggerPct`, `keepTurns`, `presetSync`, `pruneFirst`, `foldCallRecord`, `requireSessionQuery`, `reservedTokens`, `budget.*`, `minCompressPct.*`, `segment.*`, `title.maxTokens`, `notice.*`, `lineRepeatStepPct`), edited in Settings → Ebbing Context (the dedicated settings page) or the plugin row's detail page; changes take effect only after you click "Save".

`keepTurns` accepts integers from 1 to 50 only; a decimal such as 2.9 entered in the settings page is rejected before saving and is not sent to the host.

`minCompressPct` is the independent minimum compress share for L1/L2/L3: share = the whole layer's self-estimated usage ÷ that layer's budget cap (actual input limit × `budget.lx`). Below a layer's threshold, that layer is treated as having no compressible blocks this step (the map shows the actual share and why it is unavailable, and `compress` rejects directly targeting that layer). `0` disables the threshold for that layer. At the total line it takes effect as 0 like `keepTurns`, and restores below the line; the raw layer (L0) is unaffected. The cascade rule is unchanged: a below-threshold layer does not count as "still compressible", so for example L2 can be compressed alone while L1 is below its threshold.

`lineRepeatStepPct` controls line repeat reminders: the first crossing still reminds once; after that, repeat reminders use fixed bands anchored at the reminder line, one band per this many percentage points of the actual input limit (for example, with a 75% line and step 5, the bands are 80%, 85%, 90%…). Usage is reminded when it enters a new band, until it falls below the line and resets. `0` keeps only the first crossing reminder. A jump across several bands sends one reminder, and the next fixed band above the current usage is used (for example, after 79.9% the next band is 80%); every reminder is inline in the current step with the latest full map, never a separate compaction-only turn.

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
