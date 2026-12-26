import { afterAll, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { archive } from "../archive";
import { hashOf } from "../compaction";
import { OFFLOAD_THRESHOLD_BYTES, offloadLargeToolResults, injectRelevantOffloads, POINTER_MARKER } from "../toolOffload";
import { buildZipperRecallTool } from "../recall";

/**
 * P1a — Seeded-fact recall benchmark (parity vs rootmonster/context-compressor's committed bench suite).
 *
 * The rival proves "compaction keeps the facts" with seeded facts in a scripted conversation, measured after
 * compaction AND after consolidation. Our stronger claim to prove here: nothing is lost at all — every seeded
 * string comes back BYTE-EXACT from the archive after it left context. This suite walks one synthetic
 * conversation through the real production path (no fs mocks): offload → compacted window + transcript
 * archive → zipper_recall → rehydration page-in, then asserts each fact's recovery at exactly the layer that
 * owns it:
 *   - the hash-addressed .txt corpus holds the FULL verbatim body (deep facts included),
 *   - zipper_recall returns byte-exact substrings within its honest display budget, and states plainly when a
 *     fact sits beyond that budget instead of pretending to show the whole file,
 *   - injectRelevantOffloads pages the matching pointer slot back with pairing intact,
 *   - the transcript records the pointer/hash chain but NEVER claims bytes it does not carry.
 *
 * Stand-in message shape mirrors toolOffload.rehydrate.test.ts — only role/result getters are read; touched
 * messages are rebuilt by production code through the real SDK ChatMessage.from, so pairing stays honest.
 */

// Seeded facts — each appears exactly once across the corpus; queries use their distinctive tokens.
const EARLY_A = "listen_port = 8231 and idle_timeout_ms = 45000";
const DEEP_A = "allocator config lives in C:\\work\\atlas\\src\\core\\allocator_v3.rs pinned to revision 9f3a7c2e1b5d0844";
const EARLY_B = "accountable owner Dr. Ilse Brandt signed the waiver on site";
const LATE_B = "revenue 4,712.55 EUR in fiscal Q3 for the atlas division";

/** Filler deliberately shares no token with any seeded fact or query — noise must not rank or match. */
function padFiller(targetChars: number): string {
  const unit = "measure twice cut once compare against the baseline nightly run output stream ";
  let out = "";
  while (out.length < targetChars) out += unit;
  return out.slice(0, targetChars);
}

const bodyA = (() => {
  const head = "build log excerpt\n" + EARLY_A + "\n";
  // DEEP_A lands well past the pointer preview AND the transcript's result cap — only BM25 over the full
  // body can find it, and still inside the recall display budget (the meaningful deep-term benchmark).
  return head + padFiller(6300 - head.length) + DEEP_A + padFiller(Math.max(0, 9400 - head.length - DEEP_A.length - 6300));
})();

const bodyB = (() => {
  const head = "meeting notes\n" + EARLY_B + "\n";
  // LATE_B lands past the REHYDRATION_BUDGET_CHARS display slice on purpose: indexed and recoverable from disk,
  // but honestly reported as truncated by zipper_recall rather than shown whole.
  return head + padFiller(8250 - head.length) + LATE_B + padFiller(9600);
})();

type Turn = { role: "user" | "assistant" | "tool"; text: string; callId?: string };

/** Same stand-in shape the other suites use — production only reads through these getters. */
function turn(role: Turn["role"], text: string, callId?: string): unknown {
  return {
    getRole: () => role,
    getText: () => text,
    getToolCallRequests: () => [], // renderTranscript reads this on every message — same as the rehydrate suite's stand-in
    getToolCallResults: () => (callId === undefined ? [] : [{ content: text, toolCallId: callId }]),
  };
}

/** Deterministic pointer body matching what offloadLargeToolResults leaves in the window. */
function pointerText(hash: string, fullText: string): string {
  const preview = fullText.slice(0, 400);
  return [
    "[tool output offloaded — " + Buffer.byteLength(fullText, "utf8") + " bytes, content-hash " + hash + "]",
    "Full text saved to: .context-zipper-offload\\" + hash + ".txt",
    "Read that file if this result is needed; do not guess its contents.",
    "--- first " + preview.length + " characters ---",
    preview,
  ].join("\n");
}

/** Same query through the real tool both times — used to prove recall does not mutate on page-in. */
function recallSnapshot(): Promise<string> {
  const impl = (buildZipperRecallTool(tmpRoot) as unknown as { implementation: (p: Record<string, unknown>) => Promise<string> })
    .implementation;
  return impl({ query: "listen_port idle_timeout_ms", topK: 1 });
}

// PID-scoped temp vault; this project's tsconfig forbids top-level await.
const tmpRoot = path.join(os.tmpdir(), "ctxzipper-bench-" + process.pid);
afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("P1a seeded-fact recall benchmark", () => {
  it("offload stage moves oversized bodies verbatim and leaves the window pointer-only", async () => {
    // Fixture sanity first — placements guard against filler drift breaking the budget math below.
    expect(Buffer.byteLength(bodyA, "utf8")).toBeGreaterThan(OFFLOAD_THRESHOLD_BYTES);
    expect(Buffer.byteLength(bodyB, "utf8")).toBeGreaterThan(OFFLOAD_THRESHOLD_BYTES);
    expect(bodyA.indexOf(DEEP_A)).toBeLessThan(8000 - DEEP_A.length); // deep but within display budget

    const history = [
      turn("user", "run the build and check the port config"),
      turn("assistant", ""),
      turn("tool", bodyA, "call-a"),
      turn("tool", bodyB, "call-b"),
      turn("tool", "small inline result: keep-me-visible marker under threshold", "call-c"), // stays inline
    ];

    const { messages, stats } = await offloadLargeToolResults(tmpRoot, history as never[], 0);
    expect(stats.degraded).toBe(false);
    expect(stats.offloaded).toBe(2);
    expect(stats.savedBytes).toBeGreaterThan(15_000);

    // Both bodies verbatim on disk under their content hash — the byte-exactness anchor of the whole bench.
    for (const body of [bodyA, bodyB]) {
      const file = path.join(tmpRoot, ".context-zipper-offload", hashOf(body) + ".txt");
      expect(await fs.readFile(file, "utf8")).toContain(body);
    }

    // Pointer-only window: no seeded fact survives in the visible tool results except via previews of 400 chars.
    const joined = messages.map((m: unknown) => {
      const t = m as { getToolCallResults?: () => Array<{ content: string }> };
      return (t.getToolCallResults?.() ?? []).map(r => r.content).join("\n");
    }).join("\n");
    expect(joined).toContain(POINTER_MARKER); // the window really holds pointers ...
    expect(joined).not.toContain(DEEP_A); // deep fact gone from the window ...
    expect(joined).not.toContain(LATE_B); // ... and late facts too; only head previews remain.

    // Untouched small result keeps object identity — KV-cache-friendly prefix reuse depends on it.
    expect(messages[4]).toBe(history[4]);
  });

  it("compacted window plus transcript archive lose no bytes: pointers carry the hashes, corpus carries the bodies", async () => {
    const summaryStub = "generic consolidated state note without any conversation specifics";
    // Post-offload messages are what leaves context at compaction time; archive() records them verbatim.
    const archived = [
      turn("user", "run the build and check the port config"),
      turn("tool", "pointer for call-a hash " + hashOf(bodyA), "call-a"),
      turn("assistant", summaryStub),
    ];
    const result = await archive(tmpRoot, "bench-seeded", summaryStub, archived as never[]);

    const transcript = await fs.readFile(result.transcriptFile, "utf8");
    expect(transcript).toContain(hashOf(bodyA)); // pointer/hash chain intact — the recovery route is recorded
    expect(transcript).not.toContain(DEEP_A); // the transcript NEVER claims bytes it does not carry (honesty rule)

    const state = await fs.readFile(result.stateFile, "utf8");
    expect(state).toContain(summaryStub);

    // The compacted window itself holds none of the seeded facts — recovery happens ONLY via archive+recall.
    const windowText = summaryStub + "\n" + result.transcriptFile;
    for (const fact of [EARLY_A, DEEP_A, EARLY_B, LATE_B]) expect(windowText).not.toContain(fact);
  });

  it("zipper_recall returns byte-exact facts by distinctive terms — including one BM25-only deep term", async () => {
    const impl = (buildZipperRecallTool(tmpRoot) as unknown as { implementation: (p: Record<string, unknown>) => Promise<string> })
      .implementation;

    // Deep-term query: "allocator_v3" appears nowhere in the pointer preview or transcript — only full-body BM25 finds it.
    const deep = await impl({ query: "allocator_v3 revision", topK: 1 });
    expect(deep).toContain(hashOf(bodyA));
    expect(deep).toContain(DEEP_A); // byte-exact, mid-body, within the display budget

    // Early-term queries surface their owning doc with the exact seeded strings.
    const early = await impl({ query: "listen_port idle_timeout_ms", topK: 1 });
    expect(early).toContain(hashOf(bodyA));
    expect(early).toContain(EARLY_A);

    const owner = await impl({ query: "ilse brandt waiver signed", topK: 1 });
    expect(owner).toContain(hashOf(bodyB));
    expect(owner).toContain(EARLY_B);

    // Beyond-budget honesty: the late fact is indexed and on disk, but recall says "first N of M" — never whole.
    const late = await impl({ query: "revenue fiscal division", topK: 1 });
    expect(late).toContain(hashOf(bodyB));
    expect(late).not.toContain(LATE_B); // not shown — it sits past the shared budget slice
    expect(late).toMatch(/first \d+ of \d+ chars/); // honest truncation marker, never "complete" for this doc
    const onDisk = await fs.readFile(path.join(tmpRoot, ".context-zipper-offload", hashOf(bodyB) + ".txt"), "utf8");
    expect(onDisk).toContain(LATE_B); // ... but recoverable verbatim from the corpus (nothing lost)
  });

  it("rehydration pages a matching pointer back byte-exact and recall stays idempotent afterwards", async () => {
    const pre = await recallSnapshot(); // capture before the round trip for the idempotency comparison
    const history = [
      turn("user", "run the build and check the port config"),
      turn("tool", pointerText(hashOf(bodyA), bodyA), "call-a"),
      turn("tool", pointerText(hashOf(bodyB), bodyB), "call-b"),
      turn("user", "page back whatever was archived about allocator_v3 from the earlier build log"),
    ];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history as never[], 0);
    expect(stats.rehydrated).toBe(1); // only doc-a matches; doc-b's pointer stays a pointer
    expect(stats.refetchedHashes).toContain(hashOf(bodyA));

    const rebuilt = messages.find((m: unknown) => {
      const t = m as { getToolCallResults?: () => Array<{ toolCallId?: string }> };
      return t.getToolCallResults?.()[0]?.toolCallId === "call-a";
    }) as unknown as { getToolCallResults: () => Array<{ content: string; toolCallId?: string }> };
    const restored = rebuilt.getToolCallResults()[0];
    expect(restored?.toolCallId).toBe("call-a"); // pairing survives the rebuild — isSafeCut invariant holds
    expect(restored?.content.startsWith("[rehydrated from offload " + hashOf(bodyA))).toBe(true);
    expect(restored?.content).toContain(DEEP_A); // byte-exact page-in of the deep fact

    // Idempotency: one more recall after the round trip returns the same slice, not a mutated corpus state.
    const post = await recallSnapshot();
    expect(post).toBe(pre);
  });
});

describe("incremental BM25 corpus maintenance (perf fix)", () => {
  // Own vault so this block never shares cached corpus state with the benchmark above.
  const incrRoot = path.join(os.tmpdir(), "ctxzipper-incr-" + process.pid);
  afterAll(async () => {
    await fs.rm(incrRoot, { recursive: true, force: true });
  });

  const bodyAlpha = "fishing log\nzebrafish chromosome markers mapped against assembly line seven\n";
  const bodyBeta = "physics memo\nquantum tunneling diode measured at cryostat temperature 4.2 kelvin\n";

  function recallFor(query: string): Promise<string> {
    const impl = (buildZipperRecallTool(incrRoot) as unknown as { implementation: (p: Record<string, unknown>) => Promise<string> })
      .implementation;
    return impl({ query, topK: 3 });
  }

  async function plant(body: string): Promise<void> {
    const root = path.join(incrRoot, ".context-zipper-offload");
    const hash = hashOf(body);
    await fs.mkdir(root, { recursive: true });
    const fileText = `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body, "utf8")} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`;
    await fs.writeFile(path.join(root, `${hash}.txt`), fileText, "utf8");
  }

  it("indexes files added after the corpus was first built and keeps existing hits intact", async () => {
    await plant(bodyAlpha);
    const first = await recallFor("zebrafish chromosome");
    expect(first).toContain(hashOf(bodyAlpha)); // corpus built here — warm from this call on

    await plant(bodyBeta); // arrives AFTER the cache exists: only this file may be read and added
    const second = await recallFor("quantum tunneling diode");
    expect(second).toContain(hashOf(bodyBeta)); // incremental add found mid-archive without a rebuild pass

    const third = await recallFor("zebrafish chromosome");
    expect(third).toBe(first); // survivors byte-identical — partial maintenance corrupts nothing
  });

  it("drops evicted files from scoring while survivors still score", async () => {
    // Retention-style eviction: the file vanishes underneath the cache; its entry must not linger.
    await fs.unlink(path.join(incrRoot, ".context-zipper-offload", hashOf(bodyAlpha) + ".txt"));
    const gone = await recallFor("zebrafish chromosome");
    expect(gone).not.toContain(hashOf(bodyAlpha)); // stale entry evicted in place — no ghost scoring
    expect(gone).toMatch(/among the \d+ archived result/);

    const stillThere = await recallFor("quantum tunneling diode");
    expect(stillThere).toContain(hashOf(bodyBeta)); // survivor untouched by the eviction pass
  });
});