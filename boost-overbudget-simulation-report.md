# Boost Over-Budget Simulation Report

**Scenario:** 128k context window, usage at ~400% of the window, Boost Mode ON, with a standing
summary from previous compactions folded in.
**Date:** 2026-12-26
**Test file:** `src/tests/boostOverbudgetSimulation.test.ts` (new, CRLF, UTF-8 no BOM)

## What the simulation covers

### 1. Measure at 400% usage — honest numbers, trigger fires
- 128 messages of ~4k tokens each against a 131,072-token window -> used measured between 3.5x
  and 4.5x the limit (actual ~3.9x).
- The engine answers (no `{used: 0, limit: 0}` degradation), so the trigger keeps its heuristic.
- The handler's gate `used <= limit * triggerPercent` (predictionLoopHandler.ts) correctly does
  NOT skip: over-budget is exactly when compaction is most needed, so it fires every turn.

### 2. Boost compaction over budget with a prior summary
- The ~400%-of-window transcript splits into 43 chunks (16k chunk budget).
- Selection engages and hits its batch cap exactly: 24 batches, all 24 kept — no unbounded
  fan-out (planSelection defaults: 12KB batches, 24 batches max).
- Some chunks ride verbatim, so fewer chunks are summarized than the total.
- EVERY generation carries `maxTokens <= 2400` with an abort signal; selection calls are capped
  at exactly 512 (`BOOST_SELECTION_MAX_TOKENS`), summarizer/merge calls at 2400
  (`BOOST_SUMMARY_MAX_TOKENS`).
- The standing summary from previous compactions is folded into the merge prompt (verified via
  marker string).

### 3. Second round over the same history — cache absorbs the summaries
- Warm chunk cache + first-pass summary as the new prior summary (how repeated compactions
  accumulate).
- Selection results are deliberately NOT cached, so selection re-runs (24 batches again);
  the chunk summaries are cache hits.
- Result: strictly fewer generations than the first pass, still fully bounded.

## Ancillary fix

- `src/compaction.ts`: corrected a stale comment that claimed selection calls are unbounded
  ("PLAIN respond (no generation bound...)"). They are bounded at 512 tokens since the
  crash-resilience hardening. Comment now states the bound is pure runaway insurance for the
  tiny JSON-array answer; a truncated reply fails strict parsing and falls back.
- File verified after edit: CRLF 1150, loneLf 0, no BOM.

## Results

| Check | Result |
| --- | --- |
| Simulation test (3 tests), first run | passed |
| 10 shuffled passes (`--sequence.shuffle`) | 3/3 tests green every pass |
| Typecheck (`tsc --noEmit`) | clean |
| Lint (eslint, changed files) | clean |
| Full suite | 29 files / 289 tests passed (was 28/286; +1 file, +3 tests) |
| Encoding of new test file | CRLF 182, loneLf 0, loneCr 0, no BOM |

## Honest scope note

This simulates plugin-side behavior under an over-budget window with boost on: trigger math,
bounded generation caps, cache absorption, and prior-summary folding all hold. The engine-side
CUDA crash (`ggml-cuda.cu:2494`, exitCode 0xC0000409, at ~43,181/128,512 tokens with boost on)
is a llama.cpp issue outside this plugin — the plugin's boost path now stays bounded and
completes cleanly in all simulated scenarios, but the simulation cannot and does not claim to
fix the engine-side crash.