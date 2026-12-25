// Boost Mode futility guard unit tests. The guard helpers in compaction.ts are pure
// functions over Measurement snapshots, so these tests need no engine fakes - only the
// boundary conditions the handler relies on when boostMode is on.
import { beforeEach, describe, expect, it } from "vitest";
import {
  isBoostFutilityMemoized,
  isFutileUnderBoost,
  markBoostFutility,
  MIN_SUMMARY_RESERVE,
  resetBoostFutilityMemo,
} from "../compaction";

describe("boost futility guard", () => {
  beforeEach(() => {
    resetBoostFutilityMemo();
  });

  it("reserve is 512 tokens", () => {
    expect(MIN_SUMMARY_RESERVE).toBe(512);
  });

  it("futile when the fixed portion leaves less than the reserve", () => {
    expect(isFutileUnderBoost({ used: 12288, limit: 12800 })).toBe(true);
    expect(isFutileUnderBoost({ used: 12287, limit: 12800 })).toBe(false);
  });

  it("boundary: used exactly at limit minus the reserve is futile", () => {
    expect(isFutileUnderBoost({ used: 12800 - MIN_SUMMARY_RESERVE, limit: 12800 })).toBe(true);
  });

  it("a custom reserve overrides the default", () => {
    expect(isFutileUnderBoost({ used: 10000, limit: 12800 }, 2800)).toBe(true);
    expect(isFutileUnderBoost({ used: 9999, limit: 12800 }, 2800)).toBe(false);
  });

  it("memo hits only for the exact measurement it was marked with", () => {
    const engine = {};
    expect(isBoostFutilityMemoized(engine, { used: 12288, limit: 12800 })).toBe(false);
    markBoostFutility(engine, { used: 12288, limit: 12800 });
    expect(isBoostFutilityMemoized(engine, { used: 12288, limit: 12800 })).toBe(true);
    expect(isBoostFutilityMemoized(engine, { used: 12287, limit: 12800 })).toBe(false);
    expect(isBoostFutilityMemoized(engine, { used: 12288, limit: 16000 })).toBe(false);
  });

  it("memo is per engine handle and reset clears it", () => {
    const a = {};
    const b = {};
    markBoostFutility(a, { used: 12288, limit: 12800 });
    expect(isBoostFutilityMemoized(b, { used: 12288, limit: 12800 })).toBe(false);
    resetBoostFutilityMemo();
    expect(isBoostFutilityMemoized(a, { used: 12288, limit: 12800 })).toBe(false);
  });
});