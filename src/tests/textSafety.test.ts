import { describe, expect, it } from "vitest";
import { safeSlice } from "../textSafety";

/** True when ANY surrogate half in the string is unpaired — the exact shape the engine's JSON parser rejects. */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = text.charCodeAt(i - 1);
      if (!(prev >= 0xd800 && prev <= 0xdbff)) return true;
    }
  }
  return false;
}

const ROBOT = "\u{1F916}"; // 🤖 — two UTF-16 units: U+D83E U+DD16, the emoji from the live 22.12 crash

describe("safeSlice", () => {
  it("passes short text through untouched", () => {
    expect(safeSlice("abc", 10)).toBe("abc");
    expect(safeSlice("", 5)).toBe("");
    expect(safeSlice("exact", 5)).toBe("exact");
  });

  it("cuts ASCII at the exact budget", () => {
    expect(safeSlice("a".repeat(100), 50)).toBe("a".repeat(50));
  });

  it("keeps a whole emoji when the budget lands on its pair boundary", () => {
    const text = "a".repeat(49) + ROBOT + "b";
    expect(safeSlice(text, 51)).toBe("a".repeat(49) + ROBOT); // pair occupies units 49-50
  });

  it("drops the dangling half when the budget splits an emoji pair", () => {
    const text = "a".repeat(49) + ROBOT + "b";
    const cut = safeSlice(text, 50); // boundary sits between the two halves
    expect(cut).toBe("a".repeat(49));
    expect(hasLoneSurrogate(cut)).toBe(false);
  });

  it("never leaves a lone surrogate at the live crash geometry", () => {
    // 22.12 repro shape: 1999 filler chars, 🤖 straddling index 1999/2000, cut at the 2000-char transcript budget.
    const text = "e".repeat(1999) + ROBOT + "t".repeat(107); // 2108 chars total, like the real envelope
    const cut = safeSlice(text, 2000);
    expect(cut).toBe("e".repeat(1999));
    expect(hasLoneSurrogate(cut)).toBe(false);
  });

  it("handles the zero and one-char budgets", () => {
    expect(safeSlice(ROBOT, 0)).toBe("");
    expect(safeSlice(ROBOT, 1)).toBe(""); // a lone high half would be invalid — drop it
    expect(safeSlice(ROBOT, 2)).toBe(ROBOT);
  });
});