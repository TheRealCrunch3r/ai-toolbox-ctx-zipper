import { describe, expect, it } from "vitest";
import { cachedCount, resetTokenCountCache } from "../tokenAccounting";

describe("anonymous tokenizer identity", () => {
  it("does not share counts between receivers with different tokenizer state", async () => {
    resetTokenCountCache();
    const shared = async function (this: { factor: number }, text: string): Promise<number> {
      return text.length * this.factor;
    };
    const first = { factor: 2, countTokens: shared };
    const second = { factor: 3, countTokens: shared };

    expect(await cachedCount(first, "ab")).toBe(4);
    expect(await cachedCount(second, "ab")).toBe(6);
    expect(await cachedCount(first, "ab")).toBe(4);
    resetTokenCountCache();
  });
});
