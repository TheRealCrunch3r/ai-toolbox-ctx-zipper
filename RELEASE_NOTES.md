# Release Notes — ai-toolbox-ctx-zipper

Table view of the version history. The detailed, Keep-a-Changelog-format log lives in [CHANGELOG.md](CHANGELOG.md).

| Version | Date | Highlights |
|---|---|---|
| **v0.1.3** | 2026-12-12 | COMPILOT-derived batch: configurable tool-budget reserve (`toolReservePercent`, 5-50 %, default 25 % = old hard-coded quarter, floor 8000 tokens always); rolling compaction-outcome JSONL log beside the state dir (tokens before/after per fire, failures included) for per-model threshold calibration; ambient braille dial on the compaction banner fed by summarize progress. Item-4B: `zipper_recall` retrieval tool + live verification of attachment and invocation. Suite **84/84 across 9 files**; production check logged two real compactions (-93 % / -84 %). |
| **v0.1.2** | 2026-12-05 | Tighter state-document prompts — no process narrative (exploratory steps/dead ends dropped unless they explain a surviving decision or constraint); pinned SDK v1.5.0 contract + deliberate sequential S2 chunk loop as code comments; prompt-structure **contract tests** through the real SDK surface (`Chat.getMessagesArray()`) — eight state sections, final-version-wins, exact identifier reproduction all pinned. Suite 40/40. Manifest synced to `v0.1.2` revision 1 for LMS update detection. |
| **v0.1.1** | 2026-12-05 | Perf: `toolBudget()` reuses the measurement `prepareChat` already took (one full template pass/turn saved); chunk-boundary detection via order-preserving `Promise.all`. Fix: retention-cap logs derive MiB from `MAX_STORE_BYTES` instead of a hardcoded literal. |
| **v0.1.0** | — | Initial release: context-window compaction plugin for LM Studio — prediction-loop handler, conversation archive store, settings (`triggerPercent`, `keepRecentTokens`, `chunkTokens`). |

## Unreleased (post-v0.1.2)

- **Item 4B `zipper_recall` + diag honesty fix (12.12)** — the plugin now offers its own retrieval tool over the offload archive, reusing item-4A's BM25 corpus/scoring (`src/recall.ts`; rides alongside whenever the session has tools — no vault needed, since offloads also land in the plugin's fallback state dir when `vaultPath` is unset). The `ToolUseSession opened=` diag reports what is **actually offered**: `tools=<host-session> offered=<N>` plus `(zipper_recall)` when a vault exists — previously it could only ever print the host count, making fresh 4B builds indistinguishable from stale ones. Suite **76/76** across 8 files.
- **Improvement arc items 1–4 (12.12, commit `67a984a`)** — verbatim pin channel (`📌 PIN:` marker harvested every post, `maxPinChars` default 4000, oldest-first eviction, injected byte-exact between memory note and compressed state); structured summaries with a verbatim-only Evidence section + transcript version bump 2→3 (clean one-time chunk-cache refill); never-refetched telemetry per message turn (diag fires only on change — silent by design); BM25 retrieval-based page-in replacing head-overlap counting (`score > 0` gate over full bodies, lazy corpus index). Fix: `ToolUseSession opened=` diag now emits only on state transitions instead of every round boundary. Suite **71/71** across 7 files; all four items live-verified in production logs post-reload (pins harvest, ~8000-char BM25 page-in, v3 cache MISS, end-to-end P3b compaction `11271 → 8057 tokens`). Part B (`zipper_recall`) deferred at that point — implemented later (item-4B entry above); supersession rationale recorded in `docs/item4-retrieval-design.md`.
- **Global settings scope (11.12)** — per-chat → app-wide registration (`withGlobalConfigSchematics`,
  ai_toolbox Option-A pattern): one shared value per field across all chats and restarts; handler reads via
  `getGlobalPluginConfig`. ⚠️ Values saved under the old per-chat registration do **not** migrate. Gates green at commit (typecheck/lint/build/3 test files). *Pending: live verification of a settings toggle persisting across chat + restart.*
- **Phase-2 candidates (only if live verification demands it):** `toolSchemaReserveTokens` reserve override fed by ai_toolbox's exact schema-overhead measurement; governor semantics alignment (`contextGuardToolResultCap` ↔ `maxToolResultTokens`).

## Companion setup note

ctx-zipper is the compaction half of a two-plugin setup with
[ai_toolbox](https://github.com/TheRealCrunch3r/ai-toolbox) (tool provider, v1.9.26 current canon: 117 tools). The two plugins version independently; tested pairing = ctx-zipper v0.1.x + ai_toolbox v1.9.x on SDK ^1.5.0.

---
*Gates at last verification (11.12.2026): typecheck ✅ · lint ✅ · build ✅ · vitest 4 files / 47 tests green.*