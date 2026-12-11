# Release Notes — ai-toolbox-ctx-zipper

Table view of the version history. The detailed, Keep-a-Changelog-format log lives in [CHANGELOG.md](CHANGELOG.md).

| Version | Date | Highlights |
|---|---|---|
| **v0.1.2** | 2026-12-05 | Tighter state-document prompts — no process narrative (exploratory steps/dead ends dropped unless they explain a surviving decision or constraint); pinned SDK v1.5.0 contract + deliberate sequential S2 chunk loop as code comments; prompt-structure **contract tests** through the real SDK surface (`Chat.getMessagesArray()`) — eight state sections, final-version-wins, exact identifier reproduction all pinned. Suite 40/40. Manifest synced to `v0.1.2` revision 1 for LMS update detection. |
| **v0.1.1** | 2026-12-05 | Perf: `toolBudget()` reuses the measurement `prepareChat` already took (one full template pass/turn saved); chunk-boundary detection via order-preserving `Promise.all`. Fix: retention-cap logs derive MiB from `MAX_STORE_BYTES` instead of a hardcoded literal. |
| **v0.1.0** | — | Initial release: context-window compaction plugin for LM Studio — prediction-loop handler, conversation archive store, settings (`triggerPercent`, `keepRecentTokens`, `chunkTokens`). |

## Unreleased (post-v0.1.2)

- **Global settings scope (11.12)** — per-chat → app-wide registration (`withGlobalConfigSchematics`,
  ai_toolbox Option-A pattern): one shared value per field across all chats and restarts; handler reads via
  `getGlobalPluginConfig`. ⚠️ Values saved under the old per-chat registration do **not** migrate. Gates green at commit (typecheck/lint/build/3 test files). *Pending: live verification of a settings toggle persisting across chat + restart.*
- **Phase-2 candidates (only if live verification demands it):** `toolSchemaReserveTokens` reserve override fed by ai_toolbox's exact schema-overhead measurement; governor semantics alignment (`contextGuardToolResultCap` ↔ `maxToolResultTokens`).

## Companion setup note

ctx-zipper is the compaction half of a two-plugin setup with
[ai_toolbox](https://github.com/TheRealCrunch3r/ai-toolbox) (tool provider, v1.9.26 current canon: 117 tools). The two plugins version independently; tested pairing = ctx-zipper v0.1.x + ai_toolbox v1.9.x on SDK ^1.5.0.

---
*Gates at last verification (11.12.2026): typecheck ✅ · lint ✅ · build ✅ · vitest 4 files / 47 tests green.*