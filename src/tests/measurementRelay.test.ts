import { describe, expect, it, afterEach } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { MEASUREMENT_RELAY_FILE, measurementRelayPath, setMeasurementRelayDirForTests, writeMeasurementRelay, type MeasurementRelayPayload } from "../measurementRelay";
import type { Measurement } from "../compaction";

/** The bridge contract pinned here: what ai_toolbox reads must be exactly what the writer publishes. */
async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-relay-"));
}

function measurement(overrides: Partial<Measurement> = {}): Measurement {
  return { ...overrides, used: overrides.used ?? 12340, limit: overrides.limit ?? 32768 };
}

async function readPayload(file: string): Promise<MeasurementRelayPayload> {
  return JSON.parse(await fs.readFile(file, "utf8")) as MeasurementRelayPayload;
}

afterEach(() => setMeasurementRelayDirForTests(undefined));

describe("measurement relay bridge", () => {
  it("publishes the measured figures with schema markers and a freshness stamp", async () => {
    const dir = await makeTempDir();
    setMeasurementRelayDirForTests(dir);
    expect(measurementRelayPath()).toBe(path.join(dir, MEASUREMENT_RELAY_FILE));

    const before = Date.now();
    await writeMeasurementRelay(measurement({ schema: { toolCount: 5, included: true } }));
    const payload = await readPayload(measurementRelayPath());

    expect(payload.v).toBe(1);
    expect(payload.measuredUsed).toBe(12340);
    expect(payload.limit).toBe(32768);
    expect(payload.schemaIncluded).toBe(true);
    expect(payload.toolCount).toBe(5);
    expect(typeof payload.at).toBe("string");
    expect(payload.stampMs).toBeGreaterThanOrEqual(before - 1000);
    expect(payload.stampMs).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("carries the schema-blind flag verbatim so consumers can treat the figure as advisory", async () => {
    const dir = await makeTempDir();
    setMeasurementRelayDirForTests(dir);
    await writeMeasurementRelay(measurement({ schema: { toolCount: 3, included: false } }));
    const payload = await readPayload(measurementRelayPath());
    expect(payload.schemaIncluded).toBe(false);
    expect(payload.toolCount).toBe(3);
  });

  it("omits the schema markers entirely when no definitions were measured", async () => {
    const dir = await makeTempDir();
    setMeasurementRelayDirForTests(dir);
    await writeMeasurementRelay(measurement()); // schema undefined — bare conversation measurement
    const payload = await readPayload(measurementRelayPath());
    expect(payload.schemaIncluded).toBeUndefined();
    expect(payload.toolCount).toBeUndefined();
  });

  it("last round wins: a second write overwrites the first figure", async () => {
    const dir = await makeTempDir();
    setMeasurementRelayDirForTests(dir);
    await writeMeasurementRelay(measurement({ used: 1000 }));
    await writeMeasurementRelay(measurement({ used: 2000, limit: 65536 }));
    const payload = await readPayload(measurementRelayPath());
    expect(payload.measuredUsed).toBe(2000);
    expect(payload.limit).toBe(65536);
  });

  it("recovers on the round after a deleted relay directory — the mkdir memo never strands a write", async () => {
    const dir = await makeTempDir();
    setMeasurementRelayDirForTests(dir);
    await writeMeasurementRelay(measurement({ used: 1000 }));
    await fs.rm(dir, { recursive: true, force: true }); // the memo still lists this dir as ready
    await writeMeasurementRelay(measurement({ used: 2000 })); // dir gone: this round is lost, memo cleared
    await writeMeasurementRelay(measurement({ used: 3000 })); // mkdir runs again, the write lands
    const payload = await readPayload(measurementRelayPath());
    expect(payload.measuredUsed).toBe(3000);
  });

  it("never throws on a failing write — the bridge is best-effort by contract", async () => {
    // A file where the directory must be: mkdir fails, write fails, and the promise still resolves.
    const dir = await makeTempDir();
    const blocker = path.join(dir, "blocker");
    await fs.writeFile(blocker, "not a directory", "utf8");
    setMeasurementRelayDirForTests(path.join(blocker, "sub"));
    await expect(writeMeasurementRelay(measurement())).resolves.toBeUndefined();
  });
});