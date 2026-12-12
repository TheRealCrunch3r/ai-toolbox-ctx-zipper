import * as fs from "fs/promises";
import { stateDir } from "./archive";

/**
 * Rolling compaction-outcome log — the per-round cost accounting ctx-zipper was missing. Every time a
 * summarization actually fires, one JSON line records what it did: which conversation (fingerprint), on
 * which model handle, how full the window was before and after, how many messages/chunks the pass spent.
 * The purpose is calibration from evidence rather than feel: triggerPercent and DELTA_TOKEN_FLOOR are
 * fixed guesses today; a persisted history of real outcomes is what lets them be tuned per model later
 * (the COMPILOT study's per-round cost tables are exactly this discipline — arXiv 2511.00592v1).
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
  const probe = source as { descriptor?: { modelKey?: unknown; id?: unknown }; id?: unknown };
  const candidate =
    typeof probe.descriptor?.modelKey === "string" && probe.descriptor.modelKey !== ""
      ? probe.descriptor.modelKey
      : typeof probe.id === "string" && probe.id !== ""
        ? probe.id
        : "";
  return candidate || "unknown";
}

/** Appends one outcome line beside the plugin's other standing stores; never throws. */
export async function logCompactionOutcome(vaultPath: string, outcome: CompactionOutcome): Promise<void> {
  const dir = stateDir(vaultPath);
  const file = `${dir}/${LOG_FILE_NAME}`;
  try {
    await fs.mkdir(dir, { recursive: true });
    let existing = "";
    try {
      existing = await fs.readFile(file, "utf8");
    } catch {
      // No log yet — the first outcome simply creates it.
    }
    const line = JSON.stringify(outcome);
    let next = (existing === "" ? "" : existing.endsWith("\n") ? existing : `${existing}\n`) + line + "\n";
    if (Buffer.byteLength(next, "utf8") > MAX_LOG_BYTES) {
      // Trim oldest WHOLE lines until the tail fits under three quarters of the cap — never mid-line.
      const lines = next.split("\n").filter((l) => l !== "");
      let bytes = Buffer.byteLength(lines.join("\n"), "utf8");
      while (lines.length > 1 && bytes > MAX_LOG_BYTES * 0.75) {
        bytes -= Buffer.byteLength(lines[0] ?? "", "utf8") + 1;
        lines.shift();
      }
      next = `${lines.join("\n")}\n`;
    }
    await fs.writeFile(file, next, "utf8");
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
          return [JSON.parse(line) as CompactionOutcome];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}