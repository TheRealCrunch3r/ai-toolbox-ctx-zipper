// src/schemaAccounting.ts — tool-schema reconstruction for schema-aware token accounting
// (accurate-count arc part 2, owner GO 13.12). WHY THIS EXISTS: measure() used to count only the
// conversation through the chat template, while the engine injects the offered tools' schemas into
// every real request further downstream — with a full toolbelt that gap was tens of thousands of
// tokens (the corrected 13.12 diagnosis). The installed SDK 2.1.0 surface settles the strategy
// (LLMApplyPromptTemplateOpts.toolDefinitions, re-verified 27.12.2026):
// applyPromptTemplate accepts `{ toolDefinitions }` in its options, so the schema payload can be
// COUNTED EXACTLY instead of estimated by a stamped constant. No calibration constant ships here —
// probe-based measurement replaced it; the honest degraded marker lives in compaction.ts's measure().
import type { ToolPort } from "./sdkPort";

/**
 * Structural mirror of SDK LLMToolParameters, typed to its exact declared shape so measure()'s call
 * site needs NO cast. The typing describes what a JSON Schema for tools looks like; it does not
 * reshape anything at runtime — whatever schema the session served is forwarded byte-for-byte below.
 */
export interface ToolParametersPort {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

/** Structural mirror of SDK LLMTool (OpenAI function shape). Pure data — nothing here talks to the engine. */
export interface FunctionSchemaPort {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: ToolParametersPort;
  };
}

/**
 * Reconstructs the tool-definition payload the engine will render into a prompt, in OpenAI function
 * shape. Mapping rules are deliberately minimal — this document must be byte-compatible with what
 * the session advertises, not richer than it:
 *   - tools without a non-empty string name cannot appear in any request → skipped;
 *   - description rides only when it is a non-empty string (never fabricated);
 *   - parameters ride exactly as served whenever they are an object (null/array rejected — the engine
 *     would not template those as schemas either). The single type assertion here is contained at the
 *     boundary where session data enters the port layer; nothing downstream re-trusts the shape.
 * Pure function: same tools in, byte-identical definitions out; no I/O, no tokenizer.
 */
export function buildToolDefinitions(tools: ReadonlyArray<ToolPort> | undefined): FunctionSchemaPort[] {
  if (tools === undefined) return [];
  const defs: FunctionSchemaPort[] = [];
  for (const tool of tools) {
    if (tool === null || typeof tool !== "object") continue;
    const name = tool.name;
    if (typeof name !== "string" || name === "") continue;

    const fn: FunctionSchemaPort["function"] = { name };
    const description = tool.description;
    if (typeof description === "string" && description !== "") {
      fn.description = description;
    }
    const parameters = tool.parametersJsonSchema;
    if (isPlainObject(parameters)) {
      // Contained double assertion at the boundary: the runtime value is forwarded untouched; the
      // type mirrors what every real session schema already carries (JSON Schema object shape
      // generated from zod sources). Record<string, unknown> cannot name that narrower shape
      // structurally, so the hop through unknown lives here — nowhere else re-trusts it.
      fn.parameters = parameters as unknown as ToolParametersPort;
    }
    defs.push({ type: "function", function: fn });
  }
  return defs;
}

/** True for a non-null, non-array object — the only shape a JSON Schema for tools can take here. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}