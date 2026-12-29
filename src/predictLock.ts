/**
 * Serialization + failure classification for engine predict calls.
 *
 * One engine handle must never see two concurrent `respond`/`act` calls: the
 * host opens a channel per call, and overlapping calls (e.g. a timed-out
 * selection batch still generating while the next batch starts) leave the
 * server sending on channels the client has already discarded — observed as
 * `channelUnknown` warnings and, under load, `fetch failed` / `terminated`
 * transport teardown. A WeakMap keyed by the handle object serializes calls
 * per handle without leaking entries when a handle is dropped.
 */

const chains = new WeakMap<object, Promise<void>>();

/** Acquire the per-handle predict mutex. Returns the release function. The
 *  stored tail only ever resolves (never rejects), so a failed call can never
 *  poison the queue for later calls. */
function acquirePredict(source: object): Promise<() => void> {
  let release!: () => void;
  const slot = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = chains.get(source) ?? Promise.resolve();
  chains.set(source, previous.then(() => slot));
  return previous.then(() => release);
}

export async function runPredictExclusive<T>(source: object, fn: () => Promise<T>): Promise<T> {
  const release = await acquirePredict(source);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Streaming variant: the lock is held for the whole iteration, not just the
 *  call that opens the channel. `respond()` returns an async iterable (a
 *  Prediction) in the handler's streaming path, so wrapping only the call
 *  would release the lock before a single fragment is consumed — exactly
 *  when the channel is live. Acquisition happens on first `next()`, so a
 *  created-but-unconsumed stream takes no lock and starts no channel. */
export async function* runPredictExclusiveStream<T>(
  source: object,
  fn: () => AsyncIterable<T>,
): AsyncIterable<T> {
  const release = await acquirePredict(source);
  try {
    yield* fn();
  } finally {
    release();
  }
}

/** Per-pass transport-failure state. A fresh guard per compaction pass: once
 *  any predict call in the pass fails at the transport level, later calls in
 *  the SAME pass must not open new channels on a dead transport — the pass
 *  aborts instead. A new pass gets a fresh guard, so one blip never poisons
 *  future compactions. */
export interface PredictPassGuard {
  transportFailed: boolean;
  transportError?: unknown;
}

export function createPredictPassGuard(): PredictPassGuard {
  return { transportFailed: false };
}

/** Latch a transport failure into the guard (first failure wins, so the
 *  original error — the one worth surfacing — is preserved). */
export function noteTransportFailure(guard: PredictPassGuard, error: unknown): void {
  if (!guard.transportFailed) {
    guard.transportFailed = true;
    guard.transportError = error;
  }
}

/**
 * True for predict failures where the host has torn down the predict
 * channel (connection died, or an engine-protocol stream error), as opposed
 * to aborts, overflows, or plain model-content errors. Retrying or issuing
 * further engine calls immediately after one of these only hammers a dead
 * channel; callers should stop the pass and degrade instead.
 *
 * `EngineProtocolStreamError` (including a peg-native parse failure of the
 * model's output, live 28.12 12:38) counts even though its origin is a
 * malformed model tool call: the host cancels predicting on that channel,
 * so the channel-level consequence — not the origin — is what matters here.
 */
export function isTransportError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  if ((error as { name?: unknown }).name === "EngineProtocolStreamError") return true;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") return false;
  return /fetch failed|terminated|channelSend|socket hang up|ECONNRESET|ECONNREFUSED|network.*(error|unreachable)|transport.*(error|closed)|Engine protocol predict stream|peg-native/i.test(message);
}
