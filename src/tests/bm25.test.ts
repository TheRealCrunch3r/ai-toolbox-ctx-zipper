import { describe, expect, it } from "vitest";
import { bm25IndexDocument, bm25Score, meanDocumentLength } from "../toolOffload";

describe("BM25 retrieval core (item A)", () => {
  it("indexes lowercased tokens and counts frequencies", () => {
    const doc = bm25IndexDocument("Revenue REPORTED. revenue rose; a is skipped.");
    expect(doc.counts.get("revenue")).toBe(2); // case-folded: "Revenue" and "revenue" are one term
    expect(doc.counts.has("a")).toBe(false); // single-char noise excluded by the ≥2 floor
  });

  it("scores zero when no query term appears in the document", () => {
    const doc = bm25IndexDocument("quarterly numbers report: revenue rose 12 percent in Q3.");
    expect(bm25Score(["deploy", "pipeline"], doc, 100)).toBe(0);
  });

  it("repeated occurrences outrank a single one (tf saturation, not linearity)", () => {
    const avg = 10;
    const strong = bm25IndexDocument("revenue revenue revenue other words here ok");
    const weak = bm25IndexDocument("revenue other other words here okay yes");
    expect(bm25Score(["revenue"], strong, avg)).toBeGreaterThan(bm25Score(["revenue"], weak, avg));
  });

  it("penalizes a long document carrying the same term frequency", () => {
    const filler = "filler word ".repeat(100); // ~1200 chars of boilerplate around one hit
    const shortDoc = bm25IndexDocument(`revenue ${filler}`.slice(0, 60));
    const longDoc = bm25IndexDocument(`revenue ${filler}`);
    const avg = meanDocumentLength([shortDoc, longDoc]);
    expect(bm25Score(["revenue"], shortDoc, avg)).toBeGreaterThan(bm25Score(["revenue"], longDoc, avg));
  });

  it("finds terms buried beyond the old head-window limit (the blind spot this upgrade removes)", () => {
    // The former matcher only ever looked at the first ~4096 chars; a term that surfaces late is now found.
    const deep = `${"padding text ".repeat(700)}quarterly revenue detail`;
    const doc = bm25IndexDocument(deep);
    expect(bm25Score(["quarterly", "revenue"], doc, doc.length)).toBeGreaterThan(0);
  });

  it("mean length of an empty corpus is zero (score stays finite via the norm guard)", () => {
    expect(meanDocumentLength([])).toBe(0);
    // "xy" clears the ≥2 token floor; with avg=0 the norm guard keeps the denominator finite.
    expect(bm25Score(["xy"], bm25IndexDocument("xy appears"), 0)).toBeGreaterThan(0);
  });
});