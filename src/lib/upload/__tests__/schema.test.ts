import { describe, expect, it, vi } from "vitest";

import { initMediaUploadSchema, initStorageUploadSchema } from "@/lib/upload/schema";
import { MAX_IMAGE_UPLOAD_BYTES, MAX_TOTAL_SIZE } from "@/lib/upload/types";

vi.mock("@/lib/db", () => import("@/test/empty-settings-db"));

describe("upload init schemas relativePath guards", () => {
  it("normalizes media directory paths and rejects traversal", () => {
    const ok = initMediaUploadSchema.safeParse({
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 12,
      relativePath: "gallery/docs",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.relativePath).toBe("gallery/docs");

    expect(
      initMediaUploadSchema.safeParse({
        filename: "a.png",
        mimeType: "image/png",
        totalSize: 12,
        relativePath: "../etc",
      }).success,
    ).toBe(false);
    expect(
      initMediaUploadSchema.safeParse({
        filename: "a.png",
        mimeType: "image/png",
        totalSize: 12,
        relativePath: "/abs",
      }).success,
    ).toBe(false);
  });

  it("normalizes storage file paths and rejects traversal", () => {
    const ok = initStorageUploadSchema.safeParse({
      filename: "a.bin",
      mimeType: "application/octet-stream",
      totalSize: 12,
      storageNodeId: "node_1",
      relativePath: "team-a/docs/file.bin",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.relativePath).toBe("team-a/docs/file.bin");

    expect(
      initStorageUploadSchema.safeParse({
        filename: "a.bin",
        mimeType: "application/octet-stream",
        totalSize: 12,
        storageNodeId: "node_1",
        relativePath: "team-a/../secret.bin",
      }).success,
    ).toBe(false);
  });

  it("keeps SVG out of the image bed but not out of the file manager", () => {
    expect(initMediaUploadSchema.safeParse({ filename: "logo.svg", mimeType: "image/png", totalSize: 12 }).success).toBe(false);
    expect(initMediaUploadSchema.safeParse({ filename: "logo.png", mimeType: "image/svg+xml", totalSize: 12 }).success).toBe(false);
    expect(
      initStorageUploadSchema.safeParse({
        filename: "logo.svg",
        mimeType: "image/svg+xml",
        totalSize: 12,
        storageNodeId: "node_1",
        relativePath: "docs/logo.svg",
      }).success,
    ).toBe(true);
  });

  it("caps decoded image uploads below ordinary storage uploads", () => {
    expect(
      initMediaUploadSchema.safeParse({
        filename: "large.png",
        mimeType: "image/png",
        totalSize: MAX_IMAGE_UPLOAD_BYTES + 1,
      }).success,
    ).toBe(false);

    expect(
      initStorageUploadSchema.safeParse({
        filename: "large.bin",
        mimeType: "application/octet-stream",
        totalSize: MAX_TOTAL_SIZE,
        storageNodeId: "node_1",
        relativePath: "large.bin",
      }).success,
    ).toBe(true);
  });

  it("caps storage uploads at STORAGE_UPLOAD_MAX_BYTES", () => {
    const previous = process.env.STORAGE_UPLOAD_MAX_BYTES;
    process.env.STORAGE_UPLOAD_MAX_BYTES = String(5 * 1024 * 1024);
    try {
      const input = (totalSize: number) => ({
        filename: "big.bin",
        mimeType: "application/octet-stream",
        totalSize,
        storageNodeId: "node_1",
        relativePath: "big.bin",
      });
      expect(initStorageUploadSchema.safeParse(input(5 * 1024 * 1024)).success).toBe(true);
      expect(initStorageUploadSchema.safeParse(input(5 * 1024 * 1024 + 1)).success).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.STORAGE_UPLOAD_MAX_BYTES;
      else process.env.STORAGE_UPLOAD_MAX_BYTES = previous;
    }
  });
});
