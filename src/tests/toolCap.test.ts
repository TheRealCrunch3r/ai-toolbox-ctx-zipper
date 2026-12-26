import { describe, expect, it } from "vitest";
import { capResult, capTools } from "../toolCap";

function serializedLength(value: unknown): number {
  // Match the SDK's function-tool result conversion, including its special case for undefined.
  if (value === undefined) return "undefined".length;
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? Number.MAX_SAFE_INTEGER : serialized.length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

describe("capResult hard budget", () => {
  it("charges many short strings and structural overhead", () => {
    const result = capResult(Array.from({ length: 1000 }, () => "short"), 20);
    expect(serializedLength(result)).toBeLessThanOrEqual(80);
  });

  it("includes truncation notices in the serialized allowance", () => {
    const result = capResult("x".repeat(1000), 100);
    expect(serializedLength(result)).toBeLessThanOrEqual(400);
    if (typeof result === "string") expect(result.length).toBeLessThanOrEqual(400);
  });

  it("uses an explicit empty-string fallback for zero, negative, and non-finite budgets", () => {
    // The SDK renders undefined as the nine-character string "undefined". There is no zero-byte
    // JSON result, so the zero/invalid contract is an explicit empty JSON string (two characters).
    for (const budget of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      const result = capResult("payload", budget);
      expect(result).toBe("");
      expect(JSON.stringify(result)).toBe('""');
    }
  });

  it("keeps tiny positive allowances bounded without returning undefined", () => {
    for (const value of ["payload", undefined, 1n]) {
      const result = capResult(value, 1);
      // This is the SDK's observable conversion, including its special case for undefined.
      const sdkResult = result === undefined ? "undefined" : JSON.stringify(result);
      expect(sdkResult).not.toBe("undefined");
      expect(sdkResult?.length ?? Number.MAX_SAFE_INTEGER).toBeLessThanOrEqual(4);
    }
  });

  it("preserves positive fractional character allowances", () => {
    for (const [budget, allowance] of [[0.5, 2], [0.25, 1]] as const) {
      const result = capResult("payload", budget);
      expect(result).not.toBeUndefined();
      expect(serializedLength(result)).toBeLessThanOrEqual(allowance);
    }
  });

  it("documents the fallback when a positive budget rounds to zero characters", () => {
    // No ordinary JSON value fits zero characters; this is the same explicit fallback as zero/invalid input.
    expect(capResult("payload", 0.1)).toBe("");
  });

  it("bounds cyclic, BigInt, and throwing values instead of throwing", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const throwing = {};
    Object.defineProperty(throwing, "bad", {
      enumerable: true,
      get: () => { throw new Error("getter failed"); },
    });
    for (const value of [cyclic, 1n, throwing, undefined]) {
      const result = capResult(value, 20);
      expect(result).not.toBeUndefined();
      expect(serializedLength(result)).toBeLessThanOrEqual(80);
    }
  });
});

describe("capTools shared budget", () => {
  it("reserves budget across concurrent calls and refunds failed invocations", async () => {
    let calls = 0;
    const tools = capTools([
      { implementation: async () => { calls += 1; return "a".repeat(1000); } },
      { implementation: async () => { calls += 1; throw new Error("failed"); } },
      { implementation: async () => { calls += 1; return "b".repeat(1000); } },
    ], { maxPerResult: 10, budget: 10 });

    const first = tools[0].implementation();
    const second = tools[1].implementation();
    const third = tools[2].implementation();
    const results = await Promise.allSettled([first, second, third]);
    expect(calls).toBe(3);
    expect(results[1].status).toBe("rejected");
    const used = results
      .filter(result => result.status === "fulfilled")
      .reduce((sum, result) => sum + Math.ceil(serializedLength(result.value) / 4), 0);
    expect(used).toBeLessThanOrEqual(10);
  });

  it("enforces the shared serialized ceiling for concurrent successful calls", async () => {
    const tools = capTools([
      { implementation: async () => "a".repeat(38) },
      { implementation: async () => "b".repeat(38) },
      { implementation: async () => "c".repeat(38) },
    ], { maxPerResult: 10, budget: 30 });
    const results = await Promise.all(tools.map(tool => tool.implementation()));
    const used = results.reduce((sum, result) => sum + Math.ceil(serializedLength(result) / 4), 0);
    expect(used).toBeLessThanOrEqual(30);
  });

  it("still executes actions when the result allowance is zero", async () => {
    let calls = 0;
    const tools = capTools([
      { implementation: async () => { calls += 1; return "payload"; } },
    ], { maxPerResult: 0, budget: 0 });
    const result = await tools[0].implementation();
    expect(result).toBe("");
    // The explicit fallback is not free: the SDK receives a two-character JSON string.
    expect(serializedLength(result)).toBe(2);
    expect(calls).toBe(1);
  });
});
