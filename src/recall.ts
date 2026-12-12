/**
 * Item 4B — `zipper_recall`: the plugin's one and only provided tool.
 *
 * This module owns the single sanctioned SDK touchpoint for local tools: `rawFunctionTool` from
 * @lmstudio/sdk (experimental EXP-RAW-FUNCTION). The prediction-loop handler stays free of SDK types by
 * importing just this builder; everything below it is our own pure data path into toolOffload's BM25 core.
 *
 * Why a raw function instead of an MCP server: the handler already intercepts every tool result crossing
 * to the model (capTools) and dispatches through source.act(), whose Tool union accepts locally-defined
 * implementations natively — so recall rides the existing pipeline, budget-capped like any other tool,
 * with zero new interception logic. The design fence in docs/item4-retrieval-design.md anticipated an
 * sdkPort widening; this shape needs none: the port's structural `{ name?, implementation }` already fits,
 * and capTools' spread preserves description/schema fields on the way to act().
 */

import { rawFunctionTool } from "@lmstudio/sdk";
import { recallOffloads, REHYDRATION_BUDGET_CHARS } from "./toolOffload";

/** Tool schema: query required; topK optional 1..5 (default 3) — bounded so one call cannot flood the window. */
const PARAMETER_SCHEMA = {
  type: "object",
  properties: {
    query: { type: "string", description: "What to look for in previously offloaded tool output." },
    topK: { type: "integer", minimum: 1, maximum: 5, default: 3, description: "How many best-matching archived results to return." },
  },
  required: ["query"],
} as const;

const TOOL_DESCRIPTION =
  "Search this conversation's OFFLOADED tool output — large results that were moved out of the context window earlier " +
  "(shown as '[tool output offloaded …]' pointers) are archived verbatim and searchable by keyword here. Use it whenever " +
  "an answer depends on details from a previous large tool result you can no longer see: pass distinctive terms from what " +
  "you remember, not the whole question. Returns ranked excerpts with honest markers about how much of each archived body is shown.";

/** Builds the zipper_recall tool bound to one vault root. Callers append it to the session's offered tools. */
export function buildZipperRecallTool(vaultPath: string): ReturnType<typeof rawFunctionTool> {
  return rawFunctionTool({
    name: "zipper_recall",
    description: TOOL_DESCRIPTION,
    parametersJsonSchema: PARAMETER_SCHEMA,
    implementation: async (params: Record<string, unknown>): Promise<string> => {
      // Best-effort contract inherited from the rest of the plugin: a broken recall is an honest message,
      // never a thrown error mid-loop. Invalid/absent query degrades to a guidance string, not a crash.
      try {
        const rawQuery = typeof params.query === "string" ? params.query.trim() : "";
        if (rawQuery === "") {
          return "[zipper_recall] No query given — pass the distinctive terms you remember from the offloaded output.";
        }
        const topKParam = params.topK;
        const topK = typeof topKParam === "number" && Number.isFinite(topKParam) ? Math.trunc(topKParam) : 3;

        const { hits, bodies, scanned } = await recallOffloads(vaultPath, rawQuery, topK);
        if (hits.length === 0) {
          return `[zipper_recall] Nothing matched "${rawQuery}" among the ${scanned} archived result(s). Try different or broader terms — the archive only holds outputs that exceeded the offload threshold.`;
        }

        // Honest markers per hit (same discipline as transcripts/rehydration): state exactly how much of each
        // body is shown, so slices are never presented as whole files. Shared budget already capped inside recallOffloads.
        const blocks: string[] = [];
        hits.forEach((hit, index) => {
          const body = bodies.get(hit.hash) ?? "";
          const shownNote =
            hit.charsShown < hit.bodyChars
              ? `first ${hit.charsShown} of ${hit.bodyChars} chars`
              : `complete (${hit.bodyChars} chars)`;
          blocks.push(`[zipper_recall ${index + 1}/${hits.length} — offload ${hit.hash}, score ${hit.score.toFixed(2)}, ${shownNote}]\n${body}`);
        });
        return blocks.join("\n\n");
      } catch (error) {
        console.log("[CtxZipper][diag] zipper_recall failed:", error instanceof Error ? (error.stack || String(error)) : String(error));
        return "[zipper_recall] Retrieval failed — the archive may be unreadable; answer from visible context instead.";
      }
    },
  });
}

/** Re-exported for tests/docs: one recall call never exceeds this shared allowance. */
export { REHYDRATION_BUDGET_CHARS };