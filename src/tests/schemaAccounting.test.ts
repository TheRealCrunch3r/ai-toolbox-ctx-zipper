import { describe, it, expect, beforeEach, vi } from "vitest";
import type { LLM } from "@lmstudio/sdk";
import { buildToolDefinitions } from "../schemaAccounting";
import {
  measure,
  getConsecutiveSchemaBlindFailures,
  shouldWarnSchemaBlind,
  getConsecutiveMeasureFailures,
  resetMeasureStreaks,
  isMeasurementAvailable,
} from "../compaction";

/** Pins for schema-aware token accounting (accurate-count arc part 2, owner GO 13.12).
 *  Contract: offered schemas are COUNTED into measure()'s figure (not estimated by a stamped
 *  constant); template refusal falls back to the bare render and says so — never silently; the
 *  schema-blind streak warns on the same every-3rd cadence doctrine as total measure failures. */

/** Minimal chat stand-in: measure() only forwards it into applyPromptTemplate, which fakes ignore. */
const chatArg = {} as Parameters<typeof measure>[1];

/** Engine whose template renders the conversation plus one marker per tool definition when offered;
 *  refuses tool definitions entirely when `refuseDefs` is set (chat templates without tool support). */
function makeEngine(opts: { refuseDefs?: boolean } = {}) {
  return {
    applyPromptTemplate: vi.fn(async (_chat: unknown, o?: { toolDefinitions?: Array<unknown> }) => {
      if (o?.toolDefinitions !== undefined) {
        if (opts.refuseDefs === true) throw new Error("template refuses tool definitions");
        const payload = JSON.stringify(o.toolDefinitions);
        return `conversation${payload}`; // schema bytes ride into the render — countTokens sees them
      }
      return "conversation";
    }),
    countTokens: vi.fn(async (text: string) => text.length),
    getContextLength: vi.fn(async () => 100_000),
  };
}

describe("buildToolDefinitions — session tools → engine function definitions", () => {
  it("maps a full remote tool byte-faithfully into the function shape", () => {
    const params = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
    const defs = buildToolDefinitions([
      { name: "search_web", description: "Searches the web", parametersJsonSchema: params, implementation: () => "x" },
    ]);
    expect(defs).toEqual([
      { type: "function", function: { name: "search_web", description: "Searches the web", parameters: params } },
    ]);
  });

  it("omits missing or empty description and non-object parameters — never fabricates keys", () => {
    const defs = buildToolDefinitions([
      { name: "noExtras", implementation: () => null },
      { name: "emptyDesc", description: "", parametersJsonSchema: [], implementation: () => null },
      { name: "nullParams", parametersJsonSchema: null, implementation: () => null },
    ]);
    expect(defs).toEqual([
      { type: "function", function: { name: "noExtras" } },
      { type: "function", function: { name: "emptyDesc" } },
      // [] is an array, not a schema object → parameters omitted, name kept.
      { type: "function", function: { name: "nullParams" } },
    ]);
  });

  it("skips tools without a usable name and non-object entries; undefined input yields []", () => {
    const defs = buildToolDefinitions([
      // name is optional on the port — a tool without one can never be templated into a request.
      { implementation: () => null },
      { name: "", description: "nameless", implementation: () => null },
      null as never,
      { name: "kept", implementation: () => null },
    ]);
    expect(defs.map((d) => d.function.name)).toEqual(["kept"]);
    expect(buildToolDefinitions(undefined)).toEqual([]);
  });
});

describe("measure — schema payload counted exactly (part 2)", () => {
  beforeEach(() => {
    resetMeasureStreaks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("with tools offered the figure includes them: measured-with-tools ≥ bare measure()", async () => {
    const engine = makeEngine();
    const defs = buildToolDefinitions([
      { name: "recall", description: "Recall archived material", implementation: () => null },
      { name: "offload", implementation: () => null },
    ]);

    const bare = await measure(engine as unknown as LLM, chatArg);
    const withTools = await measure(engine as unknown as LLM, chatArg, defs);

    expect(withTools.used).toBeGreaterThan(bare.used);
    expect(withTools.schema).toEqual({ toolCount: 2, included: true });
    // The engine saw the definitions in opts — and no bare call for that pass.
    expect(engine.applyPromptTemplate.mock.calls[1][1]).toMatchObject({ toolDefinitions: defs });
  });

  it("no definitions offered → unchanged behavior: no schema figure is claimed", async () => {
    const engine = makeEngine();
    const plain = await measure(engine as unknown as LLM, chatArg);
    expect(plain.used).toBe("conversation".length);
    expect(plain.schema).toBeUndefined();
  });

  it("template refusal degrades to the bare render and MARKS schema-blind — never silently", async () => {
    const engine = makeEngine({ refuseDefs: true });
    const defs = buildToolDefinitions([{ name: "aTool", implementation: () => null }]);

    const m = await measure(engine as unknown as LLM, chatArg, defs);

    expect(m.used).toBe("conversation".length); // bare figure kept the trigger heuristic alive
    expect(m.limit).toBe(100_000);
    expect(m.schema).toEqual({ toolCount: 1, included: false });
    expect(getConsecutiveSchemaBlindFailures(engine as unknown as LLM)).toBe(1);
    expect(shouldWarnSchemaBlind(engine as unknown as LLM)).toBe(false); // warns on every 3rd refusal, not the 1st
  });

  it("schema-blind warning fires on the 3rd consecutive refusal", async () => {
    const engine = makeEngine({ refuseDefs: true });
    const defs = buildToolDefinitions([{ name: "aTool", implementation: () => null }]);
    for (let i = 0; i < 2; i += 1) await measure(engine as unknown as LLM, chatArg, defs);
    expect(shouldWarnSchemaBlind(engine as unknown as LLM)).toBe(false);
    await measure(engine as unknown as LLM, chatArg, defs);
    expect(getConsecutiveSchemaBlindFailures(engine as unknown as LLM)).toBe(3);
    expect(shouldWarnSchemaBlind(engine as unknown as LLM)).toBe(true);
  });

  it("recovery clears the schema-blind streak on a counted render", async () => {
    const refusing = makeEngine({ refuseDefs: true });
    const defs = buildToolDefinitions([{ name: "aTool", implementation: () => null }]);
    await measure(refusing as unknown as LLM, chatArg, defs);
    expect(getConsecutiveSchemaBlindFailures(refusing as unknown as LLM)).toBe(1);

    const healed = makeEngine(); // same engine shape, template now accepts definitions
    const m = await measure(healed as unknown as LLM, chatArg, defs);
    expect(m.schema).toEqual({ toolCount: 1, included: true });
    expect(getConsecutiveSchemaBlindFailures(healed as unknown as LLM)).toBe(0);
  });

  it("total failure (bare render also throws) keeps the degraded path and does NOT bump the schema streak", async () => {
    const engine = {
      applyPromptTemplate: vi.fn(async () => { throw new Error("template down"); }),
      countTokens: vi.fn(async () => 5),
      getContextLength: vi.fn(async () => 100_000),
    };
    const defs = buildToolDefinitions([{ name: "aTool", implementation: () => null }]);

    const m = await measure(engine as unknown as LLM, chatArg, defs);

    expect(m).toMatchObject({ used: 0, limit: 0, available: false });
    expect(isMeasurementAvailable(m)).toBe(false);
    expect(getConsecutiveMeasureFailures(engine as unknown as LLM)).toBe(1);
    expect(getConsecutiveSchemaBlindFailures(engine as unknown as LLM)).toBe(0); // one loud warning channel, not two
  });

  it.each([
    ["NaN used", Number.NaN, 100],
    ["negative used", -1, 100],
    ["NaN limit", 1, Number.NaN],
    ["zero limit", 1, 0],
    ["infinite used", Number.POSITIVE_INFINITY, 100],
    ["infinite limit", 1, Number.POSITIVE_INFINITY],
  ])("marks invalid numeric measurement unavailable: %s", async (_label, used, limit) => {
    const engine = {
      applyPromptTemplate: vi.fn(async () => "conversation"),
      countTokens: vi.fn(async () => used),
      getContextLength: vi.fn(async () => limit),
    };

    const m = await measure(engine as unknown as LLM, chatArg);
    expect(m.available).toBe(false);
    expect(isMeasurementAvailable(m)).toBe(false);
  });

  it("distinguishes a real empty context from an unavailable measurement", async () => {
    const engine = {
      applyPromptTemplate: vi.fn(async () => "conversation"),
      countTokens: vi.fn(async () => 0),
      getContextLength: vi.fn(async () => 100),
    };

    const m = await measure(engine as unknown as LLM, chatArg);
    expect(isMeasurementAvailable(m)).toBe(true);
  });
});