/**
 * MEASUREMENT-RELAY BRIDGE (13.12, owner GO) — the sanctioned cross-plugin channel between this plugin
 * and its companion `ai_toolbox` under LMS 0.4.x, where no official cross-plugin API exists.
 *
 * WHY a file: ai_toolbox needs EXACT token counts whenever this plugin is installed (owner directive), but
 * the SDK exports nothing globally and dynamic import of another plugin's bundle is version-coupled. The
 * bridge is therefore a small stamped JSON figure written from this plugin's existing measure() path — no
 * new measurement is ever paid for; the number published here is the one that already shaped this round's
 * prompt (post-compaction where compaction ran, pre-compaction otherwise).
 *
 * WHERE: exactly ONE rulebook decides placement — archive.ts `stateDir("")`. Vault-independent on purpose:
 * the bridge contract must not move when the user reconfigures or clears their archive folder. Installed:
 * <home>/.lmstudio/extensions/data/<author>/<plugin>/ai-toolbox-measurement-relay.json; under `lms dev` the
 * stateDir dev-guard yields <home>/.lmstudio/, and ai_toolbox probes BOTH locations (same filename).
 *
 * HONESTY MARKERS: schema-blind figures are flagged (schemaIncluded=false) so consumers treat them as
 * advisory — same discipline as get_context_usage. stampMs drives the consumer's freshness gate; a stale or
 * missing relay makes ai_toolbox fall back to its estimation routine UNCHANGED, which is this bridge's whole
 * safety contract: it may only ever IMPROVE counts, never remove them.
 */

import * as fs from "fs/promises";
import path from "path";
import { stateDir } from "./archive";
import type { Measurement } from "./compaction";
import { writeTextAtomic } from "./fileStore";

/** The stable wire filename both sides pin — rename is a contract break for the installed pair. */
export const MEASUREMENT_RELAY_FILE = "ai-toolbox-measurement-relay.json";

/** Test seam (house convention, cf. dataDir.ts setDataDirOverride): null = derive from stateDir(""). */
let dirOverride: string | undefined;

/**
 * Relay directories confirmed created this process (perf arc 20.12, P3): the mkdir runs once per
 * directory instead of once per post. Bounded like fileStore's lock chains — one entry per relay
 * location. Entries are cleared on any failed write, so a folder deleted between rounds is recreated
 * on the next one (see writeMeasurementRelay).
 */
const relayDirsReady = new Set<string>();

/** The on-disk bridge payload. v guards format drift: an unknown version reads as absent, never as data. */
export interface MeasurementRelayPayload {
  /** Wire-format version — readers must reject anything other than 1. */
  v: 1;
  /** Measured prompt tokens in use for this round (the figure that shaped the request). */
  measuredUsed: number;
  /** Model context window limit the measurement was taken against. */
  limit: number;
  /** Epoch ms of the write — the consumer's freshness gate keys on this. */
  stampMs: number;
  /** ISO timestamp, human-readable companion to stampMs (logs only). */
  at: string;
  /** Absent when no tool definitions were offered/measured; false = schema-blind figure (advisory). */
  schemaIncluded?: boolean;
  /** How many tool definitions the measurement counted (observability alongside schemaIncluded). */
  toolCount?: number;
}

/** Absolute path of the relay file for this installation (dev-guard included via stateDir("")). */
export function measurementRelayPath(): string {
  return path.join(dirOverride ?? stateDir(""), MEASUREMENT_RELAY_FILE);
}

/** Hermetic-test seam: redirect writes to a temp dir; undefined restores the derived location. */
export function setMeasurementRelayDirForTests(dir?: string): void {
  dirOverride = dir;
}

/**
 * Publish one measurement for companion plugins. Best-effort by contract: every failure is logged and
 * swallowed — a bridge write must never cost the user their reply, and a missing file simply leaves
 * ai_toolbox on its estimation routine (its staleness gate decides what "missing" means).
 */
export async function writeMeasurementRelay(ctx: Measurement): Promise<void> {
  const file = measurementRelayPath();
  const dir = path.dirname(file);
  try {
    const payload: MeasurementRelayPayload = {
      v: 1,
      measuredUsed: ctx.used,
      limit: ctx.limit,
      stampMs: Date.now(),
      at: new Date().toISOString(),
    };
    if (ctx.schema !== undefined) {
      payload.toolCount = ctx.schema.toolCount;
      payload.schemaIncluded = ctx.schema.included;
    }
    const dirKnown = relayDirsReady.has(dir);
    if (!dirKnown) {
      await fs.mkdir(dir, { recursive: true });
    }
    await writeTextAtomic(file, JSON.stringify(payload));
    // Marked ready only after a full write landed; any failure below clears the marking, so a folder
    // deleted between rounds is recreated on the next one — the mkdir self-healing is preserved.
    if (!dirKnown) {
      relayDirsReady.add(dir);
    }
  } catch (error) {
    relayDirsReady.delete(dir);
    console.log(
      "[CtxZipper][diag] Measurement-relay write failed (ai_toolbox will stay on its estimation routine):",
      error instanceof Error ? (error.stack || String(error)) : String(error),
    );
  }
}