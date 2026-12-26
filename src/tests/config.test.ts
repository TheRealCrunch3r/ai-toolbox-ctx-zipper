import { describe, expect, it } from "vitest";
import { configBoolean, configNumber, configString } from "../config";

describe("persisted config validation", () => {
  it("clamps finite values to every configured range", () => {
    expect(configNumber(-1, 0.6, 0.05, 0.95)).toBe(0.05);
    expect(configNumber(2, 0.6, 0.05, 0.95)).toBe(0.95);
    expect(configNumber(499.9, 6000, 500, 32000, true)).toBe(500);
    expect(configNumber(32000.9, 6000, 500, 32000, true)).toBe(32000);
    expect(configNumber(500.9, 6000, 500, 32000, true)).toBe(500);
    expect(configNumber(-1, 6000, 500, 32000, true)).toBe(500);
  });

  it("uses the safe fallback for malformed and non-finite numbers", () => {
    for (const value of [undefined, null, "6000", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(configNumber(value, 6000, 500, 32000, true)).toBe(6000);
    }
  });

  it("keeps string and boolean boundaries type-safe", () => {
    expect(configString(42, "fallback")).toBe("fallback");
    expect(configString("vault", "fallback")).toBe("vault");
    expect(configBoolean("true", false)).toBe(false);
    expect(configBoolean(true, false)).toBe(true);
  });
});
