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
npm test             # vitest — currently 4 files / 47 tests green (11.12.2026)
```

Gate discipline stays with this repo for ctx-zipper code; the large regression **canon lives in ai_toolbox** (v1.9.26: 93 suites / 1376 green). Changes that alter two-plugin contracts must be verified against a live ai_toolbox pairing before claiming "GO".

## Test layout (`src/tests/`)

| Suite | Pins |
|---|---|
| `compaction.test.ts` (24) | Cut-rule safety (`isSafeCut`), split selection, fingerprint/hash/folder-name contracts, prune purity, merge pass-through rules, chunk-cache prefix stability + prompt-structure contract tests through the real SDK surface |
| `archiveStore.test.ts` (4) | 50-MiB pause-not-delete branch with faked `fs/promises.stat` — byte-identical file at cap, resume under cap; no real 50-MiB writes in CI |
| `sdkPort.boundary.test.ts` (12) | Handler↔SDK port contract with plain fakes: session refusal degradation, retry-exactly-once, overflow/malformed-call swallow, measure()-500 fallback end-to-end, tool-status lifecycle, stats-footer on/off, both config getters resolving to one reader |
| `toolOffload.rehydrate.test.ts` (5) | Selective page-in with real temp-dir fixtures: match → header stripped + toolCallId intact; no-match → identity-preserving passthrough; evicted file → pointer survives; no user turn → no-op; marker contract |

When you change engine behavior, add the pin here first — boundary tests are the evidence, not nice-to-have.

## Architectural rules (do not regress)

1. **Port layer stays port-layered.** `predictionLoopHandler.ts` and `compaction.ts` do not name SDK types directly; everything flows through structural ports in `sdkPort.ts`. The two sanctioned exceptions (`ChatPort = Chat`, the audited `Tool[]` cast at both `source.act` boundaries) stay exactly as commented — no new ones without a boundary test.
2. **Config keys are a persisted contract** (`src/config.ts`): field keys, ranges and defaults never change; only labels/help texts may be reworded. Registration stays global (`withGlobalConfigSchematics`) + `getGlobalPluginConfig`.
3. **Noisy over silent.** Every degradation path (measure failure, retention eviction, archive pause, session refusal) logs or surfaces in chat — keep it that way.
4. **Reversibility order is fixed:** archive → offload → summarize. A stage never reads what a later stage hasn't written yet.

## Commit & release conventions

- Keep-a-Changelog format in [CHANGELOG.md](CHANGELOG.md) (the detailed log); [RELEASE_NOTES.md](RELEASE_NOTES.md) mirrors it as a table — update both in the same commit when shipping.
- Version bumps touch `package.json` + `manifest.json` (`version`, bump `revision` for LMS update detection).
- Push only on explicit owner GO (house rule); local commits with gate stamps in the changelog are fine.

## Documentation duties

Doc changes carry no code gates, but must pass the consistency rules: cross-links resolve, version/tool counts match current canon (ai_toolbox v1.9.26 / 117 tools; ctx-zipper v0.1.2), gate stamps updated when tests change, locale READMEs stay in sync with `README.md` scope (header family localized; other docs English-only).

Questions about the two-plugin split → [ARCHITECTURE.md](ARCHITECTURE.md#the-prediction-loop-takeover); terminology → [GLOSSARY.md](GLOSSARY.md).