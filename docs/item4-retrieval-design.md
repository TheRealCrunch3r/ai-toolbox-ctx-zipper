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

## Part B — `zipper_recall(query)` tool (DESIGNED, implementation DEFERRED by Owner choice)

_Status re-confirmed 12.12 post-closeout: deferral stands. `src/index.ts` declares "We do not provide tools" and registers only config schematics + the prediction-loop handler — a plugin-provided tool would widen the Phase-4 sdkPort fence, which needs its own review before pickup. Nothing blocks it technically (corpus loader + scorer are exported/pure); only the registration surface does._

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