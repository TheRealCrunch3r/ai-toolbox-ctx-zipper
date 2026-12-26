import { describe, it, expect, beforeEach, vi } from "vitest";
import { cachedCount, resetTokenCountCache, tokenCountCacheStats, COUNT_CACHE_LIMIT } from "../tokenAccounting";

/** Pins for the memoized per-message counter (accurate-count arc part 1, owner GO 13.12).
 *  Contract: unchanged text → at most ONE tokenizer call per process; failures never stick; bounded growth. */
describe("cachedCount — memoized per-message token counting", () => {
  beforeEach(() => {
    resetTokenCountCache();
  });

  it("counts identical rendered text exactly once across repeated evaluations", async () => {
    const spy = vi.fn(async () => 42);
    const source = { countTokens: spy };
    await cachedCount(source, "role: user\nstable message");
    await cachedCount(source, "role: user\nstable message");
    await cachedCount(source, "role: user\nstable message");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("concurrent duplicates of the same text collapse into one tokenizer call", async () => {
    const spy = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return 7;
    });
    const source = { countTokens: spy };
    const results = await Promise.all([
      cachedCount(source, "parallel text"),
      cachedCount(source, "parallel text"),
      cachedCount(source, "parallel text"),
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(results).toEqual([7, 7, 7]);
  });

  it("different texts are counted independently", async () => {
    const spy = vi.fn(async (text: string) => text.length);
    await cachedCount({ countTokens: spy }, "aaa");
    await cachedCount({ countTokens: spy }, "bbb");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("a failed count is never cached — it retries loudly and propagates", async () => {
    let calls = 0;
    const spy = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("engine token round-trip exploded");
      return 5;
    });
    await expect(cachedCount({ countTokens: spy }, "flaky text")).rejects.toThrow("exploded");
    await expect(cachedCount({ countTokens: spy }, "flaky text")).resolves.toBe(5);
    expect(spy).toHaveBeenCalledTimes(2); // retry happened — the failure did not stick
  });

  it("the cache is bounded: oldest entry evicted past the limit, newest kept", async () => {
    let calls = 0;
    const spy = vi.fn(async () => { calls += 1; return 1; });
    const source = { countTokens: spy };
    for (let i = 0; i <= COUNT_CACHE_LIMIT; i += 1) {
      await cachedCount(source, `t${i}`);
    }
    expect(spy).toHaveBeenCalledTimes(COUNT_CACHE_LIMIT + 1); // every distinct text counted once so far
    await cachedCount(source, "t0");                        // oldest was evicted → recount
    expect(spy).toHaveBeenCalledTimes(COUNT_CACHE_LIMIT + 2);
    const before = calls;
    await cachedCount(source, `t${COUNT_CACHE_LIMIT}`);      // newest survived eviction → still cached
    expect(calls).toBe(before);
  });
});

describe("token-count cache observability (P8)", () => {
  beforeEach(() => {
    resetTokenCountCache();
  });

  it("counts hits and misses exactly", async () => {
    const spy = vi.fn(async () => 42);
    const source = { countTokens: spy };
    await cachedCount(source, "a"); // miss
    await cachedCount(source, "a"); // hit
    await cachedCount(source, "b"); // miss
    await cachedCount(source, "b"); // hit
    await cachedCount(source, "b"); // hit
    expect(tokenCountCacheStats()).toMatchObject({ hits: 3, misses: 2, evictions: 0, failed: 0 });
  });

  it("counts FIFO evictions and reports the saturation exactly once", async () => {
    const spy = vi.fn(async () => 1);
    const source = { countTokens: spy };
    // The cache starts empty (beforeEach reset): inserting LIMIT+1 distinct texts grows to LIMIT+1,
    // the cap drops the oldest once, and the size settles back at LIMIT.
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (let i = 0; i <= COUNT_CACHE_LIMIT; i += 1) {
        await cachedCount(source, `fill${i}`);
      }
      const stats = tokenCountCacheStats();
      expect(stats.evictions).toBe(1);
      expect(stats.size).toBe(COUNT_CACHE_LIMIT);

      const lines = logSpy.mock.calls.map(call => String(call[0]));
      const saturation = lines.filter(line => line.includes("token-count cache"));
      expect(saturation).toHaveLength(1); // the transition fires once; later evictions stay silent
      expect(saturation[0]).toContain("FIFO cap");
      expect(saturation[0]).toContain("hit rate");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("counts failed counts separately from evictions", async () => {
    let calls = 0;
    const spy = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("engine token round-trip exploded");
      return 5;
    });
    await expect(cachedCount({ countTokens: spy }, "flaky text")).rejects.toThrow("exploded");
    await expect(cachedCount({ countTokens: spy }, "flaky text")).resolves.toBe(5);
    const stats = tokenCountCacheStats();
    expect(stats.failed).toBe(1);
    expect(stats.misses).toBe(2); // both attempts missed — the failure was never cached
    expect(stats.evictions).toBe(0);
  });

  it("resetTokenCountCache zeroes the counters along with the table", async () => {
    const spy = vi.fn(async () => 1);
    const source = { countTokens: spy };
    await cachedCount(source, "x");
    await cachedCount(source, "x");
    expect(tokenCountCacheStats().hits).toBe(1);
    resetTokenCountCache();
    expect(tokenCountCacheStats()).toEqual({ hits: 0, misses: 0, evictions: 0, failed: 0, size: 0 });
  });
});