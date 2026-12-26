# Contributing — ai-toolbox-ctx-zipper

Dev workflow for the compaction half of the two-plugin setup. Docs map: [README.md](README.md) · [SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [DOCUMENTATION.md](DOCUMENTATION.md).

## Toolchain

- TypeScript 5.x (strict), ESM-era Node ≥ 20
- ESLint 9 flat config (`eslint.config.mjs`), typescript-eslint 8
- Vitest for tests — no Jest, no canon of its own
- `@lmstudio/sdk` ^1.5.0 + zod 3.x as the only runtime dependencies

## Gates (all must be green before any commit)

```bash
npm install
npm run typecheck    # tsc --noEmit
npm run lint         # eslint src
npm run build        # tsc -p tsconfig.json
npm test             # vitest — currently 28 files / 278 tests green (26.12.2026)
```

Gate discipline stays with this repo for ctx-zipper code; the large regression **canon lives in ai_toolbox** (ai_toolbox v1.9.31: 128 suites / 1842 green). Changes that alter two-plugin contracts must be verified against a live ai_toolbox pairing before claiming "GO".

## Test layout (`src/tests/`)

| Suite | Pins |
|---|---|
| `compaction.test.ts` (24) | Cut-rule safety (`isSafeCut`), split selection, fingerprint/hash/folder-name contracts, prune purity, merge pass-through rules, chunk-cache prefix stability + prompt-structure contract tests through the real SDK surface |
| `archiveStore.test.ts` (6) | 50-MiB pause-not-delete branch with faked `fs/promises.stat` — byte-identical file at cap, resume under cap; no real 50-MiB writes in CI; watermark fast path (16.12) produces byte-identical records (seq/index continuous, tool metadata intact) and an overlapping range still converges through the full dedup path |
| `sdkPort.boundary.test.ts` (14) | Handler↔SDK port contract with plain fakes: session refusal degradation, retry-exactly-once, overflow/malformed-call swallow — incl. LM Studio's live `"Context size has been exceeded."` envelope (polite status; no blind retry on deterministic overflow), measure()-500 fallback end-to-end, tool-status lifecycle, stats-footer on/off, both config getters resolving to one reader |
| `toolOffload.rehydrate.test.ts` (5) | Selective page-in with real temp-dir fixtures: match → header stripped + toolCallId intact; no-match → identity-preserving passthrough; evicted file → pointer survives; no user turn → no-op; marker contract |
| `recallBenchmark.seeded.test.ts` (6) | Seeded facts through the REAL production path (offload → archive/compaction → zipper_recall → rehydration), zero fs mocks: BM25 deep-fact reach under budget, honest truncation beyond it, recall idempotency, object identity for untouched messages |
| `usage.test.ts` (5) | get_context_usage tool shape + figures: exact measured prompt line (no rounding away from truth), unmeasured honesty, archive/recall counts, compaction-log history, graceful degradation on missing vault |
| `slashCommands.test.ts` (16) | Hashtag-command contracts through the handler with boundary-style fakes: detection rules (first word of the most recent user message only, case-insensitive, prose never fires, older command never re-fires), `#usage` measured fill + no-compaction note, honest unmeasured degradation, forced `#compact` below the trigger + no-safe-cut honesty, alias/casing, `actCalls === 0` / `respondCalls === 0` for every command, normal replies untouched |
| `provenance.test.ts` (+15) | Authority-demotion contract from both sides — role markers and P6 imperative-override phrasings ("ignore/disregard/forget previous…", "you must/shall/will now…") quoted losslessly at every injection edge, idempotent, mid-sentence mentions untouched; legacy summaries sanitized at buildChat's edge with pins never touched |
| `consolidation.test.ts` (6) | Fold budget semantics: byte-identical pass-through below `foldSummaryTokens`, one densifying call over budget, hysteresis prevents re-fire from folded output, non-LLM sources skip silently |
| `attachmentSheets.test.ts` (9) | Fact-sheet extraction verbatim + content-hash addressing; restart survival and no re-extraction on stable hashes; unextractable markers with exact reasons (local refs / images); cut-scoped injection; name-smuggle demotion at injection with byte-faithful cache; degradation without throwing |
| `tokenAccounting.test.ts` (5) | Memoized per-message counter: unchanged text counted once per process, concurrent duplicates collapse into one tokenizer call, failed counts never stick (retry loudly), bounded FIFO eviction (oldest out / newest kept) — the accurate-count arc's perf+truth foundation |
| `compactionLog.test.ts` (10) | Rolling outcome-log contract: every field read back intact, newest-last across repeated fires, malformed lines skipped, quiet chats silent; incremental-append pins — earlier bytes untouched by a later fire (no whole-file rewrite on the fast path), foreign tail without newline normalised into two intact lines, cap trim keeps the newest outcome |

When you change engine behavior, add the pin here first — boundary tests are the evidence, not nice-to-have.

## Architectural rules (do not regress)

1. **Port layer stays port-layered.** `predictionLoopHandler.ts` and `compaction.ts` do not name SDK types directly; everything flows through structural ports in `sdkPort.ts`. The two sanctioned exceptions (`ChatPort = Chat`, the audited `Tool[]` cast at both `source.act` boundaries) stay exactly as commented — no new ones without a boundary test.
2. **Config keys are a persisted contract** (`src/config.ts`): field keys, ranges and defaults never change; only labels/help texts may be reworded. Registration stays global (`withGlobalConfigSchematics`) + `getGlobalPluginConfig`.
3. **Noisy over silent.** Every degradation path (measure failure, retention eviction, archive pause, session refusal) logs or surfaces in chat — keep it that way.
4. **Reversibility order is fixed:** archive → offload → summarize. A stage never reads what a later stage hasn't written yet.

## Commit & release conventions

- Keep-a-Changelog format in [CHANGELOG.md](CHANGELOG.md) (the detailed log); [RELEASE_NOTES.md](RELEASE_NOTES.md) mirrors it as a table — update both in the same commit when shipping.
- Version bumps touch `package.json` + `manifest.json` (`version`, bump `revision` for LMS update detection).
- Hub packaging (owner ruling 13.12): `scripts/pack_hub.js` is an **owner-local tool, deliberately NOT in version control** (gitignored; lives on the owner's disk only — do not expect it in a fresh clone). It builds the whitelist package `publish/ai-toolbox-ctx-zipper/` (also gitignored) — next step `cd publish\ai-toolbox-ctx-zipper && lms push`. The packaged README.md is the tracked `README_LM_STUDIO_SIMPLE.md` renamed (hub-facing simple readme: badge-free, absolute locale hrefs; keep it in sync with `README.md` during canon sweeps — missing file = ABORT). Excludes `src/*.test.ts`; aborts on a missing referenced doc or >128 files.
- Push only on explicit owner GO (house rule); local commits with gate stamps in the changelog are fine.

## Documentation duties

Doc changes carry no code gates, but must pass the consistency rules: cross-links resolve, version/tool counts match current canon (ai_toolbox v1.9.31 / 124 tools; ctx-zipper v0.1.7), gate stamps updated when tests change, locale READMEs stay in sync with `README.md` scope (header family localized; other docs English-only).

Questions about the two-plugin split → [ARCHITECTURE.md](ARCHITECTURE.md#the-prediction-loop-takeover); terminology → [GLOSSARY.md](GLOSSARY.md).