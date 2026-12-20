/**
 * Item P1b — `get_context_usage`: the model's own query into how full its window is right now, plus
 * the /usage slash command's human-facing report — both ride one builder, so the two can never drift.
 *
 * Parity with rootmonster/context-compressor's `/compress` + `/usage` surface, adapted to our design:
 * their README explains the ring-vs-prompt discrepancy to humans; ours answers a concrete question —
 * "how much of the window does THIS reply actually carry?" — from measurements the compactor already
 * takes. No new measurement is ever paid for here: `ctx` rides in from prepareChat's reading (the
 * figure that shaped the prompt), so the report costs one disk scan, not one engine round.
 *
 * Same discipline as recall.ts: rawFunctionTool via the sanctioned SDK touchpoint, best-effort reads
 * that degrade to honest strings instead of throwing into the prediction loop, and no number ever
 * presented that was not actually measured this round (unmeasured is said, never guessed).
 */

import { rawFunctionTool } from "@lmstudio/sdk";
import * as fs from "fs/promises";
import path from "path";
import { offloadRoot } from "./toolOffload";
import { readCompactionLog } from "./compactionLog";
import type { Measurement } from "./compaction";

const TOOL_NAME = "get_context_usage";

/** No parameters: every figure describes the round in flight, so there is nothing to parameterize. */
const PARAMETER_SCHEMA = {
  type: "object",
  properties: {},
} as const;

const TOOL_DESCRIPTION =
  "How full the model's context window is for this reply, measured by ai-toolbox-ctx-zipper after compaction — " +
  "prompt tokens in use vs. the window limit, how much verbatim material has been archived and is searchable via " +
  "zipper_recall, and when compression last fired. Call it before deciding to ask for less context or to rely on " +
  "archived detail; every figure here was measured this round, never estimated.";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `~${(bytes / 1024).toFixed(1)} KiB`;
  return `~${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Scans the offload store: how many results are archived, and their total size. Absent dir = empty archive, never an error. */
async function archiveStats(vaultPath: string): Promise<{ count: number; bytes: number }> {
  try {
    const names = (await fs.readdir(offloadRoot(vaultPath))).filter(name => name.endsWith(".txt"));
    let bytes = 0;
    for (const name of names) {
      try {
        bytes += (await fs.stat(path.join(offloadRoot(vaultPath), name))).size;
      } catch {
        // Vanished mid-scan: its absence only makes the count/size marginally stale, honest enough to report.
      }
    }
    return { count: names.length, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

/**
 * Builds the usage report shared by the get_context_usage tool and the /usage slash command.
 * `header` names the source; `fillNote` states what the prompt figure means FOR THAT CALLER — the
 * tool's figure is the post-compaction one that shaped the reply, the command's is measured now with
 * no compaction applied; `failNote` is the honest string a broken query degrades to. The archive and
 * history sections are identical for both callers, so the two reports can never drift apart.
 */
export async function buildUsageReport(
  vaultPath: string,
  ctx: Measurement | undefined,
  header: string,
  fillNote: string,
  failNote: string,
): Promise<string> {
  // Best-effort contract like the rest of the plugin: a broken usage query is an honest string, never
  // a thrown error mid-loop. The whole body sits behind one guard for the same reason recall has it.
  try {
    const lines = [header];

    // 1) Prompt fill: the figure that actually shaped this caller's window. Numbers stay plain digits
    // (model-facing text, no locale ambiguity); unmeasured is stated, never guessed.
    if (ctx !== undefined && ctx.limit > 0) {
      const pct = ((ctx.used / ctx.limit) * 100).toFixed(1);
      lines.push(`prompt: ${ctx.used} / ${ctx.limit} tokens (${pct}% of the window), ${fillNote}`);
      // Accurate-count part 2 honesty marker: say whether the schema payload rides in this figure.
      // A blind figure under-reports the real prompt; the model must not trust it as complete.
      if (ctx.schema !== undefined) {
        lines.push(ctx.schema.included
          ? `tool schemas for ${ctx.schema.toolCount} tool(s) ARE included in this figure — it matches the request that was sent.`
          : `WARNING: the chat template refused the ${ctx.schema.toolCount} offered tool definition(s), so this figure EXCLUDES their schema payload — the real prompt is larger than shown; keep extra headroom.`);
      }
    } else {
      lines.push("prompt: not measured this round (the compaction measurement failed or was skipped) — no fill figure exists, and none will be invented.");
    }

    // 2) Archive + recall availability: verbatim material that left context but stays searchable.
    const archive = await archiveStats(vaultPath);
    if (archive.count > 0) {
      lines.push(`archive: ${archive.count} offloaded result(s), ${formatBytes(archive.bytes)} on disk — zipper_recall can search them.`);
    } else {
      lines.push("archive: empty so far (nothing exceeded the offload threshold yet) — zipper_recall has nothing to search.");
    }

    // 3) Compaction history from the outcome log: when it last fired and what that pass did.
    const outcomes = await readCompactionLog(vaultPath);
    if (outcomes.length > 0) {
      const latest = outcomes[outcomes.length - 1];
      lines.push(
        `history: ${outcomes.length} compression(s) logged; latest at ${latest.at} reduced ` +
          `${latest.tokensBefore} → ${latest.tokensAfter} tokens (model: ${latest.model}).`,
      );
    } else {
      lines.push("history: no compression has fired for this vault yet.");
    }

    return lines.join("\n");
  } catch (error) {
    console.log("[CtxZipper][diag] usage query failed:", error instanceof Error ? (error.stack || String(error)) : String(error));
    return failNote;
  }
}

/** Builds the get_context_usage tool bound to one vault root and this round's measurement (undefined = unmeasured). */
export function buildContextUsageTool(vaultPath: string, ctx?: Measurement): ReturnType<typeof rawFunctionTool> {
  return rawFunctionTool({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parametersJsonSchema: PARAMETER_SCHEMA,
    implementation: async (): Promise<string> =>
      buildUsageReport(
        vaultPath,
        ctx,
        "[get_context_usage] — measured by ai-toolbox-ctx-zipper for this reply",
        "measured after compaction — this is what was sent.",
        "[get_context_usage] Usage query failed — answer without a fill figure rather than guessing one.",
      ),
  });
}

/** Re-exported for tests/docs: the tool's stable name, so contract pins never drift from the wire name. */
export { TOOL_NAME as CONTEXT_USAGE_TOOL_NAME };