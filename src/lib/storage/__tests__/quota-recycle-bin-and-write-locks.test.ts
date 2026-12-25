/** @vitest-environment node */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveOutboundAddresses: vi.fn(),
  statBackingObject: vi.fn(),
  streamStorageFile: vi.fn(),
  assertUploadDiskReserve: vi.fn(async () => undefined),
  storageNodeFindFirst: vi.fn(),
  userStorageAccessFindMany: vi.fn(),
  fileEntryAggregate: vi.fn(),
  fileEntryFindFirst: vi.fn(),
  serverFindUnique: vi.fn(),
  serverUpdateMany: vi.fn(),
}));

vi.mock("@/lib/security/outbound-dns", () => ({
  resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    storageNode: { findFirst: mocks.storageNodeFindFirst },
    userStorageAccess: { findMany: mocks.userStorageAccessFindMany },
    fileEntry: { aggregate: mocks.fileEntryAggregate, findFirst: mocks.fileEntryFindFirst },
    server: { findUnique: mocks.serverFindUnique, updateMany: mocks.serverUpdateMany },
  },
}));

import type { SessionPayload } from "@/lib/auth/session";
import { assertStorageAccess } from "@/lib/storage/access-control";

describe("Deep 4-shard Opus high audit remediation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("S3-P1-1: storage quota counts soft-deleted recycle-bin files and avoids double-charging restore", async () => {
    mocks.storageNodeFindFirst.mockResolvedValue({ id: "node_1", driver: "LOCAL", basePath: "/data", server: null });
    mocks.userStorageAccessFindMany.mockResolvedValue([
      {
        id: "grant_1",
        userId: "u1",
        storageNodeId: "node_1",
        pathPrefix: "",
        canRead: true,
        canWrite: true,
        canDelete: true,
        quotaBytes: BigInt(100),
        maxFileBytes: BigInt(100),
      },
    ]);
    mocks.fileEntryFindFirst.mockResolvedValue(null);
    // 90 bytes already on disk (including soft-deleted recycle-bin rows)
    mocks.fileEntryAggregate.mockResolvedValue({ _sum: { size: BigInt(90) } });

    const session: SessionPayload = {
      userId: "u1",
      username: "u1",
      roles: [],
      permissions: ["storage:read", "storage:write", "storage:delete"],
      currentTeamId: "team_1",
      mustChangePassword: false,
    };

    // New write of 20 bytes exceeds 100-byte quota (90 + 20 > 100)
    const writeDenied = await assertStorageAccess({
      session,
      storageNodeId: "node_1",
      relativePath: "new.bin",
      operation: "write",
      writeBytes: 20,
    });
    expect(writeDenied.allowed).toBe(false);
    // Aggregate query must NOT filter out `isDeleted: true`
    const aggWhere = mocks.fileEntryAggregate.mock.calls[0]?.[0]?.where as Record<string, unknown>;
    expect(aggWhere).not.toHaveProperty("isDeleted");

    // Restoring a 90-byte recycled file under a 100-byte quota succeeds (not double-counted as 90 + 90 = 180)
    const restoreAllowed = await assertStorageAccess({
      session,
      storageNodeId: "node_1",
      relativePath: "recycled.bin",
      operation: "delete",
      writeBytes: BigInt(90),
      largestFileBytes: BigInt(90),
      writeMembers: [{ relativePath: "recycled.bin", size: BigInt(90) }],
    });
    expect(restoreAllowed.allowed).toBe(true);
    await restoreAllowed.releaseQuotaGuard?.();

    // Restoring when quota was shrunk below current usage (110 > 100) is still denied
    mocks.fileEntryAggregate.mockResolvedValueOnce({ _sum: { size: BigInt(110) } });
    const restoreDenied = await assertStorageAccess({
      session,
      storageNodeId: "node_1",
      relativePath: "recycled.bin",
      operation: "delete",
      writeBytes: BigInt(90),
      largestFileBytes: BigInt(90),
      writeMembers: [{ relativePath: "recycled.bin", size: BigInt(90) }],
    });
    expect(restoreDenied.allowed).toBe(false);
  });

  it("S3-P2-1 + S3-P2-2 + S4-P2-1/2/3: single-connection write locks, terminal tick job metadata, and resilient PWA SW/offline page", async () => {
    const webdavHandler = await readFile(path.resolve("src/lib/webdav/handler.ts"), "utf8");
    expect(webdavHandler).toContain("await lockStorageWriteAccess(");

    const resumableUpload = await readFile(path.resolve("src/lib/storage/resumable-upload.ts"), "utf8");
    expect(resumableUpload).toContain("await lockStorageWriteAccess(");
    expect(resumableUpload).not.toContain("lockStorageFileOverwrite");

    const backupWorker = await readFile(path.resolve("src/lib/backup/vps-backup-schedule-worker.ts"), "utf8");
    expect(backupWorker).toContain("defineSweep({");
    expect(backupWorker).toContain("const dispatched = await dispatchDueVpsBackupSchedules(signal)");
    expect(backupWorker).toContain("return { dispatched }");
    const runner = await readFile(path.resolve("src/lib/job/runner.ts"), "utf8");
    expect(runner).toContain("attempts: 1, maxAttempts: 1");
    expect(runner).toContain("startedAt, workerHeartbeatAt: startedAt");
    expect(runner).toContain("completeJob(id, workerId, outcome.result, attempts)");

    const sw = await readFile(path.resolve("public/sw.js"), "utf8");
    expect(sw).toContain("key !== SHELL_CACHE");
    expect(sw).toContain("MAX_RUNTIME_ENTRIES");
  });
});
