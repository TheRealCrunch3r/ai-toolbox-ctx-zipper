# AI Toolbox Context Zipper — Code Audit

## Verdict

**Do not ship.** The existing test, typecheck, lint, and build checks pass, but deterministic simulations confirm data loss, cross-vault state contamination, token-budget bypasses, indefinite waits, and cleanup failures.

## Scope and verification

Read-only review of `C:\Source Code\LM Studio Plugins\ai-toolbox-ctx-zipper`. No fixes or test files were added during the review.

Checks performed during the review:

- `npm test`: 29 test files and 289 tests passed.
- `npm run typecheck`: passed.
- `npm run lint`: passed.
- `npm run build`: passed.
- Focused simulations were run against the compiled modules in `dist/`.
- Final Git status showed only the pre-existing modified/untracked files.

## High-priority findings

### 1. High — tool-result budget can be exceeded

**Location:** `src/toolCap.ts:39-43, 57-70`

- Strings of length `<= 200` pass through without decrementing `budget.left`.
- Non-string containers have no total serialized-size bound.
- `capText` appends the truncation notice after slicing without counting it against the allowance.

Simulations:

- `capResult(Array.from({ length: 1000 }, () => "short"), 1)` returned all 1000 items unchanged, approximately **2001 estimated tokens against a maximum of 1**.
- `capResult("x".repeat(1000), 1)` returned **247 characters**, approximately **62 estimated tokens**.
- With a maximum of `0`, it still returned **218 characters**, approximately **55 estimated tokens**.

**Concrete fix:** charge every returned payload string, include the notice in the allowance, and enforce a final serialized/token ceiling. If preserving an arbitrary tool-result shape conflicts with the hard cap, use a schema-aware bounded fallback rather than silently exceeding the budget. Add tests for zero/small budgets and results containing many short strings.

### 2. High — concurrent archive appends lose records

**Location:** `src/archiveStore.ts:206-353`

`appendMessages` performs read/rewrite/append and sidecar updates without `withFileLock`.

In **12 trials** of two concurrent first appends to the same file, a record was lost in **all 12 trials**. Both callers reported `ok: true, appended: 1`, but the final file contained only one message.

**Concrete fix:** lock the entire read-modify-write transaction, including sidecar and watermark updates; use atomic writes. Use a cross-process lock if multiple plugin processes can write the same vault.

### 3. High — file-cache instances overwrite each other

**Location:** `src/cache.ts:54-123`

Each `createFileCache` instance keeps its own in-memory `store`, and `loadStore()` does not reload the file inside `withFileLock`.

With two preloaded instances, after `a.set("from-a", "A")` and `b.set("from-b", "B")`, a fresh instance returned `fromA: undefined` and `fromB: "B"`: one update was lost.

**Concrete fix:** reload and merge the latest file contents while holding the lock, then write atomically. Add a two-instance concurrent-writer regression test.

### 4. High — in-memory state leaks across vaults

**Locations:**

- `src/archive.ts:85-103` — `memoryState`
- `src/pins.ts:45, 104-162` — `memoryPins`
- `src/telemetry.ts:36, 75-146` — `memoryTelemetry`

These process-wide maps are keyed only by conversation `key`, not by vault.

Confirmed simulations:

- With the same key in two vaults, vault A's disk record contained `vault A summary`, but `loadRecord(vaultA, key)` returned `vault B summary` and `splitIndex: 9`.
- Pins returned `["vault A fact"]` from A, then `["vault A fact", "vault B fact"]` from B, and both facts again from A.
- Telemetry reads from both vaults returned the combined `hash-a`/`hash-b` window and `hash-a` refetch entry.

**Concrete fix:** key every in-memory store by canonical `vaultPath` plus conversation key, or use per-vault store instances. Add A→B→A isolation tests.

A related identity risk exists in `src/compaction.ts:216-220` and `src/predictionLoopHandler.ts:461-468`: the record key is derived only from the first three non-system turns. Identical openings can collide. Use a stable conversation identifier and vault namespace rather than relying on that opening alone.

### 5. High — same-second transcript overwrite

**Location:** `src/archive.ts:124-179`

`stamp(at)` has one-second resolution, and `fs.writeFile` directly overwrites the destination at lines 174-175.

A same-folder simulation produced `sameTranscript: true`, one transcript file, `containsA: false`, and `containsB: true`: the first transcript was overwritten.

**Concrete fix:** generate unique names using milliseconds plus a UUID/random suffix, write atomically with no-clobber semantics, and retry on collision.

### 6. High — tool-use session can leak

**Location:** `src/predictionLoopHandler.ts:112, 185-234`

The session starts at line 112, but preparation happens at line 185 before the main `try/finally` beginning at line 234. Configuration, preparation, or abort failures can therefore bypass session disposal.

**Concrete fix:** put the main `try/finally` immediately around everything after session creation, including preparation. Ensure both command and normal paths share the same disposal logic.

### 7. High — post-compaction chat drops prepared content

**Location:** `src/predictionLoopHandler.ts:524-528, 784-791`

The initial candidate uses `preparedWindow` and `attachmentSheets`. The final candidate is rebuilt from `windowMessages` and omits `attachmentSheets`.

Consequently, rehydrated offload content and attachment fact-sheets can disappear after compaction, while the post-compaction measurement is taken on that degraded candidate.

**Concrete fix:** rebuild the final candidate from the same prepared content and include attachment sheets; measure the exact chat that will be sent.

### 8. High — selection timeout does not bound the runner

**Location:** `src/selection.ts:149-188`

The timeout aborts the supplied signal but does not race the runner promise.

Simulations:

- A runner resolving after 40 ms with `timeoutMs = 5` returned `ok`, IDs `[1]`, `fellBack: false` after about **52 ms**.
- A never-resolving runner remained pending after **50 ms** despite the 5 ms timeout.

**Concrete fix:** race the runner against timeout and external-abort promises, abort the controller, and handle late runner rejection so it cannot become unhandled. Test both late resolution and a permanently pending runner.

### 9. High — batched split search can return `-1`

**Location:** `src/compaction.ts:268-323`

When a later batch overflows on its first message, `open` is set to `history.length`, discarding the previously feasible tail.

Simulation with 20 user messages of ten tokens each, `systemTurns = 0`, and `tailBudget = 80` returned **`-1`**. The earliest feasible safe split was **index 12**.

**Concrete fix:** preserve the last feasible `open` index when `overflowAt === 0` in a subsequent batch. Add this exact multi-window regression case.

### 10. High — fallback cancellation is swallowed

**Location:** `src/compaction.ts:178-188`

The initial catch rethrows `AbortError` at line 155, but the bare fallback catch at lines 185-188 converts it to `{ used: 0, limit: 0 }`.

A simulation returned `{ used: 0, limit: 0 }` after two render calls instead of propagating cancellation.

**Concrete fix:** rethrow `AbortError` in the fallback catch using the same abort-error handling as the outer catch.

## Medium and lower-priority findings

### 11. Medium — selection prompt and parser limits disagree

**Location:** `src/selection.ts:98-104, 113-130, 174-175`

The prompt defaults to eight IDs while parsing accepts IDs through `chunkCount`. A nine-chunk batch produced a prompt saying “between 1 and 8,” but a runner returning `[9]` was accepted with outcome `ok`.

**Concrete fix:** derive one limit and pass it consistently to both prompt and parser.

### 12. Medium — surrogate boundary can cause non-progress

**Location:** `src/selection.ts:25-46`

`chunkText("a😀", 1)` did not terminate within 200 ms; the worker had to be terminated. Surrogate backoff can set `end` back to `offset`, causing an infinite loop.

**Concrete fix:** use code-point-aware boundaries and an explicit progress guard; test small chunk sizes and surrogate pairs.

### 13. Medium — offload retention and writes can lose or corrupt data

**Location:** `src/toolOffload.ts:64-122, 193-200`

Retention deletes oldest `.txt` files without checking live pointers, and offload writes are direct, non-atomic writes. A deleted referenced body can leave a pointer whose full text is unavailable.

**Concrete fix:** use reference-aware retention and temporary-file-plus-rename writes.

### 14. Medium — resource bounds are incomplete

**Locations:**

- `src/compaction.ts:651-653`: one token-count operation per message is started through unbounded `Promise.all`. Use bounded concurrency while preserving order.
- `src/attachmentSheets.ts:137-160`: base64 is decoded before any byte-length cap. Enforce an input byte/encoded-length limit before allocation.
- `src/attachmentSheets.ts:342-348`, `src/cache.ts:33-47`, and `src/fileStore.ts:20, 93`: outer maps lack explicit eviction despite bounded-cache intentions. Add LRU/TTL or bounded per-vault ownership.

### 15. Medium — unknown tokenizer identity can share counts

**Location:** `src/tokenAccounting.ts:45-53, 60-71`

Sources without a model identifier or ID all use `"unknown-source"`, allowing different tokenizers to share cached counts for identical text.

**Concrete fix:** bypass memoization or use a per-source cache when no stable tokenizer identity exists.

### 16. Medium — malformed numeric input defeats slicing safeguards

**Location:** `src/textSafety.ts:16-21`; related configuration ranges are in `src/config.ts:27-37, 76-86`.

Direct checks produced `safeSlice("abc", -1) === "ab"` and `capResult(text, Infinity).length === 1000`. The schemas reduce normal UI exposure but do not protect malformed persisted values.

**Concrete fix:** validate finite, non-negative budgets at configuration/tool boundaries and handle invalid values explicitly in the slicing helper.

### 17. Low — non-positive `topK` still returns one hit

**Location:** `src/toolOffload.ts:598-635`

`ranked.slice(0, Math.max(1, topK))` returns one hit for `topK <= 0`, despite the schema's 1–5 contract.

**Concrete fix:** validate `topK` and return no hits for non-positive values.

## Recommended fix order

1. Enforce hard tool-result budgets.
2. Make archive/cache writes concurrency-safe and partition all state by vault.
3. Fix transcript collisions and session cleanup.
4. Repair compaction split/cancellation behavior and selection timeouts.
5. Rebuild the final chat from the prepared content, then address resource limits and edge cases.

## Final verdict

**Do-not-ship until the high-priority findings are fixed and regression-tested.**
