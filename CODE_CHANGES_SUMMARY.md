# ctx-zipper code-change summary

## Relay measurement scope and publication

- `src/predictionLoopHandler.ts`: Publishes the existing turn-start measurement before tool rounds. It uses the SDK processing-context identifier when available and otherwise uses the canonical raw-history fingerprint. The write is awaited so the first ai_toolbox footer read cannot race a successful initial relay write.
- `src/measurementRelay.ts`: Requires a nonempty relay scope and writes the payload under the existing file lock with an atomic replacement. The payload scope may be a processing-context identifier or a history fingerprint. Write failures are logged and remain best-effort.
- `src/tests/measurementRelay.test.ts`: Covers processing-context extraction, empty-scope rejection, payload fields, concurrent writes, and best-effort write failures.
- `src/tests/conversationIdentity.test.ts`: Pins the shared `snapshotVersion: 2` fingerprint for plain text and raw SDK text, tool, and file content.

## Consumer contract

The relay now carries a scope instead of relying on an unscoped history value. ai_toolbox must match that scope and the model window, and reject readings stamped before the current turn. If the scope cannot be proven, it uses its existing estimation path.

## Verification

- `npm run typecheck` passed.
- `npm test` passed: 49 test files, 433 tests (suite stamp re-verified 02.01.2027; original relay-work run predates the current suite size).
- No live LM Studio session was run.
