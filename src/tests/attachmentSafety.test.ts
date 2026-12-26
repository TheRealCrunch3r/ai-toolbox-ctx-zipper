import { describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  MAX_ATTACHMENT_BYTES,
  buildFactSheet,
  collectAttachmentSheets,
  factSheetRoot,
  filePartsOf,
  readAttachmentBytes,
  sheetAddress,
  type AttachmentRef,
} from "../attachmentSheets";

function fileMessage(ref: AttachmentRef): unknown {
  return { data: { role: "user", content: [{ type: "file", ...ref }] } };
}

describe("attachment safety boundaries", () => {
  it("keeps the truncation notice inside the fact-sheet character cap", () => {
    const ref: AttachmentRef = {
      name: "large.txt",
      identifier: "base64:unused",
      fileType: "text/plain",
      sizeBytes: 10000,
    };
    const built = buildFactSheet(ref, { bytes: Buffer.from("1234567890".repeat(1000), "utf8") });
    expect(built.text.length).toBeLessThanOrEqual(4000);
    expect(built.text).toContain("[sheet truncated");
  });

  it("rejects an oversized declared attachment before decoding", () => {
    const ref: AttachmentRef = {
      name: "oversized.bin",
      identifier: "base64:AAAA",
      fileType: "application/octet-stream",
      sizeBytes: MAX_ATTACHMENT_BYTES + 1,
    };
    const access = readAttachmentBytes(ref);
    expect(access.bytes).toBeUndefined();
    expect(access.reason).toContain("exceeds the embedded-byte limit");
  });

  it("rejects an embedded payload whose byte count disagrees with its metadata", () => {
    const payload = Buffer.from("1234", "utf8");
    const ref: AttachmentRef = {
      name: "mismatch.txt",
      identifier: `base64:${payload.toString("base64")}`,
      fileType: "text/plain",
      sizeBytes: payload.length + 1,
    };
    const access = readAttachmentBytes(ref);
    expect(access.bytes).toBeUndefined();
    expect(access.reason).toContain("size");
  });

  it("does not reuse a durable sheet when attachment metadata changes the extraction mode", async () => {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-attachment-safety-"));
    try {
      const identifier = `base64:${Buffer.from("1234", "utf8").toString("base64")}`;
      const textRef: AttachmentRef = {
        name: "same-name.txt",
        identifier,
        fileType: "text/plain",
        sizeBytes: 4,
      };
      const first = await collectAttachmentSheets(vault, [fileMessage(textRef)], 1, "conversation-a");
      expect(first.stats.extracted).toBe(1);

      const imageRef: AttachmentRef = { ...textRef, fileType: "image" };
      const second = await collectAttachmentSheets(vault, [fileMessage(imageRef)], 1, "conversation-a");
      expect(second.entries).toHaveLength(1);
      expect(second.entries[0].unextractable).toBe(true);
      expect(second.entries[0].text).toContain("no vision path");
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });

  it("refuses local path identifiers and never returns stale facts after same-size mutation", async () => {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-attachment-local-"));
    try {
      const text = "local fact 123 with server_id=7";
      const localPath = path.join(vault, "local.txt");
      await fs.writeFile(localPath, text, "utf8");
      const ref: AttachmentRef = {
        name: "local.txt",
        identifier: localPath,
        fileType: "text/plain",
        sizeBytes: Buffer.byteLength(text, "utf8"),
      };

      const access = readAttachmentBytes(ref);
      expect(access.bytes).toBeUndefined();
      expect(access.reason).toContain("no local path was read");
      const result = await collectAttachmentSheets(vault, [fileMessage(ref)], 1, "local-path");
      expect(result.stats.unextractable).toBe(1);
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0].text).not.toContain("123");

      await fs.writeFile(localPath, "local fact 999 with server_id=7", "utf8");
      const second = await collectAttachmentSheets(vault, [fileMessage(ref)], 1, "local-path");
      expect(second.entries[0].text).not.toContain("123");
      expect(second.entries[0].text).not.toContain("999");
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });

  it("fails closed on malformed message and file shapes without decoding", () => {
    expect(filePartsOf(null)).toEqual([]);
    expect(filePartsOf({ data: null })).toEqual([]);

    const refs = filePartsOf({
      data: {
        content: [{ type: "file", name: "bad.txt", identifier: 42, fileType: "text/plain", sizeBytes: 4 }],
      },
    });
    expect(refs).toHaveLength(1);
    const access = readAttachmentBytes(refs[0]);
    expect(access.bytes).toBeUndefined();
    expect(access.reason).toContain("malformed");
  });

  it("rejects malformed base64 syntax instead of letting Node decode it leniently", () => {
    for (const payload of ["A", "AA=", "AAAA=", "AA==AA"]) {
      const ref: AttachmentRef = {
        name: "bad.bin",
        identifier: `base64:${payload}`,
        fileType: "application/octet-stream",
        sizeBytes: 4,
      };
      const access = readAttachmentBytes(ref);
      expect(access.bytes).toBeUndefined();
      expect(access.reason).toContain("could not be decoded");
    }
  });

  it("marks a degraded partial section with the omitted below-cut attachment", async () => {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-attachment-degraded-"));
    try {
      const firstText = "first 123";
      const secondText = "second 456";
      const firstRef: AttachmentRef = {
        name: "first.txt",
        identifier: `base64:${Buffer.from(firstText, "utf8").toString("base64")}`,
        fileType: "text/plain",
        sizeBytes: Buffer.byteLength(firstText, "utf8"),
      };
      const secondRef: AttachmentRef = {
        name: "second.txt",
        identifier: `base64:${Buffer.from(secondText, "utf8").toString("base64")}`,
        fileType: "text/plain",
        sizeBytes: Buffer.byteLength(secondText, "utf8"),
      };
      const secondAddress = sheetAddress(secondRef, { bytes: Buffer.from(secondText, "utf8") });
      // A directory at the second sheet's address makes its read fail after the first sheet succeeds.
      await fs.mkdir(path.join(factSheetRoot(vault), `${secondAddress}.txt`), { recursive: true });

      const result = await collectAttachmentSheets(vault, [fileMessage(firstRef), fileMessage(secondRef)], 2, "degraded-partial");
      expect(result.stats.degraded).toBe(true);
      expect(result.entries).toHaveLength(1);
      expect(result.section).toContain("extraction: degraded");
      expect(result.section).toContain("second.txt");
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });
});
