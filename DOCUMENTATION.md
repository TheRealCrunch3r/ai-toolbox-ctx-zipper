# Documentation — ai-toolbox-ctx-zipper

User-facing behavior: what compaction does to your chat, how reversibility works, retention limits, solo
vs two-plugin operation, and how to verify everything. Settings live in [SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md), internals in [ARCHITECTURE.md](ARCHITECTURE.md).

## What this plugin does

ctx-zipper watches every generation-loop iteration and, once the conversation fills
`triggerPercent` of the model's context window, compresses what would be sent — **in place**, so the chat
continues instead of hitting the hard wall. The UI still shows every message; only the prompt is shortened.

## Reversible compaction

One fixed order: **archive first, offload second, summarize last.** Every stage writes what the next reads.

1. **Verbatim archive** — every compacted message is appended to a JSONL log per conversation under the
   plugin data area (`.context-zipper-archive\`), deduplicated by `index`/`seq`. The log is the single
   source of truth for undo/restore: corrupt or incompatible entries are dropped, never merged into the chat.
2. **Tool offloading** — tool results above 8000 bytes leave the context *before measurement*: written to
   `<content-hash>.txt` in `.context-zipper-offload\`, replaced in-context by a pointer with preview. The
   content hash is the file name: identical content collapses to one copy; two chats reading the same bytes
   share one file. Page-in is selective, not permanent: a later user turn is BM25-scored against the indexed offload bodies — a term deep inside a file counts, not just filenames or identifiers from the preview — and a matching file's head returns to its pointer slot under an 8000-char-per-turn budget, marked `[rehydrated from offload …]`.
3. **Summarization** — only what survived archive and offload gets summarized, measured against what will
   actually be sent. Staged compaction (P3, default on) prunes empty turns and offloaded results first at
   zero model cost; if that drops under threshold, the lossy summarization round is skipped entirely.

State documents carry **decisions/state/constraints only** — no process narrative: exploratory steps, failed
attempts and dead ends are dropped unless they explain a decision or constraint that survived (v0.1.2 rule,
pinned by contract tests). Final versions win over earlier ones; exact identifiers are reproduced verbatim.

## Retention caps — pause, not delete

| Store | Cap | Over-cap behavior |
|---|---|---|
| Offload store `.context-zipper-offload\` | 50 MiB (shared) | Oldest-`mtime` file evicted first; every removal logged (`Retention:` in the server log). Pointer previews keep enough context that eviction is survivable. |
| Transcript archive `.context-zipper-archive\` | 50 MiB **per conversation** | **Never pruned.** A store at the cap pauses archiving for that chat: `{ ok: true, paused: true }`, status suffix `· archive paused at the 50-MiB cap` (takes precedence over `archive degraded`). Appending resumes automatically once under the cap. Rationale: the archive is the only verbatim copy of "what was actually said" — losing it silently would break reversibility, so the system degrades loudly instead. |

No conversation reaches 50 MiB in normal use; the pause branch is regression-tested with a faked `stat`
(no real 50-MiB writes in tests).

## Solo vs two-plugin operation

**Solo (this plugin only):** a full standalone context compressor — safe cuts never split tool
request/result, tail budgeted verbatim in tokens, noisy errors instead of silent trimming. Users without
tools get the whole feature set. With tools from any source:

1. `maxToolResultTokens` gives a rough per-result ceiling only; fine-grained shape preservation with shared
   turn budget (TIER-2 governor) comes from ai_toolbox.
2. Schema accounting is exact since part 2 (13.12): `measure()` counts the offered tool definitions through
   the SDK template surface (`applyPromptTemplate({ toolDefinitions })`), so no deterministic-projection
   constant and no `toolSchemaReserveTokens` are needed. A template that refuses definitions degrades to a
   schema-blind figure — marked loudly (warning every third consecutive refusal) — where the conservative
   reserve applies; never silently under-reported.

**Two-plugin setup:** ai_toolbox v1.9.26+ supplies tools and measures schema overhead exactly; ctx-zipper owns the loop
and compacts in place — and since 13.12 PUBLISHES its measured token figures to a stamped relay file (`src/measurementRelay.ts`, plugin data area, one figure per loop round) so ai_toolbox's guards work on MEASURED counts whenever it is installed; stale or missing relay leaves ai_toolbox on its estimation routine unchanged (exact-count bridge, owner GO 13.12). Neither plugin can do both jobs alone — LM Studio core forbids a tools-provider +
`predictionLoopHandler` pair inside one plugin (boot crash, verified 21.08.).

## In-chat reporting

- `showStatus` (default on): short before/after line per compaction — tokens in/out, plus retention suffixes
  (`archive paused at the 50-MiB cap`, `archive degraded`).
- `showStats` (default on): one footer line under every reply — context usage % + generation speed; label
  amber near 85% of the window, red past ~95%.

## Hashtag commands (local, no model call)

Type one as the first word of your most recent message:

- **`#compact`** (alias **`#compress`**) — forced compaction: the full pipeline runs even below `triggerPercent`, because your typed command is the decision. The report shows measured tokens before → after — or the honest reason nothing ran: nothing new to compress (empty delta), no safe cut point, a failed measurement, or a handle that cannot measure at all. The verbatim tail (`keepRecentTokens`) is never touched, and the empty-delta guard still holds, so a forced pass can never re-summarize nothing.
- **`#usage`** — the measured window fill for this round (used / limit, %), archive and recall availability, and compaction history from the outcome log. This command applies no compaction; a real reply compacts first when over the trigger.

Both answers arrive as one Context-labelled block that never reaches the model (`includeInContext: false`), with no prediction, no relay write and no stats footer. No new settings fields — the commands ride the existing configuration.

## Verification checklist (before "GO for two-plugin operation")

1. Server log shows `Tool use session: opened=true tools=N` with **N > 0** and N ≈ number of active
   ai_toolbox tools — proves foreign-tool pass-through works (experimental SDK API).
2. A small agentic loop survives a compaction without tool-pairing errors (`isSafeCut`).
3. SDK ^2.1.0 for this plugin; ai_toolbox pins its own SDK line (^1.5.0) — the plugins are versioned independently.
4. `[CtxZipper][diag]` lines in `%USERPROFILE%/.lmstudio/server-logs/…` confirm offload events, retention
   messages and — if a measure ever fails — the observable degradation fallback.

## Failure behavior (noisy by design)

Refused tool session → loud status line + tool-less reply, not a crash. Transport failure before visible
output → exactly one retry, then user-facing phrasing — deterministic context overflows are exempt (the
identical oversized prompt can only overflow again), and detection is case-insensitive so LM Studio's live
`"Context size has been exceeded."` string is caught too. Overflow/malformed-tool-call errors after visible
output → phrased for the user and swallowed, never surfaced as raw "Generation failed". `measure()` engine-500 → unmeasured pass with `[CtxZipper][diag] measure() failed`; compaction is disabled until measurement recovers (tool budget falls back to the unmeasured default, never to zero).

## Phase 2 (only if live verification demands it)

- `toolBudget()` reserve override fed by ai_toolbox's exact overhead measurement
  (`ai_toolbox.contextualizedTools`), replacing the 25% estimate.
- Governor semantics alignment: ai_toolbox `contextGuardToolResultCap` ↔ here `maxToolResultTokens`.

---
*Gates at last verification (27.12.2026): typecheck ✅ · lint ✅ · build ✅ · vitest 45 files / 403 tests green — incl. live-verified measurement-relay publication in LMS (relay file on disk with a schema-included exact figure).*