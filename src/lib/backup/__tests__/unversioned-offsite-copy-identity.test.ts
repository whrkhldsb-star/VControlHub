// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { isUploadedObject, readUploadedObject } from "@/lib/storage/offsite/destination";
import { matchesUnversionedReceipt } from "../vps-offsite-receipt";

/**
 * An unversioned bucket keeps one object per key, so a receipt must tell the uploaded object from a later
 * one written to the same key. Comparing the store's modification time with this host's upload time does
 * that only while the two clocks agree.
 */
describe("the object an unversioned offsite receipt names", () => {
  const uploadedAt = new Date("2026-01-01T00:00:00.000Z");
  const reported = { etag: "upload", modifiedAt: new Date("2026-01-01T00:00:05.000Z") };

  it("is the uploaded one although the store dates it after this host's upload time", () => {
    const receipt = { uploadedAt, ...reported };
    expect(isUploadedObject(receipt, { etag: "upload", lastModified: "Thu, 01 Jan 2026 00:00:05 GMT" })).toBe(true);
    // A listing carries milliseconds where the read-back answered whole seconds.
    expect(isUploadedObject(receipt, { etag: "upload", lastModified: "2026-01-01T00:00:05.640Z" })).toBe(true);
  });

  it("is not a replacement the store dates before the upload time", () => {
    const receipt = { uploadedAt: new Date("2026-01-01T00:10:00.000Z"), ...reported };
    expect(isUploadedObject(receipt, { etag: "replacement", lastModified: "2026-01-01T00:00:05.000Z" })).toBe(false);
    expect(isUploadedObject(receipt, { etag: "upload", lastModified: "2026-01-01T00:00:06.000Z" })).toBe(false);
    expect(isUploadedObject(receipt, { etag: "upload", lastModified: "" })).toBe(false);
  });

  it("falls back to the upload time for a receipt written before the store's report was kept", () => {
    expect(isUploadedObject({ uploadedAt }, { etag: "any", lastModified: "2025-12-31T23:59:59.000Z" })).toBe(true);
    expect(isUploadedObject({ uploadedAt, etag: "any", modifiedAt: null }, { etag: "any", lastModified: "2026-01-01T00:00:01.000Z" })).toBe(false);
    expect(isUploadedObject({ uploadedAt: null }, { etag: "any", lastModified: "2025-12-31T23:59:59.000Z" })).toBe(false);
  });

  it("applies to a server backup's offsite copy with its size and checksum", () => {
    const record = {
      offsiteDestination: "destination", offsiteVersionId: null, offsiteSize: "42", offsiteUploadedAt: uploadedAt,
      offsiteEtag: reported.etag, offsiteModifiedAt: reported.modifiedAt, checksumSha256: "AB",
    };
    const object = { size: 42, etag: "upload", lastModified: "Thu, 01 Jan 2026 00:00:05 GMT", versionId: null, checksumSha256: "ab" };
    expect(matchesUnversionedReceipt(record, object)).toBe(true);
    for (const changed of [{ size: 43 }, { etag: "other" }, { versionId: "v2" }, { checksumSha256: "cd" }, { lastModified: "Thu, 01 Jan 2026 00:00:09 GMT" }]) {
      expect(matchesUnversionedReceipt(record, { ...object, ...changed }), JSON.stringify(changed)).toBe(false);
    }
  });
});

describe("reading back an upload", () => {
  const head = (answer: unknown) => ({ headObject: vi.fn(async () => answer) as never });

  it("keeps the store's ETag and modification time of the object just written", async () => {
    const client = head({ etag: "upload", lastModified: "Thu, 01 Jan 2026 00:00:05 GMT" });
    expect(await readUploadedObject(client, "key", { etag: "upload" })).toEqual({ etag: "upload", modifiedAt: new Date("2026-01-01T00:00:05.000Z") });
    // A suspended bucket answers the literal version "null": the object is still unversioned.
    expect(await readUploadedObject(client, "key", { etag: "upload", versionId: "null" })).not.toBeNull();
  });

  it("records nothing when the object is not, or cannot be shown to be, that upload", async () => {
    expect(await readUploadedObject(head({ etag: "another", lastModified: "Thu, 01 Jan 2026 00:00:05 GMT" }), "key", { etag: "upload" })).toBeNull();
    expect(await readUploadedObject(head({ etag: "upload", lastModified: "" }), "key", { etag: "upload" })).toBeNull();
    expect(await readUploadedObject(head(null), "key", { etag: "upload" })).toBeNull();
    expect(await readUploadedObject({ headObject: vi.fn(async () => { throw new Error("timeout"); }) as never }, "key", { etag: "upload" })).toBeNull();
    expect(await readUploadedObject(head({ etag: "", lastModified: "Thu, 01 Jan 2026 00:00:05 GMT" }), "key", { etag: "" })).toBeNull();
  });

  it("does not ask the store about a versioned upload", async () => {
    const client = head({ etag: "upload", lastModified: "Thu, 01 Jan 2026 00:00:05 GMT" });
    expect(await readUploadedObject(client, "key", { etag: "upload", versionId: "v1" })).toBeNull();
    expect(client.headObject).not.toHaveBeenCalled();
  });
});
