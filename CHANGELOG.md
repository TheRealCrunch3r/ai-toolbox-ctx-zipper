## [0.2.4] - 2027-01-02

### Fixed

- **Unbounded mutex-acquire wait in `respondWithTimeout` (audit finding A):** the summarizer deadline race only arms once the per-handle predict mutex is HELD. A predecessor prediction that never settled (engine ignoring `cancel()`) would hang the call before the race was ever reached — for the lifetime of the process. A generous acquire-liveness backstop (`timeoutMs * 4 + 60 s`, i.e. 540 s at the 120 s default) now fails the pass loudly; the inner deadline race and the mutex-release invariant are unchanged, and both race losers are pre-handled so a late settlement can never surface as an unhandled rejection. If the backstop fires, the stuck predecessor still holds the mutex — recovery requires an LM Studio restart, as the error message states.
- **Unbounded `countTokens` wait in `cachedCount` (audit finding B):** a hung engine tokenizer could block chunk boundary computation forever with no abort path. Tokenizer calls are now raced against `COUNT_TIMEOUT_MS` (15 s). On timeout the cache entry is evicted and counted as a failure — a timed-out count is never cached, so the next evaluation retries loudly instead of serving the stuck promise. Shared-promise dedup and FIFO eviction semantics are unchanged.

### Removed

- **Dead in-flight half of the compaction quarantine (audit finding C):** nothing ever registered a pass promise in the `compactionInFlight` map, so the in-flight check could never fire — the comment above it promised protection that did not exist. The map and its check are gone; the predict mutex in `predictLock.ts` already serializes real engine calls. The 60 s failure-cooldown half is unchanged, the report-facing `skipped: "in-flight"` outcome enum is preserved for report compatibility, and the sole call site was updated to the new single-argument `markCompactionQuarantine(source)` signature.

## [0.2.3] - 2026-12-30

### Fixed

- **Compaction mutex leak on abort/timeout (arc D, 82a3365):** a timed-out or aborted
  selection batch left the abandoned `engine.respond` promise holding the per-handle
  predict mutex, so the next batch queued behind a dead generation. A new exported
  `settleOnAbort(prediction, signal)` helper bridges the AbortSignal to
  `prediction.cancel()` (fired exactly once, rejections swallowed) at both call sites —
  the selection runner and the summarizer timeout path — so the mutex always settles.
- **Deliberation leaking into chat via summaries (arc C, e7c4a40):** `renderOne` fed
  message bodies through verbatim, so thinking blocks that landed in `content` (tagged
  `<thinking>`/`<reasoning>` spans or LM Studio LSEP deliberation) contaminated every
  summary and, through it, the rendered chat messages. Bodies are now stripped at the
  transcript input edge with the existing `stripDeliberationTags`, and
  `BOOST_NO_DELIBERATION_DIRECTIVE` explicitly forbids emitting thinking tags or
  planning prose.
- **Compaction re-firing after a failed pass (arc B, 6c8aae2):** a failed pass left the
  window above the trigger, so every following turn re-fired the whole pipeline. A
  per-engine-handle guard now skips automatic passes while one is in flight or one failed
  within a 60 s cooldown (new `skipped: "in-flight"` outcome reason); success clears the
  quarantine and forced `#compact`/`#compress` passes bypass it. `settleOnAbort` also
  duck-types `cancel()` so fakes without it no longer raise unhandled TypeErrors.

- **Summarizer timeout held the predict mutex forever (arc E, 30.12):** the deadline race now
  lives inside `runPredictExclusive`'s exclusive fn, so the per-handle mutex always releases
  within the timeout even when the engine ignores the abort; `respond()` still fires only after
  lock acquisition, preserving channel serialization. `respondWithTimeout` exported for tests.
- **Quarantine spares cancellations and forced passes (30.12):** the arc B quarantine no longer marks a handle on a user cancellation (the next turn is a fresh attempt against a window that did not fail) or on a forced `#compact`/`#compress` pass (the entry gate already bypasses quarantine for explicit user intent); a summarizer TIMEOUT still quarantines as a genuine failure.
- **Unattributable degraded tool budget (bug report 30.12):** `UNMEASURED_TOOL_BUDGET_TOKENS`
  raised 4000 to 12000 (one oversized result could exhaust the entire reply budget), and both
  early returns now emit a `toolBudget: DEGRADED` diag line so fallback budgets are traceable.
- **Prototype pollution via tool-chosen keys:** `__proto__`/`constructor` in tool results
  (`capDeep`), SDK port payloads and pin-file keys are now own-property writes / skipped.
- **Silent blank tool result under a tiny budget:** replaced with the honest
  "result budget was spent" marker (fits-or-marked contract, matching the fractional-allowance tests).
- **Hung tool invocation stalled the reply:** `capTools` accepts an `AbortSignal`; an abandoned
  call refunds its reserved allowance; wired to the host abort signal at the call site.
- **Orphaned lock files blocked stores forever:** age-gated (60 s) reclamation in the lock
  waiter with a logged unlink; `releaseLock`'s token check contains replacement races.
- **bm25 cache counter drift:** `touchCorpus` enforces the counter == sum(docs.size) invariant
  on every (re)insertion, self-healing the evicted-mid-flight negative counter that permanently
  disabled eviction.
- **Six swallowed persistence errors** (`pins`/`telemetry`/`archive`/`cache`) now log named
  `[CtxZipper][diag]` warnings instead of `.catch(() => {})`.
- **compaction.ts lint debt:** the `any` prediction boundary is typed via the new
  `SummarizerReply` interface + `settleOnAbort<T>` generic - all 22 `no-unsafe-*` warnings gone;
  eslint now 0 errors / 0 warnings repo-wide.

Gates: arcs B/C/D verified at 428/428 (29.12); this release adds 5 regression tests (`src/tests/fixesRegression.test.ts`) - full suite 433/433 (49 files), `tsc --noEmit` clean, eslint 0 errors / 0 warnings.

### Changed
- Upgraded `@lmstudio/sdk` 1.5.0 to 2.1.0 (`^2.1.0`; lockfile pins exactly 2.1.0). No source changes were needed: the used SDK surface is unchanged (zero removed top-level exports in the d.ts diff, typecheck clean).
- Documentation and code comments refreshed from SDK 1.5 to 2.1.0 where re-verified against the installed 2.1.0 `dist/index.d.ts`; unverified claims were made version-neutral or marked pending. The upgrade carried no dedicated bump of its own; it ships here in 0.2.3.
- Live LM Studio behaviour on SDK 2.1.0 remains unverified; the test suite runs against the `src/sdkPort.ts` fake seam.


# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).


## [0.2.2] - 2026-12-27

### Added
- Scoped measurement-relay publication (src/measurementRelay.ts, src/predictionLoopHandler.ts): every relay payload now carries a required `historyHash` scope -- the SDK processing-context identifier when available (`pci:<id>`), otherwise the canonical raw-history fingerprint (`snapshotVersion: 2`, SHA-256 prefix shared with ai_toolbox). The consumer must match scope and model window and reject pre-turn readings; an unproven scope falls back to estimation.
- Locked, awaited relay writes: payloads are built and written inside `withFileLock` (atomic replacement preserved), and the first write is awaited before tool rounds, so ai_toolbox's first footer read cannot race the initial publication.

### Fixed
- Unscoped relay readings could be consumed for the wrong turn or history, and a fire-and-forget write could race ai_toolbox's first footer read. Empty scopes are now rejected; scope computation is best-effort and never aborts the prediction loop.

### Changed
- `toolBudget` now logs a `[CtxZipper][diag]` line naming used/limit, reserve, budget, and schema inclusion (diagnostic only, no behavior change).
- Version bump: `.VERSION`, `manifest.json`, `package.json`, `package-lock.json` and `LOCAL_VERSION` in `src/updateChecker.ts` now report v0.2.2; manifest revision unchanged (5). Suite now 403 tests / 45 files (was 374 / 45 at 0.2.1).

## [0.2.1] - 2026-12-27

### Changed
- Version bump only: `.VERSION`, `manifest.json`, `package.json`, `package-lock.json` and `LOCAL_VERSION` in `src/updateChecker.ts` now report v0.2.1. No functional code changes; suite remains 374 tests / 45 files.

## [0.2.0] - 2026-12-26

### Fixed
- Hard tool-result budget enforcement: the truncation notice is now counted toward the budget, charging is per-string, and non-finite values are guarded.
- Concurrency-safe locked + atomic writes in archiveStore / cache / telemetry / toolOffload.
- Vault-scoped in-memory stores — no cross-vault contamination — plus stable conversation identity (new `src/conversationIdentity.ts`).
- UUID-suffixed transcript filenames.
- Prediction-loop session leak fixed (preparation wrapped in try/finally); post-compaction candidate rebuilt from prepared content incl. attachment sheets.
- Selection runner raced against timeout/abort; shared ID limit; surrogate progress guard.
- Compaction split-search keeps the last feasible open index; fallback catch rethrows AbortError.
- tokenAccounting: per-source cache identity.

### Added
- New diag module (`src/diag.ts`) — `[INFO]` diagnostics to stdout.
- 18 new regression test suites — suite now 374 tests / 45 files (was 278/28 at 0.1.9) — mistral5 external audit: 10 high + medium/low findings fixed.


## [0.1.9] - 2026-12-26

### Fixed

- **Boost Mode bounded-summary retry is now doubled-bound, never unbounded** (`src/compaction.ts`): when a boost-mode summary hits `maxPredictedTokensReached` at `BOOST_SUMMARY_MAX_TOKENS = 2400`, the single retry previously ran with no bound, letting a deliberating summarizer generate until context/KV was exhausted. The retry now carries `maxTokens: BOOST_SUMMARY_MAX_TOKENS * 2` (4800). If the retry also truncates, a `[CtxZipper][diag][WARN]` is now logged instead of silently caching a cut-off summary. The `src/config.ts` Boost Mode subtitle and the cache-key comment in `summarize()` are updated to match. Pins: `src/tests/boostReasoning.test.ts` now asserts the retry bound is exactly 4800 (never unbounded) and adds a double-truncation test asserting the WARN is emitted.
- **`[INFO]` diagnostics are routed to stdout** (`src/compaction.ts`, `src/predictionLoopHandler.ts`): LM Studio paints plugin stderr as ERROR, so INFO-level diag lines previously looked like failures. INFO lines now go to stdout; WARN stays loud.

### Changed

- Suite is now **278 tests / 28 files** (one new double-truncation pin); gates green 26.12.2026: typecheck / lint / build exit 0, vitest 278/28.

## [0.1.8] - 2026-12-23

### Added

- **Boost Mode** (`boostMode`, boolean, default **off**): faster compaction on large windows (~2–5× live) with an honest fidelity trade-off on old history. (A) Bounded summary: `BOOST_SUMMARY_MAX_TOKENS = 2400` plus a no-deliberation directive; if the model still hits `maxPredictedTokensReached`, one unbounded retry runs (`[CtxZipper][diag][INFO] boost summary hit maxTokens=…` marks it). (B) Verbatim batch selection (`src/selection.ts`, only when `boostMode` and more than one chunk): up to 8 excerpt IDs per batch kept verbatim, 15 s per-batch timeout, designed fallback to summarization (`[CtxZipper][diag][INFO] boost selection: X/Y …`). A futility guard skips pressure-triggered passes when the fixed portion leaves less than `MIN_SUMMARY_RESERVE` tokens of room; it never skips `#compact`/`#compress`, overflow recovery, or a breached window (`used >= limit`) — at breach the pass runs as recovery instead (compaction reclaimed ~91k tokens from a full window, live-verified 24.12 with boostMode off). `boostMode` is deliberately not part of the summary cache key. Live-verified 23.12 in LM Studio: selection 5/5 then 14/15 batches verbatim, bounded-summary retry fired; compaction 49636 → 30432/128512 tokens.

### Fixed

- **Tool-use session leak on the command local-reply path** (`src/predictionLoopHandler.ts`): `#compact`/`#compress`/`#usage` replies returned at a bare `return` before the main `try/finally`, so the session opened by the loop was never disposed — every command turn leaked it and the host rejected the next `startToolUseSession` with "Processing stage ended. Did you forget to dispose the tool use session?" (live 23.12, `main.log`). The command path now disposes in a `finally` (`session?.[Symbol.dispose]()`, dispose failures logged, never masked). Pin: `src/tests/slashCommands.test.ts` asserts `disposeCalls` is exactly 1. Live-verified after reinstall: zero new dispose errors across `#compact` → normal-reply cycles.

### Changed

- All `[CtxZipper][diag]` stderr diagnostics now carry an explicit `[INFO]`/`[WARN]` tag in the message text — the host tags plugin stderr `[ERROR]` unconditionally, so the level lives in the line itself.
- `package-lock.json` synced to 0.1.8 — stale at 0.1.6 since the 0.1.7 bump (the drift guard covers the 4-file contract, not the lock).

## [0.1.7] - 2026-12-23

### Fixed

- **Truncated tool-call JSON is phrased as truncation, not as a dead connection** (`src/predictionLoopHandler.ts`): live 23.12 10:34 — the SDK's JSON parser hit end-of-stream inside a tool-call arguments string and threw `SyntaxError: Unterminated string in JSON at position 2363` after 28131 emitted fragments; `isTerminatedError`'s `/terminated/i` then matched "terminated" as a plain substring inside "Unterminated" and the failure was reported to the user as an engine/connection fault. Two coordinated fixes: the regex now requires word boundaries (`/\bterminated\b/i` — the bare "terminated" and boxed multi-line undici shapes still match), and a dedicated `SyntaxError` branch (instanceof OR name — the SDK re-wraps and can lose the class, mirroring the ToolCallRequest branch) phrases the case as "the model's tool call was cut off mid-JSON" and swallows it, instead of falling through to `throw error` (raw stack trace as "Failed to send message"). **Pins:** two new tests in `src/tests/sdkPort.boundary.test.ts` — the re-wrap `name="SyntaxError"` path and the genuine-instance path — both asserting the truncation phrasing and the absence of any "terminated" wording; the two pre-existing terminated-error tests pass unmodified. Suite now **239 tests / 24 files**; gates green: typecheck/lint exit 0, vitest 239/24.

## [0.1.6] - 2026-12-22
### Added
- **Update check with one-shot in-chat notice** (new `src/updateChecker.ts`, wired into `predictionLoopHandler.ts`): the plugin checks the published `.VERSION` on the LM Studio hub (`…/ai-toolbox-ctx-zipper/files/.VERSION`, verified live 22.12: HTTP 200, single v-prefixed token) at most once per machine per 24h — stamped on every attempt incl. failures — and posts exactly ONE status line per published version per install when a strictly-newer version exists: "📦 ctx-zipper vX.Y.Z is available (installed vA.B.C) — update via LM Studio → Extensions". State lives in `update-check.json` inside the plugin's persistent data dir (survives reinstalls); dedupe is dual-latched (state file + per-process). Desktop toast deliberately absent: this SDK's PluginContext exposes no client/system.notify surface (verified against the installed d.ts), so the prediction loop's status line is the only honest channel. `LOCAL_VERSION` joins the version-stamp contract (package.json + manifest.json + .VERSION + constant), drift-guarded by a test. No config surface changed, no dismiss tool (once-per-version construction makes it unnecessary). Pins: `src/tests/updateChecker.test.ts` — compare edges, both parse shapes, TTL stamping (cache hit never re-stamps), failure degradation, corrupt-state tolerance, announcement latches, drift guard.

### Changed
- **Command prefix switched from `/` to `#`** (`src/commands.ts`): the command table now recognises `#compact`, `#compress` and `#usage` only. LM Studio treats a leading `/` specially in some chat surfaces, so the hashtag prefix fires unambiguously everywhere. Detection rules are unchanged (first word of the most recent user message, case-insensitive); `predictionLoopHandler.ts` logs a near-miss diagnostic for any command-like first word that did not match.

### Fixed

- **Character cuts no longer split UTF-16 surrogate pairs** (new `src/textSafety.ts`; applied in `compaction.ts`, `toolOffload.ts`, `attachmentSheets.ts`, `toolCap.ts`): every transcript/tool-result truncation now goes through `safeSlice(text, max)`, which drops a dangling high surrogate at the cut boundary instead of emitting a lone half. Root cause of the 22.12 crash (server log 2026-12-22, deterministic ×2, col 2233): `renderOne` cut the 2108-char ripgrep envelope at 2000 chars, landing between the two UTF-16 halves of a 🤖 inside a zh-CN tool-result line — the lone U+D83E rode into `countTokens`, llama.cpp's JSON parser rejected the request (`parse_error.101`: surrogate U+D800..U+DBFF must be followed by U+DC00..U+DFFF → HTTP 400) and the generation died. The renderOne honesty marker now counts the actually-shown characters (`shown.length`), staying truthful after the pair-safe cut. **Pins:** new `src/tests/textSafety.test.ts` (6 tests incl. the exact crash geometry — 1999-char filler + emoji straddling the 2000 cut) and a compaction regression test for the emoji-straddling tool result. Suite now **224 tests / 23 files**; gates green: typecheck/lint exit 0, vitest 224/23, build exit 0.

## [0.1.5] - 2026-12-20 (arc: Added: slash commands /compact /compress /usage (20.12.2026)

### Added

- **Slash commands, answered locally — no model call** (`src/commands.ts`, `predictionLoopHandler.ts`): `/compact` (alias `/compress`) forces the compaction pipeline even below `triggerPercent` — the user's typed command is the decision — and reports measured tokens before → after, or the honest reason nothing ran (nothing new to compress, no safe cut point, failed measurement, unmeasurable handle). `/usage` reports this round's measured window fill, archive/recall availability and compaction history without compacting. Detection reads only the first word of the most recent USER message (case-insensitive exact-match table): prose never fires, an older command never re-fires behind a newer one, an empty newest message never re-fires an older one.
- **One report builder for /usage and get_context_usage** (`usage.ts`): `buildUsageReport` now serves both callers — the tool's post-compaction figure and the command's measured-now figure — so the two reports can never drift; the archive + history sections are shared verbatim.
- **Forced-pass honesty invariants** (`predictionLoopHandler.ts`): the empty-delta guard still holds on a forced pass (re-summarizing nothing is the self-merge bug), the delta floor yields to explicit intent, and every outcome rides back as a `CompactionOutcome` object the report is built from — never guessed. Command blocks carry `includeInContext: false` (user-facing only); a command never triggers a prediction, a relay write or the stats footer.
- **No new config fields** — the commands ride the existing surface; config keys stay a persisted contract (ARCH rule 2).
- **Pins:** new `src/tests/slashCommands.test.ts` (16 tests): detection rules (last user message only, casing, prose never fires, empty newest message, non-user roles skipped), every report outcome line, and handler integration with boundary-style fakes — `/usage` measured fill + no-compaction note, honest unmeasured degradation, forced `/compact` below the trigger + no-safe-cut honesty, alias/casing, `actCalls === 0` / `respondCalls === 0` for every command, stale command behind a newer message stays silent. Suite now **217 tests / 22 files**; gates green: typecheck/lint exit 0, vitest 217/22.

### Changed

- **Version bumped to 0.1.5:** every change dated 20.12 ships under this version — the terminated-predict phrasing + footer-render cut (`ed4ec20`), tool-less reasoning routing, perf wave 3 and the slash commands above. `package.json` at 0.1.5, `manifest.json` at v0.1.5 / rev 2, `.VERSION` at v0.1.5. The 16.12 arcs remain the v0.1.4 line.

## [0.1.5] - 2026-12-20 (arc: Perf wave 3: memos, batched writes, bounded caches, watermark sidecar, cache telemetry (20.12.2026)

### Fixed

- **Archive-store rewrite dropped the kept records** (`archiveStore.ts`): the rewrite path (corrupt tail or version-incompatible store) parsed the surviving records into `keptRecords` but only re-serialized header + new records — so the next append silently lost every verbatim record of the old store. Pre-existing since the perf wave (b43ccde), surfaced by the P7 tamper test; the rewrite now re-serializes `keptRecords` right after the header, and a tamper pin asserts the full round trip (`q1, a1, q2` survive a truncated tail).
- **Retention eviction double-counted freed bytes** (`toolOffload.ts`): the eviction loop subtracted freed bytes twice — once from the running `totalBytes` and once via the loop condition — so the pass stopped one file early and could leave the offload store just over the 50 MiB cap. The condition now reads the honest running total only; the retention tests pin the under-cap contract.

### Changed

- **Process-local attachment-sheet memo** (`attachmentSheets.ts`, P1, owner-approved): a repeat encounter of the same attachment within one process resolves address and text without the byte decode, content hash or disk read. The memo mirrors the disk cache per vault, is FIFO-bounded, and never survives a restart — disk stays the durable truth, so a sheet deleted under a memo entry self-heals on the next encounter.
- **The standing summary folds in ONE merge call** (`compaction.ts`, P2, owner accepted the prompt-semantics risk): `summarize` takes an optional `priorSummary`; the handler hands the consolidated state along, and it rides into the same merge as this pass's chunk partials instead of a separate fold round. Invariant 4 (summarize from the original messages, never from a previous summary) still holds — the fold merges copies, it never recomposes from memory.
- **Stat-validated read memos** (`fileStore.ts`, `measurementRelay.ts`, P3): `readJsonMemo` turns steady-state reads of standing JSON (archive state, pins, telemetry) into one stat call — an unchanged file skips read+parse entirely; missing, unreadable or corrupt files are never memoized, and the stat gate (size + mtime) retires any entry the moment the file moves. The relay's mkdir memo collapses the per-round directory check to once per process.
- **Retention gated on actual offloads** (`toolOffload.ts`, P4): `enforceRetention` only runs on rounds that offloaded something — the store can only cross the cap while files are being added, and the last round that added any already ran the pass, so a quiet round's readdir+stats were pure overhead.
- **Batched cache writes + namespace prune** (`cache.ts`, `compaction.ts`, P5): summarize's miss pairs now land under ONE lock and ONE atomic file write (`setMany`) instead of one full rewrite per pair, and a `pruneStale` pass drops entries from older transcript versions or chunk budgets before the round — persisted only when something was actually dropped. Both members stay optional on the interface: implementations without them keep the exact per-key behavior.
- **BM25 corpus budget** (`toolOffload.ts`, P6): the per-root corpus cache gains a whole-process ceiling (12000 indexed docs — far above any realistic single-vault archive, so healthy runs never evict). Over budget, the oldest cached roots evict (never the one being loaded) with one event-driven diag line; a miss rebuilds from disk, and names ARE content hashes, so a rebuild can never diverge from what was evicted. `bm25CacheStats()` exposes the footprint.
- **Watermark sidecar** (`archiveStore.ts`, P7): the append watermark (last record index/seq) now also lives beside the store as a small JSON sidecar, adopted only on fingerprint match AND file-size+mtime match. A restarted process hands over the watermark instead of paying a full read of the store; any drift (foreign fingerprint, version mismatch, stat mismatch) falls through to the full read — correctness never depends on the memo.
- **Token-count cache telemetry** (`tokenAccounting.ts`, P8): hits/misses/evictions/failed-counts counters plus `tokenCountCacheStats()`; the first time a session hits the FIFO cap, one diag line reports the hit rate so far. Measurement first — the numbers say whether real sessions outgrow the cap healthily or thrash it, before any eviction-policy change.
- **Pins & gates:** each item ships with focused tests (attachmentSheets memo, `readJsonMemo`, relay mkdir recovery, cache batching/prune, retention gate + under-cap contract, BM25 budget eviction, sidecar adoption/tamper, counter accounting). Suite now **199 tests / 21 files**; gates green: typecheck/lint exit 0, vitest 199/21.

## [0.1.5] - 2026-12-20 (arc: Fixed: tool-less replies route reasoning; review findings (20.12.2026)

### Fixed

- **Tool-less replies route fragments like the act() path** (`predictionLoopHandler.ts`): the degraded path (refused/zero-tool session) streamed through `block.pipeFrom()` for LLM sources or raw appends for generator sources — both appended every fragment's content as plain text and ignored `reasoningType`, so tagged deliberation rendered inline and LM Studio's internal delimiter separators could leak into the chat (bugreport-reasoning-classification.md, 20.12). Both branches are replaced by one fragment-routing loop mirroring `act()`: reasoning → thinking-styled block, delimiters dropped, everything else → content block; `gen.track` moved inside the loop (no callback, no double-counting), and one loop now serves both token sources. `pipeFrom`'s genInfo attachment is deliberately dropped — the act() path never attached it and the stats footer carries the generation numbers (documented at the call site).
- **Port honesty** (`sdkPort.ts`): `pipeFrom` removed from `ContentBlockControllerPort` — the port mirrors what the handler actually uses, and the fake loses the member it no longer needs.
- **Review findings:** `"ended"` removed from `PredictionFragmentPort.reasoningType` — the SDK 1.5.0 union is exactly `"none" | "reasoning" | "reasoningStartTag" | "reasoningEndTag"` (`LLMPredictionFragmentReasoningType`), so the port no longer claims a value the SDK never sends (GenStats doc comment updated to match). The dead `rtKey !== "text"` guard removed from the fragment-type sampler — `"text"` is never a reasoningType value, the clause could never fire; behavior identical.
- **Histogram correlation:** the per-reply fragment-type histogram now carries a short plugin-side correlation tag (`makeReplyTag`, 4 base36 chars) — minted at handler start, printed on a start line right under the SDK's own request line, and repeated on the histogram line. The host's task id (`Request (fT1Y1t)` in the SDK log) lives on the control-plane message and never reaches the handler controller, so this tag is the plugin-side equivalent that keeps interleaved replies tieable from the log.
- **Pins:** delimiter fakes now carry realistic separator content (`LM_STUDIO_INTERNAL_LSEP_…`) instead of empty strings, so the leak assertion has teeth; new tool-less routing pin (thinking block + ended style, content block, no delimiter leak anywhere); histogram pin additionally asserts the start-line tag ties to the histogram tag. Suite now **163 tests / 17 files**; gates green: typecheck/lint exit 0, vitest 163/17.

## [0.1.5] - 2026-12-20 (arc: Fixed: terminated predict errors phrased; transient footer renders cut (20.12.2026, commit `ed4ec20`)

### Fixed

- **Terminated predict fetches are phrased, not stack-traced** (`predictionLoopHandler.ts`): the SDK surfaces undici's `Fetch.terminate` as a bare `Error("terminated")` with no "Generation failed:" prefix (observed live 20.12 09:30 — the engine had died with a CUDA fault underneath an in-flight reply). The branch previously fell through to `throw error` and the host showed the raw stack trace as "Failed to send message". A new `isTerminatedError` branch — placed after the abort guard, which owns user stops — phrases it as an engine-stop error status (the partial reply above is kept; send the message again to continue) and retries once when nothing was shown yet.
- **Transient footer renders cut** (`predictionLoopHandler.ts`): the stats footer now emits as a single `done` status instead of the waiting-then-done pair, and compaction announce `replaceText` calls are deduped — fewer host re-renders, so the chat pane stops jumping mid-reply.
- **Pins:** both paths covered by boundary tests in `sdkPort.boundary.test.ts`; suite at commit `ed4ec20`: 162 tests green.

## [0.1.4] - 2026-12-16 (arc: Perf: the compaction walk goes parallel + store fast path (16.12.2026)

### Changed

- **The two sequential tokenizer walks are now batched-parallel** (owner analysis 16.12 — the cold-cache compaction path paid one engine round-trip per message, serialized): `findSplitIndex`'s backward budget walk counts each window of 8 messages via `Promise.all` while accumulating strictly backward-order — the result is identical to the sequential walk (earliest open index whose tail fits under `tailBudget`) and the early exit is preserved (an overflowing window ends the walk, no window below is counted). The handler's delta-floor loop batches the same way. Doctrine matches `chunkBoundaries`, which already fanned out; every count stays memoized (source-aware since the defect-wave fix), so warm posts are unchanged and cold posts drop from ~1 engine call per message to ~1 per window.
- **Rehydration scores before it reads** (`injectRelevantOffloads`, toolOffload.ts): the BM25 gate now runs against the incrementally-maintained corpus FIRST, and the offload file is only read for actual matches. Previously every pointer in the window hit the disk on every post, including the ones that scored 0 and stayed untouched. Corpus semantics make this exact: `loadCorpus` indexes every readable file, so a corpus hit ⇔ "file exists and is readable"; an unreadable/evicted file is absent from the corpus and scores nothing — same outcome as before, minus the I/O.
- **Verbatim store skips the whole-file scan when no overlap is possible** (`appendMessages`, archiveStore.ts): a process-level watermark (`file → lastAppendedIndex/lastSeq`) proves that consecutive compactions of one chat append strictly higher indices, so the dedup/seq scan of the full store (up to the 50 MiB cap, re-read and re-parsed on EVERY append) is skipped and records are appended directly. The watermark is an optimization, never a source of truth: it only enables the fast path when the file demonstrably exists (stat), was written by a completed append in this process (header proven compatible), and the incoming baseIndex sits strictly above everything stored — any overlap, restart, or missing file falls through to the full read, so dedup and seq ordering are untouched. Record construction is shared by both paths (`buildRecord`), so shapes cannot drift.
- **Pins:** +2 in `src/tests/archiveStore.test.ts` — the fast path produces byte-identical records (seq/index continuous, tool-call metadata intact) and an overlapping range still converges through the full path with dedup intact. Suite now **160 tests / 17 files**; gates green: typecheck/lint exit 0, vitest 160/17.
- **Not touched (deliberately):** the sequential chunk-generation calls in `summarize` (KV-memory doctrine — parallel generations on one local model contend), `CHUNK_TOKENS` (load-bearing for cache invariants), and `measure()` (schema-exact counting is the 13.12 lesson). The dominant compaction cost remains summarizer generation speed, which is engine-side, not code-side.

## [0.1.4] - 2026-12-16 (arc: Fixed: code-review defect wave (16.12.2026)

### Fixed

- **Retry could duplicate visible output** (`predictionLoopHandler.ts`): `emitted` was set only for text fragments — reasoning blocks and rendered tool request/result cards are visible output that did not mark it, so a connection drop before the first text fragment retried into duplicated thinking blocks/tool cards. `emitted` is now set on reasoning fragments and on every tool-card append; open tool-status cards from the failed first attempt are annotated and cleared before the retry, so no orphaned "callingTool" card survives.
- **Empty summarizer output no longer caches or advances** (`compaction.ts`): `runPrompt` — the choke point for every summarizer path — throws on empty (or preamble-only) responses, so an empty partial can never be cached while `splitIndex` advances and strands the compacted range archive-only (invariant 5: failures are loud). `summarize([])` returns early instead of sending empty material to a merge call.
- **Degraded measurement no longer zeroes tool budgets** (`predictionLoopHandler.ts`): `{used:0, limit:0}` is treated as unmeasurable — `toolBudget()` falls back to the non-LLM default (4000 tokens) instead of 0, which had made `capTools` replace EVERY tool result with its truncation notice over one transient engine wobble. The degradation warning now states what actually happens (compaction DISABLED until measurement recovers) instead of promising chunk-budget compaction that never runs on the blind path; compact-on-blind was rejected (every post would look like a full window and re-summarize endlessly).
- **Offload header strip ate real content** (`toolOffload.ts`): `stripOffloadHeader` removed every leading `#`/blank line, but the writer emits exactly two comment lines + one blank — a tool output starting with Markdown headings lost its first lines on every rehydrate/recall, silently breaking the verbatim promise. Stripping now matches the writer's exact prefix. The rehydration budget is also checked mid-message (no empty "first 0 of N chars" pointers), and `savedBytes` counts bytes minus the full pointer (the old figure mixed chars/bytes and ignored the header).
- **Shared JSON stores: lost updates + torn writes** (new `src/fileStore.ts`): summary cache, compaction state, pins, telemetry and the compaction log were unsynchronized read-modify-write over whole files — parallel chats overwrote each other's entries, and a crash mid-write corrupted a file every loader then swallowed as "empty". All stores now serialize per file (`withFileLock`) and write atomically (temp + rename, `writeJsonAtomic`); pins/telemetry additionally merge fresh disk entries before write-back. Every loader shape-guards its `JSON.parse` (`parseJsonObject`) — a corrupt file degrades to empty instead of throwing downstream; compaction-log lines without a valid `at`/`key` are filtered, protecting `get_context_usage`.
- **Tool budget race** (`toolCap.ts`): the per-call allowance was read from `spent` before the await, so parallel calls in one turn all saw the same stale stand and each took the full remaining budget. The allowance is now reserved synchronously and refunded afterwards; the capping walk also accounts for the actually returned length (kept slice + notice), not the input length.
- **Tokenizer-blind count cache** (`tokenAccounting.ts`): the memo key carried only the rendered text, but one process can serve several models with different tokenizers. Source identity (duck-typed `descriptor.modelKey`/`id`) now rides into the key, so a count taken for model A cannot replay as a hit for model B and corrupt splitIndex/delta figures.
- **measure() failure classification** (`compaction.ts`): `AbortError` propagates instead of degrading into `{0,0}`; the bare-render fallback runs only for errors shaped like a template refusal (`/tool|schema|definition/i`) — engine-down no longer pays a second, equally doomed call per measure. Failure/schema-blind streaks are keyed by engine handle (getters take the source), so chat A's success no longer resets chat B's warning cadence.
- **fingerprint injectivity** (`compaction.ts`): the identity string was `\n`-joined `role:text` — a multi-line message could imitate adjacent turns and collide two different chats onto one key/state record. It is now JSON-encoded. NOTE: fingerprints rotate once — each known chat re-summarizes its history a single time under its new key.
- **Attachment sheets** (`attachmentSheets.ts`): `sheetAddress` hashed the utf8 decoding, collapsing every binary attachment onto the same `\uFFFD` replacement string — different files could collide onto one sheet and inject the wrong content. It now hashes the raw bytes (base64); sheet addresses rotate once (re-extraction). Base64 is syntax-validated before decoding (Node decodes invalid base64 leniently — the old catch was dead code and corrupt payloads were cached as garbage).
- **Pin eviction logging**: evicted pin text no longer reaches the log (hash + length only) — pins can carry secrets or decisive personal data.
- **Session dispose guard** (`predictionLoopHandler.ts`): `session[Symbol.dispose]()` in `finally` is wrapped — a throw there could replace a successful reply with a crash.
- **Tests:** `schemaAccounting.test.ts` + `attachmentSheets.test.ts` adapted to the per-source streak API and the new sheet addressing. Suite stays **158 tests / 17 files**; gates green: typecheck/lint exit 0, vitest 158/17.

## [0.1.4] - 2026-12-16 (arc: Docs: safe-band guidance for low-headroom dual-plugin setups (13.12.2026)

### Added

- **`SETTINGS_REFERENCE.md`: new section "Low-headroom setups — safe band"** derived from the 13.12 overflow incident (35B-A3B on RTX 4090 24 GB, ~80–85 % window fill): measured fill excludes tool schemas and concurrent companion-plugin predicts share the engine KV cache, so "Context size has been exceeded" can fire below `triggerPercent`. Guidance: keep `triggerPercent` in **0.5–0.7** (never > 0.7) when a companion plugin also issues predictions; raise `toolReservePercent` to **30–40 %** for heavy schema blocks. No config-surface or code change — the non-retryable overflow gate (`isOverflowError`, predictionLoopHandler.ts retry gate + boundary pins in sdkPort.boundary.test.ts) already ships in source and in the 21:17 reinstall; companion-side coverage (mid-loop continuity deferral + post-overflow backoff) lands as ai_toolbox FIX-A-RACE. Docs-only arc: gates/canon untouched (158 tests / 17 files).

## [0.1.4] - 2026-12-16 (arc: Perf: two hot stores grow incrementally (13.12.2026)

### Changed

- **`logCompactionOutcome` no longer rewrites the whole file per fire** (owner GO 20:37, post-parity backlog): the fast path is one `stat` plus a positional single-byte tail read plus a plain append — cost O(line), not O(file). The whole-file rewrite-trim now runs only when crossing the 512 KiB cap (rare; identical trim semantics as before: oldest WHOLE lines dropped until the tail fits under three quarters, newest outcome always survives). Foreign content whose tail lacks its trailing newline is normalised with a leading break instead of being glued into one line. Best-effort never-throws contract unchanged.
- **Pins:** +2 in `src/tests/compactionLog.test.ts` — earlier bytes untouched by a later fire (proves the fast path appends, no rewrite) and a tail without newline reads back as two intact lines. Suite now **156 tests / 17 files**; gates green at commit: typecheck/lint/build exit 0.
- **BM25 corpus maintenance went incremental in the same pass** (`loadCorpus`, toolOffload.ts): a single added or evicted file no longer re-reads the whole offload archive — additions are indexed individually, retention drops go stale-entry removal in place (cached keys stay valid across eviction+re-offload because a name IS the content hash). Pins: +2 in recallBenchmark.seeded.test.ts (add-after-build finds the new term with survivors byte-identical; eviction leaves no ghost scoring). Suite now **158 tests / 17 files**.

## [0.1.4] - 2026-12-16 (arc: Accurate-count arc part 2: schema-aware measurement (13.12.2026)

### Added

- **Schema payload now counted EXACTLY, not estimated** (owner GO 18:52): the installed SDK v1.5.0 probe settled the strategy — `applyPromptTemplate` accepts `{ toolDefinitions }` in its options (`LLMApplyPromptTemplateOpts`, d.ts L4457–4473), so the ~43k of downstream tool-schema payload rides into measure()'s render and tokenizer instead of being covered by a stamped calibration constant. **New `src/schemaAccounting.ts`** reconstructs the OpenAI-function definition shape from what the session already advertises (`RemoteTool#name/description/parametersJsonSchema`, forwarded byte-faithfully; unnamed tools skipped, missing keys never fabricated). `measure()` gains an optional definitions parameter and reports honesty on every figure via `Measurement.schema = { toolCount, included }`.
- **Measurement-relay bridge** (owner GO 13.12): **new `src/measurementRelay.ts`** publishes each round's measured figures (`{ v:1, measuredUsed, limit, stampMs, at, schemaIncluded?, toolCount? }`) to the plugin data area via the single rulebook `stateDir("")` (vault-independent; dev-mode fallback covered) so companion plugin ai_toolbox can consume EXACT token counts instead of char-density estimates. Fire-and-forget best-effort write from handlePredictionLoop after prepareChat — a failed write never costs a reply and simply leaves ai_toolbox on its estimation routine; the degraded path (no measurement travels) writes nothing. Pinned by `src/tests/measurementRelay.test.ts` (+1 suite / +5 tests). Canon **17 suites / 154 tests**; typecheck/lint/build green.
- **Handler reordered so measurements see the real offer**: the tool session opens BEFORE `prepareChat` now (a cheap host call starting no rounds — abort-safety guards preserved), so both compaction-relevant measurements (`before`/`after`) carry the schema payload. Trigger evaluation fires at true prompt size (the corrected 13.12 diagnosis: bare figures under-reported by tens of thousands of tokens with a full toolbelt); `toolBudget` headroom and `get_context_usage` become honest automatically through the shared measurement.
- **Honest degradation, never silent:** if a chat template refuses tool definitions, measure() falls back to the bare render ONCE (trigger heuristic stays alive) and marks `schema.included=false` — surfaced as an orange status warning every 3rd consecutive refusal (same cadence doctrine as total measure failures), in diag logs, and in get_context_usage output. Recovery clears the streak on the first counted render. Total failure keeps the pre-13.12 degraded shape (`used=0/limit=0`, one warning channel).
- **Port discipline:** `ToolPort` widened with optional `description`/`parametersJsonSchema` (sdkPort doctrine: widening is a local change); no config-surface keys touched (ARCH rule 2 — persisted defaults/ranges immutable).
- **Pins:** `src/tests/schemaAccounting.test.ts` (9) — byte-faithful definition mapping + skip rules; measured-with-tools > bare when schemas offered; refusal → bare figure + schema-blind marker; warn cadence at 3rd refusal; recovery clears streak; double failure keeps degraded shape without bumping the schema streak. Suite now **149 tests / 16 files**; gates green at commit: typecheck/lint/build exit 0, vitest 149/16.

## [0.1.4] - 2026-12-16 (arc: Accurate-count arc part 1: memoized token accounting (13.12.2026)

### Added

- **`src/tokenAccounting.ts`** — own implementation of the accurate-count recipe (owner GO 18:45, concepts only from rootmonster's src/tokens.ts, no code copied): memoized per-message token counter keyed by sha256 short identity; concurrent duplicates collapse into ONE engine tokenizer call via shared promise; failed counts are never cached (evicted on rejection, retry loudly); insertion-order FIFO bounded at `COUNT_CACHE_LIMIT = 5000`. Wired into all three recount sites — chunk grouping (`compaction.ts`), split-index walk and delta loop (`predictionLoopHandler`) — so unchanged messages are counted **once per process** across repeated compaction evaluations. Structural `TokenCountPort` keeps the port layer intact (ARCH rule 1); union return shape accepts any LMS signature version without casting.
- **Pins:** `src/tests/tokenAccounting.test.ts` (5) — once-per-text, concurrent collapse, independent texts, failure-retry-no-stick, bounded eviction (oldest out / newest kept). Suite now **140 tests / 15 files**; gates green at commit: typecheck/lint/build exit 0.
- **BM25 corpus maintenance went incremental in the same pass** (`loadCorpus`, toolOffload.ts): a single added or evicted file no longer re-reads the whole offload archive — additions are indexed individually, retention drops go stale-entry removal in place (cached keys stay valid across eviction+re-offload because a name IS the content hash). Pins: +2 in recallBenchmark.seeded.test.ts (add-after-build finds the new term with survivors byte-identical; eviction leaves no ghost scoring). Suite now **158 tests / 17 files**.
- **Corrected diagnosis (screenshot discrepancy, owner concern):** `measure()` ALREADY counts through the real chat template (`applyPromptTemplate`, compaction.ts L76–90) — the earlier "fast path skips template" reading was wrong; it reuses a pre-computed measurement. The ~43k gap vs LM Studio's own counter (66,7k reported / ~110K real, zero compactions fired) is **tool-schema payload injected downstream** — documented at compaction.ts L57–59 ("not in this figure, keep headroom"). Schema-aware calibration remains the pending part 2 of this arc: it needs a live SDK probe of what `applyPromptTemplate` can include per LMS version before any constant is stamped.

## [0.1.4] - 2026-12-16 (arc: Hub packaging tool + hub README pattern (13.12.2026)

### Added

- **Hub pack tool** (`scripts/pack_hub.js`) — builds the LM Studio hub package `publish/ai-toolbox-ctx-zipper/` for `lms push`, ported from ai_toolbox's pack_hub to this repo's facts: whitelist staging (fresh rm+rebuild), root runtime/build files, `.VERSION` copied only when present, full `src/` minus `*.test.ts` (hub needs no suites), the nine root docs with missing-file abort. 128-file hub limit enforced pre-push. Verified live: **31 files**. **Owner ruling 13.12: the script is an owner-local tool, deliberately OUT of version control** — gitignored alongside `publish/`; it exists on the owner's disk only and must not be assumed present in a fresh clone (CONTRIBUTING updated accordingly). Suite unchanged at 135/14 green.
- **`README_LM_STUDIO_SIMPLE.md`** (new, tracked) — the hub-facing simple README after the ai_toolbox pattern (owner GO 13.12): derived byte-faithfully from `README.md` via badge-line removal + absolute GitHub locale hrefs; stamp quote line kept. **The packaged `README.md` IS this file renamed** — pack_hub sources it, aborts when missing, and its cleaning block is now an idempotent safety net (href-anchored relative-link rewrite only) instead of the primary transform. Verified live: packaged README hash == SIMPLE hash (cleaning delta 0 bytes); all gates green at commit.

## [0.1.4] - 2026-12-16 (arc: Overflow-match fix + retry gate (13.12.2026)

### Fixed

- **Context-overflow detection now matches LM Studio's live string** (`predictionLoopHandler.ts`) — production evidence from the 13.12 server log: the engine reports window exhaustion as a bare `"Context size has been exceeded."` inside the predict-stream error envelope, which neither existing alternative of `isOverflowError` matched. Real-world consequence on owner machines (17:26): raw "Generation failed" noise instead of the user-facing status — and, because `runPrediction`'s retry gate consults the same predicate, a blind 1/1 retry that simply re-overflowed (`act RETRY (1/1)` logged after the overflow error). Fix widens the predicate (`exceed_context_size | exceeds the available context size | context size has been exceeded`, case-insensitive for the JSON-nested live string) and makes it the **single source of truth**: `handlePredictionLoop`'s status branch carried a drifted duplicate copy that now delegates, so the two call sites can never diverge again. Deterministic overflows skip the blind retry; transient socket drops keep theirs untouched.
- Live-installed verification: rebuilt production.js carries exactly ONE occurrence of the widened pattern (dedupe proven in the bundle), plugin registered cleanly at 17:47 with zero post-install errors. The phrased-status path manifests on the next real overflow — silent until then, by design.

### Removed

- `docs/item4-retrieval-design.md` — the Part-A design record + Part-B spike brief is retired by owner decision (the implemented `zipper_recall` entry above supersedes it); file deleted from the tree.

### Tests

Suite progression **133 → 135 tests / 14 files**. Two new boundary regressions in `sdkPort.boundary.test.ts` pin the exact live envelope (polite status, not a raw rethrow; act runs exactly once — no blind retry on deterministic overflow). Docs swept: badges/test counts ×5 README locales, ARCHITECTURE failure-handling + gates canon, DOCUMENTATION failure-behavior paragraph, CONTRIBUTING suite table row, RELEASE_NOTES Unreleased bullet + footer.

## [0.1.4] - 2026-12-16 (arc: Competitor-parity arc P0–P6 (13.12.2026)

Closing the capability gap vs rootmonster/context-compressor while keeping our wedge intact: lossless archive + recall loop + byte-exact PINs + telemetry are untouched; every addition lands on a green-gate checkpoint, nothing committed without owner GO. Competitor reference notes stay deliberately UNTRACKED (`docs/competitor-notes.md`, per owner decision).

### Added

- **Seeded-fact recall benchmark** (`src/tests/recallBenchmark.seeded.test.ts`) — synthetic facts injected through the REAL production path (offload → archive/compaction → `zipper_recall` → rehydration) with zero fs mocks; proves BM25 deep-fact reach under the 8000-char rehydration budget and honest truncation beyond it, plus recall idempotency via snapshots and object-identity preservation for untouched messages.
- **`get_context_usage` tool** (`src/usage.ts`) — model-queryable window figures: prompt tokens used/limit + %, archive size + recall availability, last compaction stats from the outcome log; rides the same `recallAttached` gate as `zipper_recall`, rebuilt every reply so no figure can go stale, honest "not measured" fallback when ctx didn't travel.
- **Summary consolidation/fold** (`consolidateState` + config `foldSummaryTokens`, int 4000–32000 step 1000, default **12000**) — once the standing state exceeds budget, ONE extra model call folds oldest sections into a denser summary; below budget it is byte-identical pass-through (check costs a token count, never a generation); hysteresis prevents re-fire from folded output. Rides `runPrompt`, so authority demotion covers fold output too.
- **Attachment fact-sheets** (`src/attachmentSheets.ts`) — every file attachment gets its first-encounter sheet extracted verbatim (numbers incl. intact dates, code paths, compound identifiers) and cached hash-addressed under `.context-zipper-factsheets` beside the archive stores; identical content converges on one copy, stable hashes are never re-extracted, cache survives restarts by construction. Capability limits are honest and marked: `base64:` identifiers decode offline; `local:` references need the client connection (private on the plugin surface) → explicit unextractable marker with reason; images carry metadata facts + "no vision path" marker (SDK 1.5 exposes none to plugins). Injected as a compact section between pins and compressed state — ONLY for attachments already below the compaction cut, so it replaces raw content weight instead of adding to it.
- **Marathon-round observability** (`MARATHON_ROUND_WARN_AT = 10`) — one-shot diag past 10 tool rounds in a single reply; overflow status names the round count when rounds ran. True mid-turn compaction is architecturally blocked on SDK 1.5's `act()` surface (observation-only hooks, no history mutation/pause) — mitigation chosen by owner over replacing the act pass blind; findings recorded for a possible own-loop spike later.

### Changed / Hardened (P6 audit)

- **Provenance hardening extended to every injection edge** (`demoteAuthorityLines`): new whole-line-anchored override patterns ("ignore/disregard/forget previous…", "you must/shall/will now…") join the role markers; lossless quoting, idempotent, mid-sentence mentions untouched. **Legacy state documents are sanitized at `buildChat`'s injection edge** — this retires the transcript/cache version-bump question with NO refill: new summaries are already demoted at `runPrompt`, stored records stay verbatim (losslessness), pins are never touched. Fact-sheet injection demotes per entry after assembly, catching filename-smuggled markers; hostile document bodies can't ride fact lists structurally.
- Docs parity sweep: README ×5 locales (badges → 133 tests/14 suites, tools "2 offered", new Highlights bullet), SETTINGS_REFERENCE gains the `foldSummaryTokens` row and the corrected tool-surface statement ("8 fields" header was stale — now 11).

### Tests

Suite progression across the arc: 90/9 → **133 tests / 14 files** green; typecheck/lint/build exit 0 at every checkpoint. New suites: recall benchmark (4), usage (5), provenance extension (+5 incl. buildChat edge + override patterns), consolidation (6), attachment sheets (9).

## [0.1.4] - 2026-12-16 (arc: fragment-type histogram diag, 12.12.2026)

### Added

- **One `[CtxZipper][diag] fragment types this reply:` line per completed reply** (`predictionLoopHandler.ts`) — counts every fragment's `reasoningType` key (structural delimiters included) into a JSON histogram emitted when the reply completes, on both the act() and the tool-less path. Purpose: settle from logs, not inference, the owner-reported symptom "deliberation renders as plain text / no thinking box": if the histogram shows no `reasoning`/delimiter keys, classification never happened upstream (model template / LM Studio parsing) and there is nothing a loop handler can route into a collapsible block. Routing itself is now pinned by three new boundary tests (thinking-block routing + delimiter non-leak; histogram counting incl. structural fragments; one diag line per reply). Suite **90 tests / 9 files**.

## [0.1.4] - 2026-12-16 (arc: summarizer pollution fix, 12.12.2026)

### Fixed

- **Deliberation preamble stripped from state documents** (src/compaction.ts) — thinking-capable summarizers sometimes emitted their own planning prose ("The user wants me to...", "Let me merge...", "Wir mussen...") before the actual document; production evidence: 46 of 47 stored summaries were polluted, and the junk rode into every later turn via buildChat's "# Compressed state" injection while later summarize/merge rounds copied it forward. `runPrompt` (the single model-call choke point) now cuts everything before the first known section-heading line; clean documents are untouched, heading-less text is kept verbatim with a [CtxZipper][diag] warning instead of silent guessing. Every cut is diag-logged with dropped-char count.
- **Chunk-cache refill** (SUMMARIZER_TRANSCRIPT_VERSION 3 -> 4) — pre-fix polluted partials can no longer be replayed via cache HIT; the next compaction regenerates each conversation's chunks once, cleanly. Suite **87 tests / 9 files** (3 new preamble-strip unit tests).
## [0.1.3] - 2026-12-12

### Added

- **Configurable tool-budget reserve (`toolReservePercent`)** — the hard-coded quarter (`max(8000, limit × 0.25)`) in `toolBudget()` becomes a config knob (int %, min 5 / max 50 / step 5, default **25** = old behaviour unchanged). Floor stays `RESERVE_FLOOR_TOKENS = 8000` regardless of percentage; share clamped to 5–50 % whatever is stored. Motivation: per-model variation in how much tool-schema overhead eats a window — one app-wide value lets each setup calibrate instead of guessing.
- **Rolling compaction-outcome log (`src/compactionLog.ts`, new)** — one JSONL record appended to `ai-toolbox-ctx-zipper-compactions.jsonl` beside the state dir on **every** compaction fire, including still-too-big failures: timestamp, fingerprint key, duck-typed model label, context limit, tokens before → after, triggerPercent, message/chunk counts. Best-effort write (a failing disk never costs a reply; diag line only), trimmed by dropping oldest whole lines at `MAX_LOG_BYTES = 512 KiB` down to the 75 % target. Purpose: calibrate `triggerPercent` empirically per model instead of by intuition. Live-verified: two real entries post-reload (`101737 → 7247`, −93 %, trigger 0.40; `72040 → 11507`, −84 %, trigger 0.10), model label degrading to `"unknown"` exactly as designed on this SDK version. Suite **84 tests across 9 files**.
- **Braille dial on the compaction banner (`predictionLoopHandler.ts`)** — ambient spinner (option #5 frame set `⠋⠙⠹⠸⠼⠴⠦⠧`) rotated every 150 ms while `summarize()` works, sharing one line with the summarizer's live progress text via its existing `onProgress` hook. Purely cosmetic layer: final resting banner unchanged on all paths, dial stopped via `finally`, fully inert when `showStatus` is off — no changes to `compaction.ts`/`sdkPort.ts`.

## [0.1.4] - 2026-12-16 (arc: Item 4B: zipper_recall retrieval tool (12.12.2026)

### Added

- **`zipper_recall(query, topK?)`** — the plugin's first provided tool (`src/recall.ts` + exported `recallOffloads` in `src/toolOffload.ts`): lets the model explicitly search this conversation's offloaded archive mid-turn instead of relying on lexical luck per post. Built via SDK `rawFunctionTool` (EXP-RAW-FUNCTION); dispatched natively by `act()`'s Tool union — no sdkPort widening needed, no new interception logic. Rides capTools like every other tool, so results obey `maxToolResultTokens` and the shared budget automatically; internal slices share one `REHYDRATION_BUDGET_CHARS` allowance with honest per-hit markers (`first N of M chars` / `complete`). Offered only when archiving is on. Best-effort throughout: broken recall yields a guidance string, never an error into the loop. Design record updated in `docs/item4-retrieval-design.md` (Part B → IMPLEMENTED).
- **Tests**: 5 new cases (`src/tests/recall.test.ts`) — ranking/topK ordering, budget honesty markers, empty/missing-root degradation, evicted-file skip mid-read, tool shape + implementation path. Suite now **76 tests across 8 files**.

### Changed

- `predictionLoopHandler.ts`: appends the recall tool to session tools when `vaultPath !== ""`; gate rationale documented inline (empty vault = nothing to recall). `index.ts`'s "we do not provide tools" comment superseded — one deliberate exception exists.

## [0.1.4] - 2026-12-16 (arc: Improvement arc items 1–4 (12.12.2026, commit `67a984a`)

### Added

- **Verbatim pin channel** (`src/pins.ts`, new; config `maxPinChars` default 4000): any message line starting with the `📌 PIN:` marker is harvested every post into a per-conversation JSON store (`ai-toolbox-ctx-zipper-pins.json` in the plugin data dir), evicted oldest-first at the cap. Pins are injected **verbatim** between the memory note and the compressed state — no model call touches them, so no summary can soften what was pinned; where prose disagrees, the pinned lines win. The summarizer's `memoryNote` teaches the convention to the model. Live-verified post-reload: `pins harvested: 2 new, 2 standing`.
- **Structured summaries with a verbatim Evidence section** (`src/compaction.ts`): state sections reworked around Decisions+rationale, Paths/files/constants (namespaced values reproduced exactly), Open questions, and an `## Evidence (verbatim excerpts only)` block — briefing rule: *evidence is copied, never composed*. `SUMMARIZER_TRANSCRIPT_VERSION` bumped **2→3** so the chunk cache refills once cleanly instead of mixing transcript formats. Live-verified: `key=2:` pre-reload → `key=3:` MISS post-reload; one P3b compaction measured end-to-end (`11271 → 8057/28160 tokens`).
- **Never-refetched telemetry** (`src/telemetry.ts`, new): per-message accounting of offloaded content-hashes (left the window) vs rehydrated ones, idempotent merge into `ai-toolbox-ctx-zipper-telemetry.json`. The diag line `[CtxZipper][diag] memory telemetry: X left, Y re-fetched, Z never` fires **only on change** (`added > 0 || refetchedNow > 0`) — silent by design when nothing new moved.
- **BM25 retrieval-based page-in** (`src/toolOffload.ts`, exported + unit-tested): `bm25IndexDocument`, `bm25Score` (k1=1.5, b=0.75), `meanDocumentLength`; a lazy per-root corpus index rebuilt only when the file set changes; strict `score > 0` gate replaces head-overlap counting and ranks candidates. Live-verified: `Rehydration: ~8000 chars page-in matched the current request`. Design record for Part B (`zipper_recall`) in `docs/item4-retrieval-design.md`; implementation deferred by Owner choice.

### Changed

- **`ToolUseSession opened=` diag emits only on state transitions** (`predictionLoopHandler.ts`, module-level `lastSessionSignature`): a stable tool set no longer re-emits ~40 identical lines per day into the very window being compressed; `ctl.debug` keeps per-round tracing.
- The same diag line now reports what the model is **actually offered**: `tools=<host-session count> offered=<N>` plus `(zipper_recall)` whenever the session has tools to ride alongside (`predictionLoopHandler.ts`). Previously `vaultPath` was resolved after the log, so a fresh 4B build still logged only the host-session count — indistinguishable from a stale one. The transition signature counts the recall attachment as part of session state too. Note: recall needs **no vault** — offloads also accumulate under the plugin's fallback state dir (`archive.ts` `stateDir`) when `vaultPath` is unset; an earlier "vault required" gate silently disabled it for unconfigured setups (caught live at 17:45 via `offered=105`).
- Transcripts/rendering unchanged contract-wise: pin block rides between memoryNote and state (`compaction.ts` section push); `docs/ctx-zipper-improvements.md` removed at closeout, `docs/item4-retrieval-design.md` kept as the Part-A record + Part-B spike brief.

### Validation (12.12.2026)

- Gates green at commit: typecheck clean; vitest **71/71 across 7 files** (`compaction`, `archiveStore`, `sdkPort.boundary`, `toolOffload.rehydrate`, `pins` ×12 boundary, `telemetry`, `bm25`).
- Live production verification post-reload: pin harvest fires, BM25 page-in matches the current request, offload/rehydration counters pair cleanly (49/49), v3 chunk-cache refill observed.
- Item-3 **live-verified 12.12**: the diag fired in production (`[CtxZipper][diag] memory telemetry: 2 fact(s) left the window, 0 re-fetched, 2 never re-fetched (+1 new this post)` at 17:20:43). End-to-end chain proven on live messages: extraction reads pointer text from multi-part tool-message content (`getText()` surfaces it), incremental gating holds (silent turns between changes emit nothing), and the `never re-fetched` counter is the measurable signal item 4A's design doc targeted. Pointer format at `toolOffload.ts` L140 matches the extraction regex `/content-hash ([0-9a-f]{16})/` (L398).
- Item 4B (`zipper_recall`) remains deferred: `index.ts` deliberately provides no tools ("We do not provide tools") — pickup requires an sdkPort/tool-registration extension reviewed on its own merits (Phase 4 fence).

## [0.1.4] - 2026-12-16 (arc: LLM-perspective improvement arc (11.12.2026)

### Added

- **Selective rehydration / page-in** (`src/toolOffload.ts`: `injectRelevantOffloads`, `REHYDRATION_BUDGET_CHARS = 8000`, exported `POINTER_MARKER`): offloading was one-way — once a giant tool result became a pointer, its bytes could never return. The handler now lexically matches the window's pointers against the most recent user turn (words ≥4 chars, no embeddings) and swaps matching file heads back into their pointer slots under an 8000-char-per-turn budget, marked `[rehydrated from offload <hash> …]`. Best-effort like the offloader (failure → verbatim window), tool pairing survives (`toolCallId` intact via `SdkChatMessage.from`), window copy only — durable stores never see it. Wired in `prepareChat` between offload and `buildChat`.
- **Compaction hysteresis floor** (`DELTA_TOKEN_FLOOR = 512` tokens, `predictionLoopHandler.ts`): rounds whose new material between baseIndex and the cut is below the floor are skipped with a diagnostic — at ~45 tok/s write speed a model call costs real seconds, and barely-new deltas add nothing. The empty-delta guard still covers the zero case; this covers near-zero.
- **Measure-failure surfacing** (`getConsecutiveMeasureFailures` / `shouldWarnMeasureDegraded`, `compaction.ts`; handler wiring): after 3 consecutive `measure()` failures an orange "Measurement degraded — compaction running on chunk budget only" content block appears (showStatus-gated) plus a diag log; the counter resets on any success. Closes the last silent-degradation gap ("noisy over silent").
- **Rehydration tests** (`src/tests/toolOffload.rehydrate.test.ts`, 5 tests, real temp-dir fixtures): match → page-in with header stripped and toolCallId intact; no-match → identity-preserving passthrough; evicted file → pointer survives; no user turn → no-op; marker contract. Suite total now **4 files / 47 tests** (compaction 26 + archiveStore 4 + sdkPort.boundary 12 + rehydrate 5).

### Changed

- **Negative-constraint rule in the summarizer briefing** (`compaction.ts` `briefing()`): "rejected approaches, things that already failed, and instructions not to do X must survive under 'Limits and constraints'" — failure/negation facts can no longer be dropped as narrative. Pinned by the prompt contract test.
- **Chunk-cache key namespacing** (`compaction.ts` `summarize()`): keys are now `` `${SUMMARIZER_TRANSCRIPT_VERSION}:${chunkTokens}:${hashOf(rendered)}` `` — changing `chunkTokens` cleanly invalidates prior keys (one deliberate refill) instead of boundary-reshuffled partial misses; the exported version constant marks intentional transcript-format changes. **One-time full cache refill on deploy is expected** (transcript format changed too, see next bullet).
- **Honest truncation marker in transcripts** (`renderOne`): tool results over 2000 chars render with `[truncated: N chars total, first 2000 shown — full text archived or offloaded]` so the summarizer never reads a head as the whole result. Pinned by two contract tests.

### Validation

- Gates green at commit (11.12.2026): `typecheck`, `lint`, `build`, vitest **47/47** across 4 files. Deferred with rationale: two-slot state document (buildChat already keeps the stable prefix ahead of the churn; contract-cost outweighs merge savings at current scale).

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

## [0.1.1] - 2026-12-05

### Performance

- `toolBudget()` reuses the measurement `prepareChat` already took of the exact chat object it returns (new optional `pre?: Measurement` parameter, call site passes `prepared.ctx`) — removes one full `applyPromptTemplate + countTokens` pass per turn. Only the degraded compaction-failure path (no measurement available) takes a fresh one.
- Chunk-boundary detection in `compaction.ts` now runs via order-preserving `Promise.all` — deterministic chunk boundaries unchanged, less idle time while scanning the delta.

### Fixed

- Retention-cap diagnostic logs derive the MiB number from `MAX_STORE_BYTES` (`Math.round(MAX_STORE_BYTES / (1024 * 1024))`) instead of a hardcoded literal — both "archive paused" log lines stay truthful if the cap constant ever changes.

## [0.1.0]

### Added

- Initial release: context-window compaction plugin for LM Studio (`zipperEnabled`, `triggerPercent`, `keepRecentTokens`, `chunkTokens` settings; prediction-loop handler; conversation archive store).