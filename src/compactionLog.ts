import * as fs from "fs/promises";
import { withFileLock, writeTextAtomic } from "./fileStore";
import { stateDir } from "./archive";

/**
 * Rolling compaction-outcome log — the per-round cost accounting ctx-zipper was missing. Every time a
 * summarization actually fires, one JSON line records what it did: which conversation (fingerprint), on
 * which model handle, how full the window was before and after, how many messages/chunks the pass spent.
 * The purpose is calibration from evidence rather than feel: triggerPercent and DELTA_TOKEN_FLOOR are
 * fixed guesses today; a persisted history of real outcomes is what lets them be tuned per model later
 *
 * Scope: ONE line per compaction fire, not per post — quiet chats stay silent, like telemetry.ts. The
 * file is append-only JSONL beside the other standing stores (same stateDir rulebook), capped by size so
 * years of use cannot grow it without bound; when the cap is crossed, oldest lines are dropped first and
 * the newest outcomes always survive. Writes are best-effort: a failing disk never costs the user their
 * message (the same contract saveRecord/telemetry keep).
 */

const LOG_FILE_NAME = "ai-toolbox-ctx-zipper-compactions.jsonl";

/** Hard ceiling on the log file; crossing it trims oldest lines until the tail fits under three quarters. */
const MAX_LOG_BYTES = 512 * 1024;

export interface CompactionOutcome {
  /** ISO timestamp of the compaction fire. */
  at: string;
  /** Conversation fingerprint this pass belongs to (same key as telemetry/pins/state). */
  key: string;
  /** Best-effort model identity — "unknown" when the handle exposes no readable descriptor. */
  model: string;
  /** The model's context window in tokens, from the measurement that fired this compaction. */
  contextLimit: number;
  /** Window fill BEFORE summarization (what crossed the trigger). */
  tokensBefore: number;
  /** Window fill AFTER the compressed prompt was built. */
  tokensAfter: number;
  /** Configured trigger threshold at fire time, as a share of the window (0-1). */
  triggerPercent: number;
  /** Messages handed to summarization before staged pruning. */
  messagesToCompact: number;
  /** Messages that survived staged pruning and actually reached the summarizer. */
  keptForSummary: number;
  /** Summarization chunks computed / total available (reused cache hits are the difference). */
  chunksSummarized: number;
  chunksTotal: number;
}

/**
 * Duck-typed model identity probe — the same guard philosophy as compaction.ts's isLLM: feature-detect,
 * never assume. The SDK's descriptor surface has shifted between versions and this plugin's boundary rule
 * is that a missing or renamed member degrades quietly, so anything unreadable yields "unknown" instead of
 * throwing into the prediction loop.
 */
export function modelLabel(source: unknown): string {
  if (source === null || typeof source !== "object") return "unknown";
  const probe = source as {
    descriptor?: { modelKey?: unknown; id?: unknown };
    modelKey?: unknown;
    path?: unknown;
    identifier?: unknown;
    id?: unknown;
  };
  const candidates = [
    probe.descriptor?.modelKey,
    probe.modelKey,
    probe.path,
    probe.identifier,
    probe.descriptor?.id,
    probe.id,
  ];
  const candidate = candidates.find(value => typeof value === "string" && value !== "");
  return typeof candidate === "string" ? candidate : "unknown";
}

/** Reads the file's last byte positionally — O(1), used to honour the newline invariant without loading the log. */
async function endsWithNewline(file: string): Promise<boolean> {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    if (stat.size === 0) return true; // Empty file trivially satisfies the invariant.
    const buf = Buffer.alloc(1);
    await handle.read(buf, 0, 1, stat.size - 1);
    return buf[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

/** Appends one outcome line beside the plugin's other standing stores; never throws. */
export async function logCompactionOutcome(vaultPath: string, outcome: CompactionOutcome): Promise<void> {
  const dir = stateDir(vaultPath);
  const file = `${dir}/${LOG_FILE_NAME}`;
  // Serialized per file: two chats compacting in parallel would otherwise race between the stat/tail
  // check and the append (or between the readFile and writeFile of the trim rewrite), losing lines or
  // overwriting a foreign append. The lock spans the whole decision, not just the write.
  try {
    await withFileLock(file, async () => {
      await fs.mkdir(dir, { recursive: true });
      const line = JSON.stringify(outcome);

      // Incremental fast path — one stat plus a single positional byte read of the tail. The whole-file
      // read-modify-write this used to do on EVERY fire is gone; only crossing the size cap pays for it.
      let size = 0;
      try {
        size = (await fs.stat(file)).size;
      } catch {
        await fs.appendFile(file, `${line}\n`, "utf8"); // No log yet — first outcome simply creates it.
        return;
      }

      // Newline invariant: this module always writes lines ending in "\n", so foreign or legacy content
      // is the only way to find a tail without one; normalise with a leading break instead of gluing lines.
      const prefix = size > 0 && !(await endsWithNewline(file)) ? "\n" : "";
      if (size + Buffer.byteLength(`${prefix}${line}\n`, "utf8") <= MAX_LOG_BYTES) {
        await fs.appendFile(file, `${prefix}${line}\n`, "utf8");
        return;
      }

      // Slow path — rare (roughly once per 512 KiB of history): whole-file rewrite trimming oldest WHOLE
      // lines until the tail fits under three quarters of the cap. Same trim semantics as before, never mid-line.
      const existing = await fs.readFile(file, "utf8");
      const lines = `${existing}${prefix}`.split("\n").filter((l) => l !== "");
      lines.push(line);
      let bytes = Buffer.byteLength(lines.join("\n"), "utf8");
      while (lines.length > 1 && bytes > MAX_LOG_BYTES * 0.75) {
        bytes -= Buffer.byteLength(lines[0] ?? "", "utf8") + 1;
        lines.shift();
      }
      await writeTextAtomic(file, `${lines.join("\n")}\n`);
    });
  } catch (error) {
    console.log("[CtxZipper][diag] Compaction log write failed (best-effort, reply unaffected):", error instanceof Error ? error.message : String(error));
  }
}

/** Reads the whole rolling log back — newest last. Malformed lines are skipped, never fatal. */
export async function readCompactionLog(vaultPath: string): Promise<CompactionOutcome[]> {
  const file = `${stateDir(vaultPath)}/${LOG_FILE_NAME}`;
  try {
    const text = await fs.readFile(file, "utf8");
    return text
      .split("\n")
      .filter((l) => l !== "")
      .flatMap((line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          // Shape-guarded: valid JSON of the wrong form (null, 42, [], "x") would otherwise pass the
          // filter, and consumers like usage.ts would dereference it (latest.at) and throw — one bad
          // line must not take the whole usage output down with it.
          if (parsed === null || typeof parsed !== "object") return [];
          const outcome = parsed as CompactionOutcome;
          if (typeof outcome.at !== "string" || typeof outcome.key !== "string") return [];
          return [outcome];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}