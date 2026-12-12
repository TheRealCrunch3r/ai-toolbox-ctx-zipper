# Item 4 — Retrieval-based rehydration (A+B decision record)

_Owner decision 12.12: **A+B** — implement A now, design B but implement it as a separate later spike._
_Supersedes proposal #2 in ctx-zipper-improvements.md (that doc is deleted at plan closeout)._

## Part A — BM25 page-in (IMPLEMENTED 12.12)

Replaces head-overlap counting in `injectRelevantOffloads` with BM25 scoring over full offload bodies:

- **Scoring core** (`src/toolOffload.ts`, exported, unit-tested): `bm25IndexDocument` (term frequencies,
  case-folded, tokens ≥2 chars), `bm25Score` (k1=1.5, b=0.75; corpus idf floor ln(2) so any real match
  scores positive), `meanDocumentLength`. Non-terms score zero — the old overlap≥1 gate becomes a strict
  `score > 0` gate that additionally RANKS candidates.
- **Lazy per-root corpus index**: `loadCorpus(root)` builds hash→document maps from the offload dir,
  cached module-level; rebuilt only when the file set changes (size + membership check). Steady-state
  posts pay one readdir.
- **Blind spots removed**: a query term buried past the old ~4096-char head window now counts
  (covered by test); boilerplate commonality no longer qualifies on its own (length normalization + tf
  saturation).
- **Invariants kept**: best-effort try/catch (degrades to verbatim pointers), tool pairing intact,
  window-copy only, hard `REHYDRATION_BUDGET_CHARS` cap unchanged. Injection still takes the body head
  slice — anchored injection around the matched region is a deliberate later refinement, not needed for
  the scoring upgrade to pay off.
- **Tests**: 6 pure-unit cases (`src/tests/bm25.test.ts`) + existing rehydrate integration suite passes
  unchanged (marker prefix, pairing, header-strip, no-match untouched, evicted-file survival).

Expected production effect: fewer "never re-fetched" facts in the Item-3 telemetry line — that count is
the measurable success signal for this change at the next real compaction cycle.

## Part B — `zipper_recall(query)` tool (IMPLEMENTED 12.12)

_Original deferral superseded same day by Owner directive ("do both?"). The feared sdkPort widening turned out unnecessary: SDK v1.5 exports `rawFunctionTool({name, description, parametersJsonSchema, implementation})` (experimental EXP-RAW-FUNCTION), and `act()`'s Tool union accepts RawFunctionTools natively — so the tool rides the existing capTools→act pipeline with zero new interception logic and no port change (`{ name?, implementation }` already satisfies ToolPort; capTools' spread preserves description/schema)._

Implemented shape (verified by gates + unit tests):
- **Core** (`src/toolOffload.ts`, exported `recallOffloads(vaultPath, query, topK)`): ranks the per-root BM25 corpus against the query with the same `score > 0` gate and lazy cache as automatic page-in; shared `REHYDRATION_BUDGET_CHARS` allowance across all hits; never throws — missing root/evicted files/blank query yield honest zero hits.
- **Tool** (`src/recall.ts`, sole sanctioned SDK touchpoint): builds the raw function with a bounded schema (`query` required, `topK` 1..5 default 3); implementation degrades to guidance strings instead of crashing; per-hit markers state hash, score and exactly how much of each body is shown (`first N of M chars` vs `complete`) — slices never presented as whole files.
- **Wiring** (`src/predictionLoopHandler.ts`): appended to session tools only when archiving is on (`vaultPath !== ""`) so empty vaults aren't invited; passes through capTools like every other tool, obeying maxToolResultTokens + shared budget automatically. index.ts's "we do not provide tools" stance updated: the plugin now provides exactly one, its own retrieval tool.
- **Tests**: 5 new cases (`src/tests/recall.test.ts`) — ranking/topK, budget honesty markers, empty/missing-root degradation, evicted-file skip, tool shape + end-to-end implementation path. Suite grew to **76 tests / 8 files**.

Still out of scope for v1: cross-conversation recall (corpus is per-vault root, same blast radius as automatic page-in). Live production verification completed 12.12 post-reload: the diag reports the true offer count as `tools=<host-session> offered=<N>` (so the expected line is `tools=105 offered=106 (+zipper_recall)`, not a bare `tools=106`), and the model invoked `zipper_recall` on an offloaded-content question (`act.onMessage fired role=assistant … names=[zipper_recall]`, twice at 17:54, returning archive hits scored 7.18 / 8.11).

Goal: let the model explicitly query its archive mid-turn instead of betting on lexical luck per post.

Proposed shape when picked up later:
- **Plugin-provided tool** registered through the session surface (`index.ts` + `sdkPort` widening):
  `zipper_recall({ query, topK? })` → returns top-k offload bodies (or head slices) for the CURRENT
  conversation key, scored by the same BM25 core from Part A. No new index code — the corpus loader and
  scorer are already exported/pure; B is wiring + tool schema only.
- **Budget discipline**: reuse `REHYDRATION_BUDGET_CHARS` semantics per recall call; results truncated
  with honest markers, never presented as whole files (same honesty rule as transcripts).
- **Cross-conversation recall** explicitly OUT of scope for v1: fingerprint keying keeps retrieval inside
  one conversation's vault; cross-chat memory stays the state.md/folder mechanism.
- **Risks to resolve in that spike**: sdkPort surface widening is exactly what Phase 4 fenced — B needs a
  port extension reviewed on its own merits; tool-call result size must respect `maxToolResultTokens`.

## Verification status at decision time
typecheck / lint / build-clean pattern per edit round; suite **71/71 across 7 files** after A. Live
production signal (telemetry line, v3 cache refill) observable only after Owner-driven reload + next
threshold crossing — folded into plan closeout expectations.