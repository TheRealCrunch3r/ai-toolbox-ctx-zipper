# Architecture — ai-toolbox-ctx-zipper

Deep dive into how ctx-zipper compacts a chat in place. User-facing behavior lives in
[DOCUMENTATION.md](DOCUMENTATION.md); every setting is documented in [SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md).

## Module map (`src/`)

| File | Responsibility |
|---|---|
| `index.ts` | Plugin entry: registers the prediction-loop handler and config schematics via `context.withGlobalConfigSchematics` (global/app-wide, since 11.12) |
| `predictionLoopHandler.ts` | The takeover point — runs on **every iteration** of the generation loop, including the intervening model calls of a running tool round; orchestrates measure → prepareChat → compact/respond/act |
| `compaction.ts` | Compaction engine: measurement (`measure()`), split selection (`findSplitIndex` — backward budget walk counted in parallel windows of 8 since 16.12, identical result, early exit preserved), state-document summarization + merge (reasoning-free channel preference, deliberation-preamble strip, and linear deliberation-tag/LSEP stripping at the single model call), sequential S2 chunk loop (generation stays sequential — KV-memory doctrine) |
| `archiveStore.ts` | Verbatim JSONL transcript store per conversation; dedup by `index`/`seq`; 50-MiB cap with **pause-not-delete** semantics (`MAX_STORE_BYTES = 50 * 1024 * 1024`); process-level watermark (16.12) — strictly-higher appends skip the whole-file dedup/seq scan; overlap, restart or missing file falls through to the full read |
| `toolOffload.ts` | Tool results above 8000 bytes leave the context before measurement — written to `<content-hash>.txt`, replaced by a pointer with preview — and page-in is selective: `injectRelevantOffloads` BM25-scores the newest user turn against the incrementally-maintained offload corpus (full bodies) and reads a file only for actual matches (score-before-read, 16.12), swapping matching file heads back under an 8000-char budget; shared, deduplicated store capped at 50 MiB with mtime-based eviction (`Retention:` log lines) |
| `toolCap.ts` | Per-tool reply ceiling (`maxToolResultTokens`) applied **before** the model sees a result — an oversized result returns the honest spent-budget marker (never a silent blank), and an aborted invocation is abandoned with its allowance refunded; compaction runs ahead of the reply, not inside it |
| `cache.ts` | Chunk-summary cache keyed by content hash; sealed-chunk keys stay prefix-stable across append-only growth; cache hits suppress repeat model calls (verified: `b2.calls === 0`); keys namespaced by SUMMARIZER_TRANSCRIPT_VERSION (v5, 12.27) so format changes force one clean refill instead of mixed-format merges |
| `attachmentSheets.ts` | First-encounter fact-sheets for file attachments: verbatim facts (numbers/paths/identifiers) from readable text, hash-addressed cache under `.context-zipper-factsheets`, explicit unextractable markers with reasons; injected between pins and compressed state only for attachments below the compaction cut (P5, 13.12) |
| `usage.ts` | `get_context_usage` tool + the `#usage` command report — one builder (`buildUsageReport`) serves both callers so the two can never drift; window %, archive/recall figures, last-compaction stats from the outcome log; rides the same recallAttached gate as `zipper_recall`, rebuilt every reply (P1b, 13.12) |
| `commands.ts` | Hashtag-command surface: `detectCommand` (first word of the most recent user message only, case-insensitive exact-match table) + `buildCompactReport` — every line a measured figure or an explicit refusal; the #compact report is built from the forced pass's `CompactionOutcome`, never guessed |
| `sdkPort.ts` | Structural port layer over the SDK — see below |

## The prediction-loop takeover

LM Studio core forbids tools-provider + `predictionLoopHandler` inside one plugin (boot crash, verified
21.08.) — hence two packages. `pullHistory()` delivers a **copy**; this handler decides what actually
reaches the model via `source.respond` / `source.act`. The UI keeps showing every message; only the
prompt is shortened. Because the hook fires mid-loop (including between tool rounds), compression takes
effect *inside* a session, before the host stops hard at the window limit — evidence LOG_1: FULL STOPs
at 128,247 / 130,205 / 131,855 tokens on a 128k-window run.

Foreign tools are passed through at runtime via `startToolUseSession` (experimental SDK API). A refused
session degrades to a tool-less reply with a loud status line; a session that opens but offers zero tools
is flagged, never passed off as success.

## Hashtag commands (`#compact` `#compress` `#usage`)

Detection runs in the handler right after the session opens (`commands.ts` `detectCommand`): only the
first word of the most recent **user** message can fire a command — prose never does, and an older
command never re-fires behind a newer one. `prepareChat` takes a mode (`reply` | `usage` | `force`):

- **usage** measures and returns the window as-is — no trigger gate, no compaction, no prediction.
- **force** runs the full pipeline even below `triggerPercent` and below the delta floor (the user's
  typed command is the decision), but the empty-delta guard still holds — a forced pass can never
  re-summarize nothing. Every outcome rides back as a `CompactionOutcome` object; the report is built
  from it, never guessed.
- **reply** is the normal path, untouched.

Command answers go through `emitCommandReply`: one Context-labelled block (`includeInContext: false` —
user-facing only), no prediction, no measurement-relay write, no stats footer. Both report builders
degrade to honest strings instead of throwing into the loop.

## Safe-cut rules (`isSafeCut`)

- **Never split a tool request from its result** — a cut point between the two breaks pairing and kills
  the round downstream.
- System messages are a hard floor; user-boundary cuts are preferred where possible (`findSplitIndex`:
  system-floor, user-cut preference, `-1` fallbacks).
- The retained tail is budgeted in **tokens**, not messages — one tool result can outweigh forty ordinary
  replies; `keepRecentTokens` counts backwards from the end of what will be sent.

## KV-prefix stability & chunk cache

Summaries are produced over sealed chunks (`chunkTokens`). Cache keys derive from content hashes, and
sealed-chunk keys remain **prefix-stable** across append-only history growth: appending new turns never
invalidates summaries of older content, so the shared prompt prefix survives between compactions — the
KV-cache stays warm. A cache hit suppresses the model call entirely; a non-empty cached summary is still
pushed into the result (the empty-summary trap found in ai_toolbox's observer mode must not exist here).

## Measurement & degradation

`measure()` runs `applyPromptTemplate + countTokens` against what will **actually be sent**. Engine-side
template failures (e.g. a 500 `Conflicting thinking settings: enable_thinking=false with reasoning_effort=high`
Jinja rejection) are caught and degrade to an unmeasured pass (`{ used: 0, limit: 0 }`): the trigger is
unevaluable on a blind figure, so compaction is **disabled** until measurement recovers (orange warning
every 3rd consecutive failure) and `toolBudget()` falls back to its unmeasured default (12000 tokens)
instead of zeroing — `[CtxZipper][diag] measure() failed` and the `toolBudget: DEGRADED` lines make the fallback observable. Cancellation
(`AbortError`) propagates instead of degrading; the bare-render fallback for schema refusals runs only
when the error shape names a refusal. Failure/schema-blind streak counters are per source (engine handle),
not module-global. `toolBudget()` reuses the measurement `prepareChat` already took of the exact
chat object it returns (`pre?: Measurement`) — one full template pass per turn is saved (v0.1.1).

## act() failure handling

- Transport failures before anything was shown: **exactly one retry**, then user-facing phrasing — never
  a propagated crash, never an infinite loop. Deterministic context overflows are exempt (the identical
  oversized prompt can only overflow again).
- Overflow errors are phrased for the user and swallowed. One predicate (`isOverflowError`, fix 13.12)
  owns every known phrasing — case-insensitive, including LM Studio's live `"Context size has been
  exceeded."` string nested in the predict-stream error envelope — and both call sites (status branch +
  retry gate) route through it, so they can never drift apart again.
- Malformed tool calls after visible output are phrased and swallowed (the fragment already reached UI).

## SDK decoupling via the port layer (Phase 4)

`predictionLoopHandler.ts` no longer names SDK types directly: every surface (controller, content-block
controller, tool-status controller, prediction fragments, act options, tools, config reader) flows through
**structural port types** in `sdkPort.ts` describing only consumed members. Two deliberate exceptions:

1. `ChatPort = Chat` — the SDK `Chat` class has private members, so no structural shape can stand in, and
   `Chat` values cross into `compaction.ts` public signatures anyway.
2. The two `source.act` boundaries use one audited, commented cast to the SDK's non-exported `Tool[]` union.

The boundary suite (`src/tests/sdkPort.boundary.test.ts`, 14 tests) pins this contract with plain fakes —
including both config getters (per-chat twin + global reader) resolving to the same values after the
11.12 scope switch, and the live-envelope overflow regressions (polite status for LM Studio's real error
string; no blind retry on deterministic overflow).

## Gates & test canon

`npm run typecheck` · `npm run lint` · `npm run build` · `vitest run` — last verified green 30.12.2026:
**49 files / 433 tests** (per-suite counts via `npm test`; incl. the measurement-relay bridge suite, the archiveStore watermark pins and the 16 hashtag-command pins). The cross-plugin channel since 13.12 is `src/measurementRelay.ts`: every round publishes `{v, measuredUsed, limit, stampMs, schemaIncluded?}` to the plugin data area; ai_toolbox reads it when fresh and falls back to its estimation routine otherwise. Live-verified in LMS on the installed build — incl. the overflow-match fix (server-log evidence, single widened-pattern occurrence in production.js proving the dedupe, clean registration, zero post-install errors). ctx-zipper's own gates are the four commands above.

Terms used here are defined in [GLOSSARY.md](GLOSSARY.md).