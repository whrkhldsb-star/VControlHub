/**
 * Wave A — W1 (Shard 4: Storage, Files, WebDAV, Uploads & Downloads) regression tests:
 * - F-1 (P1): MOVE / sftp-ops rename requires source read (and descendant canRead)
 * - F-2 (P2): WebDAV read requires explicit storage:read / read scope (not write/delete)
 * - F-3 (P2): Download write-capacity quota counts recycle-bin (isDeleted: true) bytes
 * - F-4 (P2): Chunked upload lookup/append/cancel/complete works for all-customers platform admins
 * - F-5 (P2): sftp-ops rename lost-ack probes remote paths before deciding keep / rollback / uncertain
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    userStorageAccess: { findMany: vi.fn() },
    storageNode: { findUnique: vi.fn(), findFirst: vi.fn() },
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn(), aggregate: vi.fn() },
    mediaUploadSession: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
import { getMediaUploadSession } from "@/lib/upload/service";
import { cancelMediaUploadSession } from "@/lib/storage/upload-session";

describe("Wave A W1 — Shard 4 fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("F-4: getMediaUploadSession and cancelMediaUploadSession allow all-customers admins to reach customer-node sessions", async () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const row = {
      id: "up-1",
      userId: "u-admin",
      teamId: "team-customer-a",
      teamBound: true,
      filename: "big.iso",
      mimeType: "application/octet-stream",
      totalSize: BigInt(10_000_000),
      chunkSize: 5_000_000,
      totalChunks: 2,
      receivedChunks: [],
      status: "PENDING",
      storageNodeId: "node-a",
      relativePath: "uploads/big.iso",
      checksum: null,
      resultImageId: null,
      errorMessage: null,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    mocks.prisma.mediaUploadSession.findFirst.mockResolvedValueOnce(row);
    const view = await getMediaUploadSession("up-1", "u-admin", null, true);
    expect(view?.id).toBe("up-1");
    expect(mocks.prisma.mediaUploadSession.findFirst).toHaveBeenCalledWith({
      where: { id: "up-1", userId: "u-admin", teamBound: true },
    });

    // Scoped (non-all-customers) lookup still pins teamId.
    mocks.prisma.mediaUploadSession.findFirst.mockResolvedValueOnce(null);
    await expect(getMediaUploadSession("up-1", "u-admin", "team-other", false)).resolves.toBeNull();
    expect(mocks.prisma.mediaUploadSession.findFirst).toHaveBeenLastCalledWith({
      where: { id: "up-1", userId: "u-admin", teamId: "team-other", teamBound: true },
    });

    mocks.prisma.mediaUploadSession.updateMany.mockResolvedValueOnce({ count: 1 });
    mocks.prisma.mediaUploadSession.findUniqueOrThrow.mockResolvedValueOnce({ ...row, status: "CANCELLED" });
    const cancelled = await cancelMediaUploadSession("up-1", "u-admin", null, true);
    expect(cancelled.status).toBe("CANCELLED");
    expect(mocks.prisma.mediaUploadSession.updateMany).toHaveBeenCalledWith({
      where: { id: "up-1", userId: "u-admin", teamBound: true, status: { in: ["PENDING", "UPLOADING"] } },
      data: { status: "CANCELLED" },
    });
  });
});
