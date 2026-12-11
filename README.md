# ai-toolbox-ctx-zipper

**Second plugin of a two-plugin setup:** `ai_toolbox` is the tool provider (117 tools), this plugin owns
the prediction loop and compresses the context **in place**, so a chat can keep running past the
context-limit wall. LM Studio core forbids a tools-provider + predictionLoopHandler pair inside one
plugin (boot crash, verified 21.08.) — hence two packages, coupled at runtime via `startToolUseSession`.

## Role in the setup

- `pullHistory()` delivers a **copy** of the chat history; this plugin decides what actually reaches the
  model (`source.respond` / `source.act`). The UI still shows every message — only the prompt is
  shortened. That makes "continue after the gun" possible, unlike ai_toolbox's observer mode
  (ContextGuard).
- Safe cuts never split a tool request from its result; the tail is budgeted in **tokens**, not messages;
  chunked summaries with content-hash cache + stable prefix (KV-cache friendly).

## The split concretely — why two packages

LM Studio core forbids tools-provider and `predictionLoopHandler` inside *one* plugin (boot crash,
verified 21.08.). So the work is separate:

**This plugin (Ctx-Zipper):** the SDK hook `predictionLoopHandler` fires on every iteration of the
generation loop — including the intervening model calls of a running tool round. Only there can
compression take effect *inside* a session, before the host stops hard at the window limit (evidence
LOG_1: FULL STOPs at 128,247 / 130,205 / 131,855 tokens). The plugin itself provides no tools —
`startToolUseSession` passes foreign tools through at runtime.

**ai_toolbox:** delivers the tool schemas (measured: 6 schemas = +64,725 chars ≈ 17–18k est. tokens of
pure overhead), caps individual giant tool results with a governor (shape preservation, shared turn
budget) and projects the exact overhead density into its gate threshold (90 % instead of 95 %).
TIER-2 governs the fallback paths.

## Solo operation (this plugin only)

Without ai_toolbox this is a full-fledged standalone context compressor: safe cuts never split tool
request/result, tail budgeted verbatim in tokens, noisy errors instead of silent trimming. Users who
don't need tools get the whole feature set.

With tools (from any source) two limitations remain compared to two-plugin operation:

1. **No fine-grained governor:** `maxToolResultTokens` only roughly covers individual giant results;
   shape preservation with a shared turn budget comes from ai_toolbox.
2. **Conservative threshold:** the trigger measurement does not count tool schemas; without the exact
   overhead density of ai_toolbox, the reserve stays at `max(8k, 25 %)` rather than a deterministic
   projection (phase-2 item: `toolSchemaReserveTokens`).

## Recommended settings (qwen3.8-27b@q4_k_m, 128k window)

**Scope (since 11.12):** every field is registered **app-wide** (`withGlobalConfigSchematics`, the ai_toolbox Option-A pattern) — one shared value across all chats and restarts, read through `getGlobalPluginConfig`. Values saved under the old per-chat registration do NOT migrate; fields start from the defaults below until touched again.

| Field | Default | Recommendation | Note |
|---|---|---|---|
| `triggerPercent` | 0.6 | **0.6** | Measurement does NOT count tool schemas; reserve `max(8k, 25%)=32k` covers reply+schema (~17–18k est. tokens for the 64.7k-char ai_toolbox schema) |
| `keepRecentTokens` | 6000 | **6000** | Last tool exchange verbatim; raise only if details are lost from the tail |
| `chunkTokens` | 16000 | **16000** | Reading is ~75× cheaper than writing → don't shrink without a fidelity problem |
| `maxToolResultTokens` | 4000 | **4000–8000** | Against individual files blowing the whole window on their own |
| `vaultPath` | empty | optional | Obsidian vault for transcript + state at every compaction |
| `showStatus` | true | true | Before/after line in chat |

## Development

```bat
npm install
npx lms dev            :: Dev mode / installation
npm run typecheck      :: tsc --noEmit
```

No test canon of its own: gate discipline stays with ai_toolbox.

## Verification checklist (before "GO for two-plugin operation")

1. `Tool use session: opened=true tools=N` in the server log, **N > 0** and N ≈ number of active
   ai_toolbox tools (proves `startToolUseSession` passes foreign tools through — experimental API).
2. A small agentic loop survives a compaction without tool-pairing errors (`isSafeCut`).
3. SDK ^1.5.0 (this plugin) and ai_toolbox (^1.5.0) boot side by side without conflict.

## Reversible Compaction
The compaction pipeline keeps a single order: **archive first, offload second, summarize last.** Every stage writes what the next one reads, so the chat can always be restored — even long after it has outgrown its window.
1. **Verbatim archive** (`archiveStore`): every compacted message is appended to a JSONL log under the plugin data area (`.context-zipper-archive\`) and deduplicated by `index`/`seq`. That log is the single source of truth for undo and restore; corrupt or incompatible entries are dropped, never merged into the chat.
2. **Tool offloading** (`toolOffload`): tool results above 8000 bytes leave the context before measurement — written to `<hash>.txt`, replaced by a pointer with preview. The content hash is the file name: identical content collapses to one copy, and two different chats that read the same bytes share one file instead of duplicating it.
3. **Summarization** (`compaction`): summarizes only what survives archive and offload, measuring against what will actually be sent — so "why was this still compacted?" stops being a question worth asking.

**Retention:** the offload store (.context-zipper-offload\) is capped at 50 MiB; when the next write pushes past it, the file with the oldest `mtime` leaves first, and every removal is logged (`Retention:` in the server log) instead of disappearing silently. The verbatim transcript archive (the per-conversation JSONL store behind Reversible Compaction) carries the same 50-MiB ceiling per conversation — but because its records are the only verbatim copy "what was actually said", an over-cap store is never pruned: archiving pauses for that chat, and the status line reports `archive paused at the 50-MiB cap` until it ages back under.

## Phase 2 (after live verification, only if necessary)

- Config override for the reserve in `toolBudget()` — fed by ai_toolbox's exact overhead measurement
  rather than the 25 % estimate; driven by `ai_toolbox.contextualizedTools` when available.
- Align governor semantics (ai_toolbox `contextGuardToolResultCap` ↔ here `maxToolResultTokens`).