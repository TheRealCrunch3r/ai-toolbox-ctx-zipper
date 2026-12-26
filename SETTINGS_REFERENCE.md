# Settings Reference — ai-toolbox-ctx-zipper

Every field ctx-zipper exposes in LM Studio's settings panel, its range, default and recommendation.
(Companion doc to [README.md](README.md) — this file takes the role `TOOLS_REFERENCE.md` plays in
[ai_toolbox](https://github.com/TheRealCrunch3r/ai-toolbox). ctx-zipper's only tool surface is its two
self-provided helpers — `zipper_recall` and `get_context_usage` — offered alongside a real tool session;
everything else passes through unchanged.)

## Scope: GLOBAL, app-wide (since 11.12)

Every field is registered via `context.withGlobalConfigSchematics` — the ai_toolbox Option-A pattern:
**one shared value per field across all chats and restarts**, read through
`BaseController#getGlobalPluginConfig` (`ctl.getGlobalPluginConfig(configSchematics)`, SDK 1.5.0).

> ⚠️ **Migration note:** values saved under the old per-chat registration do NOT carry over. Fields
> start from the defaults below until touched again in the settings menu.

The field keys in `src/config.ts` are a **persisted contract** — users' saved values and every
`config.get()` call reference them by name, so keys, ranges and defaults stay frozen; only labels and
help texts may be reworded.

## The 12 fields

| Field | Type / Range | Default | Recommendation | What it does |
|---|---|---|---|---|
| `triggerPercent` | numeric, 0.05–0.95 (step 0.05) | **0.6** | **0.6** — qwen3.8-27b@q4_k_m, 128k window | Compaction starts once the conversation fills this share of the context window. Tool definitions DO count toward the measurement — schemas ride into every measured figure — so keep margin: the tool-budget reserve (`toolReservePercent`, default 25 % → `max(8000 tokens, limit × share)` ≈ 32k here) covers reply + schema (~17–18k est. tokens for ai_toolbox's 64.7k-char schema block). Lower → leaner prompts, more summarization calls; higher → rarer compaction until almost too late. |
| `toolReservePercent` | int (%), 5–50 (step 5) | **25** | **25**, raise on small windows / heavy tool schemas | Share of the context window kept free for reply + tool schemas — replaces the old hard-coded quarter (`max(8k, 25%)`). Never below `RESERVE_FLOOR_TOKENS = 8000` tokens regardless of percentage; clamped to 5–50 % whatever is stored. Calibrate from the compaction log (`ai-toolbox-ctx-zipper-compactions.jsonl`): if replies truncate mid-sentence while tools are offered, raise it. |
| `keepRecentTokens` | int, 500–32000 (step 500) | **6000** | **6000** | Tokens at the end of the conversation never summarized. Budgeted in **tokens, not messages** — one tool result can outweigh forty ordinary replies, and a message-count window could overflow by itself. Raise only if details are lost from the tail. |
| `chunkTokens` | int, 2000–32000 (step 1000) | **16000** | **16000** | Tokens of older history each summary chunk covers; every chunk costs exactly one model call. Reading is ~75× cheaper than writing → don't shrink without a fidelity problem. Lower only if summaries lose detail. |
| `foldSummaryTokens` | int, 4000–32000 (step 1000) | **12000** | **12000** | Consolidation budget: once the standing state document passes this many tokens, ONE extra model call folds its oldest sections into a denser summary so long conversations keep their prompt shape. Below the budget nothing happens — the check costs a token count, never a generation, and a folded state can never re-fire from its own output (hysteresis). Lower only if summaries drift too dense; raise for more verbatim detail retained across folds. |
| `stagedCompaction` | boolean | **true** | **true** (P3) | Removes empty turns and offloaded tool results *before* LLM summarization — zero cost, may save a full round of lossy compression when under threshold after pruning. |
| `maxToolResultTokens` | int, 500–32000 (step 500) | **4000** | **4000–8000** with tools active | Per-tool reply ceiling, applied before the model sees it. Servers ship no limit of their own — one large file can exceed the whole window and kill the turn on the spot; compaction runs ahead of the reply, not inside it. In solo operation this is a rough cover only: shape preservation with shared turn budget comes from ai_toolbox (TIER-2 governor). |
| `vaultPath` | string | **empty** | optional — Obsidian vault path | Where each compaction writes its two artifacts: the verbatim transcript and the consolidated state note. Leave empty to keep everything in memory and touch no disk. See [SECURITY.md](SECURITY.md). |
| `showStatus` | boolean | **true** | **true** | Posts a short before/after line into the chat whenever compaction runs (tokens in / tokens out, archive-retention suffixes such as `archive paused at the 50-MiB cap`). |
| `showStats` | boolean | **true** | **true** | One small footer line under every model reply: context usage (used/window, percent) + generation speed; reply length in tokens and time-to-first-token ride along. Label turns amber near 85% of the window, red past ~95%. |
| `maxPinChars` | int (chars) | **4000** (~1000 tokens) | optional | Budget for the verbatim pin channel: any line starting with `📌 PIN:` is harvested into a per-conversation store and injected between the memory note and the compressed state, byte-exact — no summary call ever touches it. Oldest pins evict first when the budget is exceeded (with a diag line). Raise for more standing rules; lower to keep compaction output leaner. |
| `boostMode` | boolean | **false** | opt-in — enable on large windows for speed | Faster compaction (~2–5× on large windows) with an honest fidelity trade-off on old history: old sealed chunks are kept as verbatim excerpt IDs (≤8 per batch, 15 s timeout, designed fallback to summarization) instead of summaries; the recent tail is still summarized. Also enables a bounded summary (2400 tokens, one doubled-bound (4800-token) retry) and a futility guard that skips only futile pressure passes (never `#compact`/`#compress`, overflow recovery, or a breached window — at breach the pass runs as recovery). Not part of the summary cache key. |

## Hashtag commands (no new config fields)

`#compact` `#compress` `#usage` ride entirely on the fields above — the forced pass uses `keepRecentTokens` and keeps the empty-delta guard, the usage report reuses this round's measurement — and they add **no settings surface**: config keys are a persisted contract (ARCH rule 2). Behavior detail → [QUICK_START.md](QUICK_START.md) and [DOCUMENTATION.md](DOCUMENTATION.md).

## Recommended preset (verified reference setup)

**qwen3.8-27b @ q4_k_m · 128k context window:** all defaults above are the recommended values —
they were chosen and live-measured for this setup. Two fields you may actually touch: `vaultPath` (opt-in
disk persistence) and `maxToolResultTokens` (raise to 8000 if tool results routinely get truncated too
aggressively).

## Low-headroom setups — safe band (dual-plugin / small VRAM)

Derived from the 13.12 overflow incident (35B-A3B on an RTX 4090 24 GB, ~80–85 % window fill): the
measured fill **excludes tool schemas**, and with a companion plugin installed both plugins can hold
predictions against the same engine KV cache at once — "Context size has been exceeded" can fire even
below your configured `triggerPercent` when the unmeasured margin is spent. Guidance for such setups:

- Keep `triggerPercent` in **0.5–0.7** (never above 0.7) whenever a companion plugin also issues predictions.
- Raise `toolReservePercent` to **30–40 %** when the tool-schema block is heavy (the reserve is what covers
  reply + schema beyond the measured fill).
- The companion plugin side now defers its own mid-loop checkpoint prediction while a prediction loop is in
  flight and backs off after an engine overflow error (ai_toolbox FIX-A-RACE, 13.12) — the remaining exposure
  is config-side, which this band closes. Calibrate from the compaction log as described above.

## Phase-2 items (not yet shipped)

- ~~Config override for the reserve (`toolSchemaReserveTokens`)~~ — **resolved without a new setting**:
  schema-aware measurement (accurate-count part 2, 13.12) counts the offered tool definitions exactly via the
  SDK template surface; the conservative estimate remains only as the fallback while figures are schema-blind.
  Config surface untouched (ARCH rule 2).
- Align governor semantics: ai_toolbox `contextGuardToolResultCap` ↔ here `maxToolResultTokens`.

---
*Gates at last verification (23.12.2026): typecheck ✅ · lint ✅ · build ✅ · vitest 24 files / 239 tests green.*