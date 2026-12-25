<div align="center">
<b>English</b> · <a href="README.de.md">Deutsch</a> · <a href="README.es.md">Español</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a><br/>
<h1>Ctx-Zipper — In-Place Context Compaction for Local LLMs in LM Studio</h1><hr/>
<b>The compaction half of the two-plugin setup.</b> `ai_toolbox` provides the tools (117); this plugin owns the prediction loop and compresses the context <b>in place</b>, so a chat keeps running past the context-limit wall.<br/>Reversible compaction · safe cuts that never split tool pairs · KV-cache-friendly summaries — fully local, no cloud required.
<br/><a href="#"><img src="https://img.shields.io/badge/version-v0.1.8-2f80ed?style=plastic" alt="version v0.1.8"/></a> <a href="#solo-operation-this-plugin-only"><img src="https://img.shields.io/badge/tools-2%20offered-7c3aed?style=plastic" alt="tools 2 offered — recall + usage ride real sessions"/></a> <a href="#"><img src="https://img.shields.io/badge/tests-274%20green%20%C2%B7%2028%20suites-3fb950?style=plastic" alt="tests 274 green · 28 suites"/></a> <a href="#"><img src="https://img.shields.io/badge/LM%20Studio-plugin-e84393?style=plastic" alt="LM Studio plugin"/></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/TheRealCrunch3r/ai-toolbox-ctx-zipper?style=plastic" alt="license MIT (live-verified from LICENSE)"/></a> <a href="#"><img src="https://img.shields.io/badge/runtime-Node%20%E2%89%A5%2020-83cd29?style=plastic&logo=node.js" alt="runtime Node ≥ 20"/></a><br/>
<b>Docs:</b> <a href="DOCUMENTATION.md">Documentation</a> · <a href="QUICK_START.md">Quick Start</a> · <a href="ARCHITECTURE.md">Architecture</a> · <a href="SETTINGS_REFERENCE.md">Settings Reference</a> · <a href="CHANGELOG.md">Changelog</a><br/>
<a href="CONTRIBUTING.md">Contributing</a> · <a href="SECURITY.md">Security</a> · <a href="GLOSSARY.md">Glossary</a><br/>
<br>
<b>🚀 Easy install:</b> <code>npm run install-plugin  (lms dev --install -y)</code> OR copy the <b>dist/</b> folder into your LM Studio plugins directory<br/>
</div>

`v0.1.8` · `277 tests green (28 files)` · `5 locales` · `MIT` · `Node 20+` · companion of [`ai_toolbox` v1.9.31](https://github.com/TheRealCrunch3r/ai-toolbox)

## Highlights

- **In-place compaction that keeps the chat alive** — prompts are compressed past the context-limit wall; safe cuts never split a tool request from its result, summaries are KV-cache friendly.
- **Verbatim pin channel (`📌 PIN:`)** — standing rules ride into every prompt *byte-exact*, untouched by any summary call.
- **`zipper_recall` retrieval tool** — the model can search this conversation's offloaded archive mid-turn instead of relying on lexical luck per post.
- **Attachment fact-sheets + `get_context_usage`** — every attachment is distilled into verbatim facts (numbers, paths, identifiers) at first encounter and cached by content hash; after compaction the model still gets those facts, and can ask the plugin how full its window actually is.
- **Structured state + never-refetched telemetry** — consolidated notes keep decisions/paths/open questions, and the plugin measures which offloaded content actually came back.
- **Empirical tuning out of the box** — configurable tool-budget reserve (`toolReservePercent`) plus a rolling compaction-outcome log (JSONL) so thresholds are calibrated per model from real numbers; ambient braille dial shows summarize progress live on the banner.
- **Hashtag commands (`#compact` `#compress` `#usage`)** — forced compaction on demand and a measured window report, both answered locally with no model call: every figure is measured this round or an honest refusal, never a guess.

## Role in the setup

- `pullHistory()` delivers a **copy** of the chat history; this plugin decides what actually reaches the
  model (`source.respond` / `source.act`). The UI still shows every message — only the prompt is
  shortened. That makes "continue after the gun" possible, unlike ai_toolbox's observer mode (ContextGuard).
- Safe cuts never split a tool request from its result; the tail is budgeted in **tokens**, not messages;
  chunked summaries with content-hash cache + stable prefix (KV-cache friendly).

## The split concretely — why two packages

LM Studio core forbids tools-provider and `predictionLoopHandler` inside *one* plugin (boot crash,
verified 21.08.). So the work is separate:

**This plugin (Ctx-Zipper):** the SDK hook `predictionLoopHandler` fires on every iteration of the
generation loop — including the intervening model calls of a running tool round. Only there can
compression take effect *inside* a session, before the host stops hard at the window limit (evidence
LOG_1: FULL STOPs at 128,247 / 130,205 / 131,855 tokens). Beyond its own two helpers — `zipper_recall` and
`get_context_usage`, offered only alongside a real tool session — the plugin adds nothing:
`startToolUseSession` passes foreign tools through at runtime.

**ai_toolbox:** delivers the tool schemas (measured: 6 schemas = +64,725 chars ≈ 17–18k est. tokens of
pure overhead), caps individual giant tool results with a governor (shape preservation, shared turn
budget) and projects the exact overhead density into its gate threshold (90 % instead of 95 %).
TIER-2 governs the fallback paths.

Since 13.12 the loop also **publishes its measured token figures** to a stamped relay file (exact-count bridge), so ai_toolbox's guards run on MEASURED counts whenever this plugin is installed — its estimation routine remains only as the standalone fallback.

## Solo operation (this plugin only)

Without ai_toolbox this is a full-fledged standalone context compressor: safe cuts never split tool
request/result, tail budgeted verbatim in tokens, noisy errors instead of silent trimming. Users who
don't need tools get the whole feature set.

With tools (from any source) two limitations remain compared to two-plugin operation:

1. **No fine-grained governor:** `maxToolResultTokens` only roughly covers individual giant results;
   shape preservation with a shared turn budget comes from ai_toolbox.
2. **Threshold honesty is built in:** since accurate-count part 2 (13.12) the measurement counts the
   offered tool schemas exactly through the SDK template surface (`applyPromptTemplate({ toolDefinitions })`,
   probe-verified against SDK 1.5.0), so no projection constant and no `toolSchemaReserveTokens` are needed.
   If a chat template refuses definitions, figures are marked schema-blind (loud orange warning every third
   consecutive refusal) and the conservative reserve applies then — never silently under-reported.

## Recommended settings (qwen3.8-27b@q4_k_m, 128k window)

**Scope (since 11.12):** every field is registered **app-wide** (`withGlobalConfigSchematics`, the ai_toolbox Option-A pattern) — one shared value across all chats and restarts, read through `getGlobalPluginConfig`. Values saved under the old per-chat registration do NOT migrate; fields start from the defaults until touched again.

All eight fields with ranges, defaults and recommendations → **[SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md)**. The headline numbers: `triggerPercent` **0.6** · `keepRecentTokens` **6000** · `chunkTokens` **16000** · `stagedCompaction` **on** · `maxToolResultTokens` **4000–8000** · `vaultPath` empty (opt-in disk archive) · `showStatus` / `showStats` **on**.

## Reversible Compaction
The compaction pipeline keeps a single order: **archive first, offload second, summarize last.** Every stage writes what the next one reads, so the chat can always be restored — even long after it has outgrown its window.
1. **Verbatim archive** (`archiveStore`): every compacted message is appended to a JSONL log under the plugin data area (`.context-zipper-archive\`) and deduplicated by `index`/`seq`. That log is the single source of truth for undo and restore; corrupt or incompatible entries are dropped, never merged into the chat.
2. **Tool offloading** (`toolOffload`): tool results above 8000 bytes leave the context before measurement — written to `<hash>.txt`, replaced by a pointer with preview. The content hash is the file name: identical content collapses to one copy, and two different chats that read the same bytes share one file instead of duplicating it.
3. **Summarization** (`compaction`): summarizes only what survives archive and offload, measuring against what will actually be sent — so "why was this still compacted?" stops being a question worth asking.

**Retention:** the offload store (.context-zipper-offload\) is capped at 50 MiB; when the next write pushes past it, the file with the oldest `mtime` leaves first, and every removal is logged (`Retention:` in the server log) instead of disappearing silently. The verbatim transcript archive carries the same 50-MiB ceiling per conversation — but because its records are the only verbatim copy "what was actually said", an over-cap store is never pruned: archiving pauses for that chat, and the status line reports `archive paused at the 50-MiB cap` until it ages back under. Full behavior notes → [DOCUMENTATION.md](DOCUMENTATION.md).

## Quick Start (2 minutes)

1. **Install** — `npm run install-plugin` from this repo, or drop the built folder into your LM Studio plugins directory
2. **Configure** — defaults are the recommended preset; only touch `vaultPath` if you want on-disk archives → [QUICK_START.md](QUICK_START.md)
3. **Chat** — watch the stats footer and the compaction status line as a long session approaches its window

## Development

```bat
npm install
npx lms dev            :: Dev mode / installation
npm run typecheck      :: tsc --noEmit
npm run lint           :: eslint src
npm test               :: vitest — 28 files / 277 tests green
```

Gate discipline lives in this repo: typecheck · lint · build · vitest (28 files / 277 tests). The large cross-plugin regression canon stays with ai_toolbox.

## Verification checklist (before "GO for two-plugin operation")

1. `Tool use session: opened=true tools=N` in the server log, **N > 0** and N ≈ number of active
   ai_toolbox tools (proves `startToolUseSession` passes foreign tools through — experimental API).
2. A small agentic loop survives a compaction without tool-pairing errors (`isSafeCut`).
3. SDK ^1.5.0 (this plugin) and ai_toolbox (^1.5.0) boot side by side without conflict.

## Phase 2 (after live verification, only if necessary)

- Config override for the reserve in `toolBudget()` — fed by ai_toolbox's exact overhead measurement
  rather than the 25 % estimate; driven by `ai_toolbox.contextualizedTools` when available.
- Align governor semantics (ai_toolbox `contextGuardToolResultCap` ↔ here `maxToolResultTokens`).

## Release notes

Version history → [RELEASE_NOTES.md](RELEASE_NOTES.md) · detailed log in Keep-a-Changelog format → [CHANGELOG.md](CHANGELOG.md). Latest: **v0.1.8** (23.12) — Boost Mode (`boostMode`, default off) makes compaction on large windows roughly 2–5× faster: old sealed chunks are kept as verbatim excerpt IDs (≤8 per batch, 15 s timeout, designed fallback to summarization) while the recent tail stays summarized, plus a bounded summary (2400 tokens, one unbounded retry) and a futility guard that never skips a breached window — at `used >= limit` compaction runs as recovery instead. The tool-use session leak on the `#compact`/`#compress`/`#usage` reply path is fixed (exactly-one dispose, pinned by tests), so the host no longer rejects the next `startToolUseSession`. Diagnostics now carry explicit `[INFO]`/`[WARN]` tags and `package-lock.json` is synced to 0.1.8. Full detail → CHANGELOG.md.