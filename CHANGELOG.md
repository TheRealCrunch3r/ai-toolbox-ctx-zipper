# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

### Changed (11.12.2026)

- **Settings scope switch: per-chat → GLOBAL — one value app-wide, the ai_toolbox Option-A pattern.** `src/index.ts` now registers via `context.withGlobalConfigSchematics(configSchematics)` instead of `withConfigSchematics`: every field (triggerPercent, keepRecentTokens, chunkTokens, stagedCompaction, maxToolResultTokens, vaultPath, showStatus, showStats) persists across chats AND restarts as a single shared value — toggles flipped in the settings menu stick everywhere. The handler's three read sites (`predictionLoopHandler.ts` L92/L217/L708) switched to `ctl.getGlobalPluginConfig(configSchematics)` (SDK `BaseController#getGlobalPluginConfig`, inherited by `ProcessingController` → `PredictionLoopHandlerController`; SDK 1.5.0). `sdkPort.ts` port widened with the global twin; boundary-test fake carries both getters resolving to the same reader. **Migration note:** values users saved under the old per-chat registration do NOT carry over — fields start from their defaults until touched again. Gates green at commit: typecheck, lint, build, 3/3 test files (compaction 24 + archiveStore 4 + boundary suite).

### Changed

- **Phase 4: SDK decoupling via port layer** (`src/sdkPort.ts`, new). `predictionLoopHandler.ts` no longer names the seven `@lmstudio/sdk` types directly; every SDK surface (controller, content-block controller, tool-status controller, prediction fragments, act options, tools, config reader) now flows through structural port types describing only the members the handler consumes. The single deliberate SDK reference left is `ChatPort = Chat` (the SDK `Chat` class has private members, so no structural shape can stand in, and `Chat` values cross into `compaction.ts` public signatures anyway). The two `source.act` boundaries use one audited, commented cast to the SDK's non-exported `Tool[]` union.

### Fixed

- **Engine-side template failures no longer kill the loop.** `measure()` (`src/compaction.ts`) now catches probe failures — e.g. the engine's 500 `Conflicting thinking settings: enable_thinking=false with reasoning_effort=high` Jinja rejection — and degrades to an unmeasured pass (`{ used: 0, limit: 0 }`): the trigger heuristic no-ops, `chunkTokens` still governs compaction, and a `[CtxZipper][diag] measure() failed` line makes the fallback observable.
### Changed
- compaction.ts public signatures moved behind port-layer aliases (EngineMessage / EngineLLM / TokenSourcePort / ChatPort in sdkPort.ts); SDK type names no longer appear in compaction.ts. Gates green: typecheck, lint, build, 36/36 tests.
## [0.1.2] - 2026-12-05

### Performance

- **Tighter state-document prompts** (`src/compaction.ts`): the shared summarizer briefing gains a load-bearing rule — "no process narrative: exploratory steps, failed attempts and dead ends are dropped unless they explain a decision or constraint that survived." Summaries carry decisions/state/constraints only, not the road taken to get there: fewer output tokens per compaction call on local models.
- **Pinned constraints as code comments** (`src/compaction.ts`): the sequential S2 chunk loop is documented as deliberate (one local model serialises generation; `Promise.all` would add VRAM/KV pressure without shortening wall-clock), and `runPrompt()` records its verified SDK v1.5.0 contract — `respond()` accepts callbacks + abort signal only, no per-call generation parameters exist there to tighten the summary further.

### Added

- **Prompt structure contract tests** (`src/tests/compaction.test.ts`, 2 tests): summarize and merge prompts are captured through a recording stand-in engine via the real SDK surface (`Chat.getMessagesArray()`) and pinned — all eight state sections, every load-bearing rule (final-version-wins, exact identifier reproduction, no-process-narrative), the chronological-override clause in the merge call, and both partial-state delimiters. Suite total: 40/40 passing; gates typecheck/lint/build clean at commit.

## [Unreleased]
### Added
- stats footer boundary tests: showStats on/off coverage for emitStatsFooter (suite now 38/38)

- **Port boundary tests** (`src/tests/sdkPort.boundary.test.ts`, 10 tests): the handler's sdkPort contract verified with plain fakes — AbortError normalisation on pre-cancel, tool-session refusal degradation, empty-session warning, exactly-one retry on pre-emission transport failure, double-failure phrasing, overflow swallow, malformed-tool-call swallow, `measure()` engine-500 fallback end-to-end, and the tool-status lifecycle (`callingTool` → `toolCallSucceeded`). Suite total: 36 tests, all passing. cache.ts independence gate checked: only trivial structural blocks vs upstream (PASS).


### Added

- Boundary tests for the rewritten compaction engine (`src/tests/compaction.test.ts`, 22 tests): cut-rule safety (`isSafeCut`), split selection (`findSplitIndex`: system-floor, user-cut preference, -1 fallbacks), fingerprint/hash/folder-name contracts, `pruneForSummary` purity, `mergeStates` pass-through rules, `memoryNote` paths, and chunk stability of `summarize` (sealed-chunk cache keys stay prefix-stable across append-only growth; cache hit suppresses repeat model calls). Suite total: 26 tests, all passing.

### Added

- **P4b: Per-conversation retention cap with pause-on-cap** (`d117f92`). Conversation archive stores now enforce a hard `MAX_STORE_BYTES = 50 * 1024 * 1024` (50 MiB) limit per conversation (`src/archiveStore.ts`). When a store reaches the cap it is **paused, not deleted** — paused stores are the only verbatim copy, so they surface via `{ ok: true, paused: true }` and the status line suffix `· archive paused at the 50-MiB cap`, taking precedence over `· archive degraded`.

### Validation (P4b)

- Gates green at merge: `npm run typecheck`, `npm run lint`, `npm run build` all exit 0.
- Compiled marker confirmed in `dist/archiveStore.js:62` (`exports.MAX_STORE_BYTES = 50 * 1024 * 1024;`).
- Live-fire verified on the installed runtime bundle (`.lmstudio/production.js`, plugin entry used by LM Studio) via server-log inspection: cap/pause logic present and `[CtxZipper]` diagnostics (tool-offload events, retention messages) observed in `%USERPROFILE%/.lmstudio/server-logs/2026-12/2026-12-05.1.log`.
- Note: no conversation is expected to reach the 50 MiB cap during normal use; the paused branch is covered by design (pause-before-delete).
- **Regression coverage landed** (`src/tests/archiveStore.test.ts`, vitest): the paused branch is now test-verified — cap hit returns `{ ok: true, paused: true, appended: 0 }` with the file byte-identical, empty passes never pause, and appending resumes once under the cap. The cap is exercised via a `fs/promises` mock that fakes `stat` for the designated store file (no 50 MiB writes in the test run).

## [0.1.1] - 2026-12-05

### Performance

- `toolBudget()` reuses the measurement `prepareChat` already took of the exact chat object it returns (new optional `pre?: Measurement` parameter, call site passes `prepared.ctx`) — removes one full `applyPromptTemplate + countTokens` pass per turn. Only the degraded compaction-failure path (no measurement available) takes a fresh one.
- Chunk-boundary detection in `compaction.ts` now runs via order-preserving `Promise.all` — deterministic chunk boundaries unchanged, less idle time while scanning the delta.

### Fixed

- Retention-cap diagnostic logs derive the MiB number from `MAX_STORE_BYTES` (`Math.round(MAX_STORE_BYTES / (1024 * 1024))`) instead of a hardcoded literal — both "archive paused" log lines stay truthful if the cap constant ever changes.

## [0.1.0]

### Added

- Initial release: context-window compaction plugin for LM Studio (`zipperEnabled`, `triggerPercent`, `keepRecentTokens`, `chunkTokens` settings; prediction-loop handler; conversation archive store).