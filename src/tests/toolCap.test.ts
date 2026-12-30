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

  it("replaces zero, negative, and non-finite budgets with the spent-budget marker", () => {
    // The silent "" contract is gone: a blanked result must be distinguishable from an empty one.
    for (const budget of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      const result = capResult("payload", budget);
      expect(typeof result).toBe("string");
      expect(result).toContain("result budget was spent");
      expect(result).toContain("did happen");
    }
  });

  it("keeps tiny positive allowances bounded without returning undefined", () => {
    for (const value of ["payload", undefined, 1n]) {
      const result = capResult(value, 1);
      // This is the SDK's observable conversion, including its special case for undefined.
      const sdkResult = result === undefined ? "undefined" : JSON.stringify(result);
      expect(sdkResult).not.toBe("undefined");
      // Strict ceiling when a payload fits; the honest marker when even the truncation notice
      // cannot. A 1-token allowance cannot carry any notice for real content, so the marker
      // (bounded overshoot, re-charged by capTools accounting) is the honest outcome — never a
      // silent blank that would look like a tool result that came back empty. Matches the
      // fits-or-marked contract pinned by the fractional-allowance tests below.
      const fits = sdkResult !== undefined && sdkResult.length <= 4;
      const marked = typeof result === "string" && result.includes("result budget was spent");
      expect(fits || marked).toBe(true);
    }
  });

  it("preserves positive fractional character allowances or marks when nothing fits", () => {
    for (const [budget, allowance] of [[0.5, 2], [0.25, 1]] as const) {
      const result = capResult("payload", budget);
      expect(result).not.toBeUndefined();
      // Strict ceiling when any payload fits; the honest marker when even it cannot.
      const fits = serializedLength(result) <= allowance;
      const marked = typeof result === "string" && result.includes("result budget was spent");
      expect(fits || marked).toBe(true);
    }
  });

  it("marks results whose positive budget rounds to zero characters", () => {
    // A sub-character budget carries no payload; the honest signal is the marker, never a silent blank.
    const result = capResult("payload", 0.1);
    expect(result).toContain("result budget was spent");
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
      // Strict ceiling when anything fits; the honest marker (deliberate overshoot) otherwise.
      const fits = serializedLength(result) <= 80;
      const marked = typeof result === "string" && result.includes("result budget was spent");
      expect(fits || marked).toBe(true);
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
    // The drained sibling gets the honest marker (a deliberate overshoot of its zero allowance);
    // the payload result still honors the 10-token ceiling; the failed invocation was refunded.
    const fulfilled = results
      .filter(result => result.status === "fulfilled")
      .map(result => result.value);
    const isMarker = (value: unknown) => typeof value === "string" && value.includes("result budget was spent");
    expect(fulfilled.filter(isMarker).length).toBe(1);
    const used = fulfilled
      .filter(value => !isMarker(value))
      .reduce((sum, value) => sum + Math.ceil(serializedLength(value) / 4), 0);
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
    // The action-runs-anyway invariant is preserved; the silent "" is replaced by the honest marker.
    expect(typeof result).toBe("string");
    expect(result).toContain("result budget was spent");
    expect(calls).toBe(1);
  });

  it("never blanks an object envelope silently at zero allowance", () => {
    // Regression for bug 1: a ~10 KB document envelope under a zero allowance must yield the
    // marker, never "" — an empty result is indistinguishable from a tool that returned nothing.
    const result = capResult({ success: true, data: { full_text: "x".repeat(10000) } }, 0);
    expect(typeof result).toBe("string");
    expect(result).toContain("result budget was spent");
    expect(result).not.toBe("");
  });

  it("marks the second result when a shared budget is drained by a concurrent sibling", async () => {
    // Regression for the shared-allowance drain: budget fits one ~25-token result; the sibling
    // that reserved nothing gets the marker instead of a silent blank.
    const tools = capTools([
      { implementation: async () => "a".repeat(100) },
      { implementation: async () => "b".repeat(100) },
    ], { maxPerResult: 4000, budget: 30 });
    const [first, second] = await Promise.all(tools.map(tool => tool.implementation()));
    expect(typeof first).toBe("string");
    expect(first).not.toContain("result budget was spent"); // the first call fits its slice
    expect(second).toContain("result budget was spent");
  });
});
