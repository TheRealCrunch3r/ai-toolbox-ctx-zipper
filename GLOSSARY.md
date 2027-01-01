# Glossary — ai-toolbox-ctx-zipper

Terms used across the ctx-zipper docs and server logs. Behavior details → [DOCUMENTATION.md](DOCUMENTATION.md), internals → [ARCHITECTURE.md](ARCHITECTURE.md).

## Core terms

| Term | Definition |
|---|---|
| **Safe cut** (`isSafeCut`) | A compaction boundary that never splits a tool request from its result. System messages are a hard floor; user-boundary cuts preferred; fallbacks return `-1` (no cut) rather than an unsafe one. |
| **Tail budget** (`keepRecentTokens`) | The verbatim, never-summarized end of the conversation — counted in **tokens**, not messages, because a single tool result can outweigh forty ordinary replies. Default 6000. |
| **State document** | The consolidated note summarizer output: decisions/state/constraints only, no process narrative; final versions win over earlier ones; exact identifiers reproduced verbatim. Written per compaction (next to the transcript when `vaultPath` is set). |
| **Offload pointer** (`toolOffload`) | In-context replacement for a tool result above 8000 bytes: a short preview + reference into `.context-zipper-offload\`. The full content lives in `<content-hash>.txt` — hash = filename, so identical content collapses to one shared copy. |
| **Rehydration / page-in** (`injectRelevantOffloads`) | The reverse path: the newest user turn is BM25-scored against the offload corpus (full bodies, maintained incrementally); only actual matches are read from disk (score-before-read, 16.12), and a matching file's head (≤8000 chars per turn) returns to its slot marked `[rehydrated from offload …]`. Window copy only — durable stores never change. |
| **Staged compaction** (P3, `stagedCompaction`) | Zero-cost pre-pass that removes empty turns and offloaded tool results *before* LLM summarization; if pruning drops the prompt under threshold, the lossy round is skipped entirely. Default on. |
| **Prediction-loop takeover** | The SDK hook `predictionLoopHandler` firing on every generation-loop iteration — including intervening model calls of a running tool round — which is the only place compression can take effect inside a session before the host hard-stops at the window limit. |
| **KV-prefix stability** | Sealed-chunk summary cache keys derive from content hashes and stay prefix-stable across append-only history growth, so the shared prompt prefix survives between compactions and the KV-cache stays warm; a cache hit suppresses the model call. |
| **Unmeasured pass** | Degradation when `measure()` hits an engine-side failure (e.g. Jinja 500): `{ used: 0, limit: 0 }`, trigger unevaluable → compaction **disabled** until recovery (warning every 3rd failure), tool budget falls back to the 4000-token unmeasured default; observable via `[CtxZipper][diag] measure() failed`. Streak counters are per source (engine handle), not process-global. |
| **Tool session** (`startToolUseSession`) | Experimental SDK API through which ctx-zipper passes *foreign* tools (e.g. ai_toolbox's) through at runtime; refusal degrades loudly to a tool-less reply, zero-tool sessions are flagged. |
| **Reserve** | Trigger head-room above the measured prompt: `max(8k tokens, 25 % of window)`. Since part 2 (13.12) the measurement includes the offered tool schemas exactly, so the reserve guards the reply size — raise it only while a schema-blind warning is active. |
| **Schema-blind measurement** | State where the chat template refuses the offered tool definitions (`Measurement.schema.included=false`): the bare conversation is counted as fallback (trigger heuristic stays alive) and every figure under-reports what is really sent — orange status warning every third consecutive refusal, diag line, `get_context_usage` honesty marker; first counted render clears the streak. |
| **Observer mode vs in-place** | ai_toolbox's ContextGuard only observes and warns; ctx-zipper rewrites what actually reaches the model ("continue after the gun"). UI always shows every message either way. |
| **Hashtag commands** (`#compact` `#compress` `#usage`) | Typed as the first word of the most recent user message; answered locally — no model call, no stats footer. `#compact` forces the full pipeline even below `triggerPercent` and reports measured tokens before → after or the honest skip reason; `#usage` reports the measured window fill, archive/recall availability and compaction history without compacting. No new config fields. |

## Store & retention terms

| Term | Definition |
|---|---|
| **Verbatim archive** (`.context-zipper-archive\`) | Per-conversation JSONL log of every compacted message, deduped by `index`/`seq`; single source of truth for undo/restore. Capped 50 MiB per conversation — **paused, never pruned**; status suffix `archive paused at the 50-MiB cap`. |
| **Offload store** (`.context-zipper-offload\`) | Shared content-hash store for offloaded tool results; capped 50 MiB shared, oldest-`mtime` eviction first, every removal logged (`Retention:`). |
| **Pause-not-delete** | Over-cap archive stores pause archiving for that chat instead of evicting records — the only verbatim copy is never silently lost. Regression-tested with a faked `stat`. |

## Gates & canon stamps

- **Gates (this repo):** `npm run typecheck` · `npm run lint` · `npm run build` · `npm test` (vitest). Last verified green 02.01.2027 — 49 files / 433 tests (per-suite counts via `npm test`).
- **Canon:** the large regression suite lives with [ai_toolbox](https://github.com/TheRealCrunch3r/ai-toolbox) (ai_toolbox v1.9.31: 128 suites / 1842 green); ctx-zipper's own contracts are pinned by its vitest suite (45 files / 403 tests) — gate discipline stays in this repo.
- **SDK contract:** `@lmstudio/sdk` ^2.1.0 for this plugin (ai_toolbox pins its own SDK line); 2.1.0 facts pinned in code comments (`respond()` accepts callbacks + abort signal and per-call generation parameters such as `maxTokens`, verified against the installed 2.1.0 `dist/index.d.ts`).

## Version stamps

| Stamp | Meaning |
|---|---|
| **v0.1.8** (2026-12-23) | Boost Mode (`boostMode`, default off): verbatim batch selection + bounded summary with one unbounded retry (~2–5× faster compaction, fidelity trade-off on old history); tool-use session leak on the command reply path fixed (exactly-one dispose pinned); diagnostics carry explicit [INFO]/[WARN] tags; package-lock synced. Current release (manifest v0.1.8 rev 4). |
| **v0.1.7** (2026-12-23) | Truncated tool-call JSON phrased as truncation, not engine fault: `\b`-bounded terminated regex (the "Unterminated" substring collision, live 23.12) + dedicated instanceof-or-name `SyntaxError` branch that swallows with honest wording. |
| **v0.1.6** (2026-12-22) | Update check with one-shot in-chat notice (hub `.VERSION`, ≤1 fetch per machine per 24h, dual-latched dedupe — no dismiss tool needed by construction); surrogate-safe truncation (`safeSlice` — fixes the 22.12 generation death from a lone high surrogate riding into countTokens); command prefix `/` → `#`. Superseded by v0.1.7 — `package.json` was 0.1.6, manifest rev 2. |
| **v0.1.5** (2026-12-20) | Terminated predict errors phrased + transient footer renders cut (`ed4ec20`); tool-less replies route reasoning like the act() path (deliberation tags, delimiter leak dropped, port honesty); perf wave 3 (memos, batched writes, bounded caches, watermark sidecar, cache telemetry); hashtag commands `#compact` `#compress` `#usage` — answered locally, no model call. Superseded by v0.1.6 — `package.json` was 0.1.5, manifest rev 2. |
| **v0.1.4** (2026-12-16) | External-audit defect wave (13 fixes incl. atomic shared file stores, retry idempotency, cache-key collision fixes) + perf wave (parallel tokenizer walks, score-before-read rehydration, watermark fast path). Superseded by v0.1.5 — `package.json` was 0.1.4, manifest rev 1. |
| **v0.1.3** (2026-12-12) | Configurable tool-budget reserve, rolling compaction-outcome log, braille progress dial, `zipper_recall` retrieval tool. |
| **v0.1.2** (2026-12-05) | Tighter state-document prompts, pinned SDK/loop constraints as comments, prompt-structure contract tests. |
| **Global scope (11.12)** | Settings registered app-wide via `withGlobalConfigSchematics`, read through `getGlobalPluginConfig`; no per-chat migration — shipped with v0.1.3. |

**P-numbers** (P3 staged compaction, P4 SDK decoupling, P4b retention cap) are provenance tags from the
design arcs recorded in [CHANGELOG.md](CHANGELOG.md).