# Quick Start — ai-toolbox-ctx-zipper

Two minutes from clone to a self-compacting chat. Full settings detail → [SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md).

## Prerequisites

- LM Studio (latest) with the Node.js plugin runtime enabled
- Node.js 20+
- *Optional:* [ai_toolbox](https://github.com/TheRealCrunch3r/ai-toolbox) installed for two-plugin operation — ctx-zipper works solo as a standalone context compressor too

## Install

**Option A — from source (dev install):**

```bash
npm install
npm run install-plugin     # = lms dev --install -y
```

**Option B — plain folder drop:** build (`npm run build`) and copy the built plugin folder into your LM Studio plugins directory, then enable it under Plugins.

## First-run settings (defaults are already the recommended preset)

| Setting | Keep at | Why |
|---|---|---|
| Context fill threshold (`triggerPercent`) | **0.6** | Measurement counts the offered tool schemas exactly (part 2); reserve `max(8k, 25%)` guards the reply only — raise it if a schema-blind warning appears |
| Tail kept verbatim (`keepRecentTokens`) | **6000** | Last tool exchange stays intact; raise only if tail details go missing |
| Chunk size (`chunkTokens`) | **16000** | Reading is ~75× cheaper than writing — don't shrink without a fidelity problem |
| Staged compaction (P3) | **on** | Free pruning may skip the lossy summarization round entirely |
| Per-tool result ceiling (`maxToolResultTokens`) | **4000–8000** | Only relevant in two-plugin operation; solo it's a rough cover |
| Archive location (`vaultPath`) | empty → optional | Set to an Obsidian vault path for on-disk transcript + state note per compaction |
| Report compaction / stats footer | **on** | Status line + usage footer keep the behavior visible |

Since 11.12 every field is **global/app-wide**: one value across all chats and restarts. Values saved under the old per-chat registration did not migrate — fields start at defaults until touched again.

## Verify it works

1. Open a chat with a large-window local model; watch the **stats footer** (context usage %, speed) under each reply — label turns amber near 85%, red past ~95% of the window.
2. Let the session approach `triggerPercent` → a compaction status line appears (tokens in/out).
3. Two-plugin check: server log shows `Tool use session: opened=true tools=N` with **N > 0** ≈ your active ai_toolbox tool count.
4. Optional disk check (`vaultPath` set): transcript + state note appear in the vault after each compaction; offload files and `Retention:` lines visible under `.context-zipper-offload\`.

Full pre-GO checklist → [DOCUMENTATION.md](DOCUMENTATION.md#verification-checklist-before-go-for-two-plugin-operation).

## Hashtag commands (local, no model call)

Type one as the first word of your most recent message:

| Command | What it does |
|---|---|
| `#compact` (alias `#compress`) | Forced compaction — the full pipeline runs even below `triggerPercent`; the report shows measured tokens before → after, or the honest reason nothing could be cut. |
| `#usage` | Reports the measured window fill (used / limit, %), archive and recall availability, and compaction history — no compaction is applied. |

Both answers are local: one Context-labelled block, no prediction, no stats footer; unmeasured figures are stated, never invented. No new settings fields.

## Develop instead of use

```bash
npm run typecheck    # tsc --noEmit
npm run lint         # eslint src
npm run build        # tsc -p tsconfig.json
npm test             # vitest — 22 files / 215 tests green (20.12.2026)
```

Dev workflow and gate discipline → [CONTRIBUTING.md](CONTRIBUTING.md).