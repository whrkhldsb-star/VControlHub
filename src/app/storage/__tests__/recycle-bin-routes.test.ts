// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  operationLockMock,
  purgeRootsMock,
  requirePermissionMock,
  prismaMock,
  restoreFileEntryMock,
  deleteRemoteFileMock,
  lstatMock,
  assertStorageAccess,
  entryForm,
  sftpEntry,
  renameEntry,
  deleteEntry,
  restoreEntry,
  purgeEntry,
  emptyBin,
} from "./file-route-fixtures";

// The drive still belongs to a live customer at the write that decides.
const storageNode = { teamId: "team-1", team: { deletedAt: null } };

describe("File deletion and recovery routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.fileEntry.findFirst.mockReset().mockResolvedValue(null);
    lstatMock.mockReset().mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" }));
    requirePermissionMock.mockResolvedValue({
      userId: "user-1",
      username: "alice",
      roles: ["operator"],
      currentTeamId: "team-1",
      mustChangePassword: false,
    });
    // clearAllMocks wipes the default; restore so permanent-delete's version-blob
    // purge is a no-op (no versions / no descendants) unless a test overrides it.
    prismaMock.fileEntry.findUnique.mockResolvedValue({ id: "source" });
    prismaMock.fileVersion.findMany.mockResolvedValue([]);
    prismaMock.fileEntry.findMany.mockResolvedValue([]);
  });

  it("soft-deletes the indexed SFTP entry without removing remote backing (recycle bin)", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry()).mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "entry-1" });

    const result = await deleteEntry(entryForm("entry-1"));

    expect(result.success).toContain("old.txt");
    expect(result.physicalDeleted).toBe(false);
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "entry-1", relativePath: "docs/old.txt", isDeleted: false }),
        data: expect.objectContaining({ isDeleted: true }),
      }),
    );
    // Physical delete is reserved for permanentDelete — restore must still find the file.
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });

  it("revokes direct and parent-directory shares when a file enters the recycle bin", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry()).mockResolvedValueOnce(sftpEntry());
    prismaMock.shareLink.findMany.mockResolvedValueOnce([
    { id: "share-file", path: "docs/old.txt", entryType: "FILE" },
    { id: "share-parent", path: "docs", entryType: "DIRECTORY" },
    ]);
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "entry-1" });

    await deleteEntry(entryForm("entry-1"));

    expect(prismaMock.shareLink.updateMany).toHaveBeenCalledWith({
    where: { id: { in: ["share-file", "share-parent"] }, revokedAt: null },
    data: { revokedAt: expect.any(Date) },
    });
  });

  it("does not delete the backing file when recycle-bin indexing fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry()).mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.update.mockRejectedValueOnce(new Error("database unavailable"));

    const result = await deleteEntry(entryForm("entry-1"));

    expect(result).toMatchObject({ error: "database unavailable" });
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });

  it("restores through the storage service so physical existence is checked", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    restoreFileEntryMock.mockResolvedValueOnce({ id: "entry-1" });

    const result = await restoreEntry(entryForm("entry-1", { deleteBatchId: "batch" }));

    expect(result.success).toContain("old.txt");
    expect(restoreFileEntryMock).toHaveBeenCalledWith(
      { fileEntryId: "entry-1" },
      expect.objectContaining({ userId: "user-1" }),
      { deleteBatchId: "batch" },
    );
    expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
  });

  it("empties the recycle bin of a node and reports what it could not delete (S3-P2-1)", async () => {
    purgeRootsMock.mockResolvedValueOnce([
      { id: "entry-1", name: "old.txt", deleteBatchId: "batch", updatedAt: new Date(1), depth: 1 },
      { id: "entry-2", name: "held.txt", deleteBatchId: "batch-2", updatedAt: new Date(2), depth: 0 },
    ]);
    // The first is purged as its own button would purge it; the second changed meanwhile.
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp", relativePath: "docs/old.txt" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.delete.mockResolvedValueOnce({ id: "entry-1" });
    const form = new FormData();
    form.set("storageNodeId", "node-sftp");

    const result = await emptyBin(form);

    expect(result).toMatchObject({ deleted: 1, failed: 1, cursor: null });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^held.txt: /);
    expect(purgeRootsMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1" }), { nodeId: "node-sftp", after: null, take: 41 });
    expect(prismaMock.fileEntry.delete).toHaveBeenCalledWith({ where: { id: "entry-1", isDeleted: true, deleteBatchId: "batch", storageNode } });
    // Each purge takes the lock of its own subtree, not of the node.
    expect(operationLockMock).toHaveBeenCalledTimes(1);
  });

  it("empties a long recycle bin in rounds, continuing past what failed (S3-P2-1)", async () => {
    // Forty-one roots: a full round of forty, and one more that says there is another round.
    purgeRootsMock.mockResolvedValueOnce(Array.from({ length: 41 }, (_, index) => ({
      id: `entry-${index}`, name: `file-${index}`, deleteBatchId: `batch-${index}`, updatedAt: new Date(index), depth: 2,
    })));
    const first = await emptyBin(new FormData());
    expect(first).toMatchObject({ deleted: 0, failed: 40, cursor: "2:entry-39" });
    // No more than twenty reasons travel back, however many failed.
    expect(first.failures).toHaveLength(20);

    purgeRootsMock.mockResolvedValueOnce([]);
    const next = new FormData();
    next.set("cursor", first.cursor!);
    expect(await emptyBin(next)).toEqual({ deleted: 0, failed: 0, failures: [], cursor: null });
    expect(purgeRootsMock).toHaveBeenLastCalledWith(expect.anything(), { nodeId: undefined, after: { depth: 2, id: "entry-39" }, take: 41 });
    // A node id of another shape never reaches the query.
    const forged = new FormData();
    forged.set("storageNodeId", "x' OR 1=1 --");
    expect((await emptyBin(forged)).error).toBeTruthy();
    expect(purgeRootsMock).toHaveBeenCalledTimes(2);
  });

  it("cleans up the remote SFTP directory before removing directory index rows", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp", relativePath: "docs" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(
      sftpEntry({
        name: "docs",
        entryType: "DIRECTORY",
        relativePath: "docs",
      }),
    );
    prismaMock.fileEntry.deleteMany.mockResolvedValueOnce({ count: 2 });
    prismaMock.fileEntry.delete.mockResolvedValueOnce({ id: "entry-1" });

    const result = await purgeEntry(entryForm("entry-1", { deleteBatchId: "batch" }),
    );

    expect(result.success).toContain("docs");
    expect(deleteRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/root/docs",
        isDirectory: true,
        emptyOnly: true,
      }),
    );
    expect(prismaMock.fileEntry.delete).toHaveBeenCalledWith({
      where: { id: "entry-1", isDeleted: true, deleteBatchId: "batch", storageNode },
    });
  });

  it("clears a legacy batchless tombstone only at its displayed row version", async () => {
    const updatedAt = new Date("2026-01-01T12:00:00Z");
    const form = entryForm("entry-1", { deletedAt: updatedAt.toISOString() });
    const identity = { id: "entry-1", isDeleted: true, deleteBatchId: null, updatedAt };
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    expect((await purgeEntry(form)).error).toBeTruthy();
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp", relativePath: "docs/old.txt" }).mockResolvedValueOnce(sftpEntry());
    deleteRemoteFileMock.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 2 }));
    expect((await purgeEntry(form)).success).toBeTruthy();
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining(identity) }));
    expect(prismaMock.fileEntry.delete).toHaveBeenCalledWith({ where: { ...identity, storageNode } });
  });

  it("permanent SFTP delete tolerates an already-missing remote file and still removes the recycle-bin row", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp", relativePath: "docs/old.txt" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    deleteRemoteFileMock.mockRejectedValueOnce(
      Object.assign(new Error("No such file"), { code: "ENOENT" }),
    );
    prismaMock.fileEntry.delete.mockResolvedValueOnce({ id: "entry-1" });

    const result = await purgeEntry(entryForm("entry-1", { deleteBatchId: "batch" }),
    );

    expect(result.success).toMatch(/old\.txt/);
    expect(deleteRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/root/docs/old.txt",
        isDirectory: false,
      }),
    );
    expect(prismaMock.fileEntry.delete).toHaveBeenCalledWith({
      where: { id: "entry-1", isDeleted: true, deleteBatchId: "batch", storageNode },
    });
  });

  it("loads the node's WebDAV connection for permanent delete and rename", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp", relativePath: "docs/old.txt" });
    // The projection lacked webdavConfigEncrypted: on a WebDAV node the
    // backend failed reading its configuration and nothing was deleted.
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    await purgeEntry(entryForm("entry-1", { deleteBatchId: "batch" }));
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    const rename = new FormData();
    rename.set("fileEntryId", "entry-1");
    rename.set("newName", "renamed.txt");
    await renameEntry(rename);
    for (const call of prismaMock.fileEntry.findFirst.mock.calls.slice(-2)) {
      expect(call[0].select.storageNode.select).toMatchObject({ id: true, driver: true, webdavConfigEncrypted: true });
    }
  });

  it("keeps the recycle-bin row when permanent backing deletion fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp", relativePath: "docs/old.txt" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    deleteRemoteFileMock.mockRejectedValueOnce(new Error("permission denied"));

    const result = await purgeEntry(entryForm("entry-1", { deleteBatchId: "batch" }));

    expect(result).toMatchObject({ error: "permission denied" });
    expect(prismaMock.fileEntry.delete).not.toHaveBeenCalled();
    expect(prismaMock.shareLink.updateMany).not.toHaveBeenCalled();
  });
});

describe("request language", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requirePermissionMock.mockResolvedValue({ userId: "user-1", username: "alice", roles: ["operator"], mustChangePassword: false });
    vi.mocked(assertStorageAccess).mockResolvedValue({ allowed: true });
    prismaMock.fileEntry.findFirst.mockResolvedValue(sftpEntry());
  });

  it("tells a Chinese user in Chinese that the node is busy", async () => {
    const { tryAcquireAdvisoryLock } = await import("@/lib/concurrency/advisory-lock");
    vi.mocked(tryAcquireAdvisoryLock).mockResolvedValueOnce(null);

    expect(await restoreEntry(entryForm("entry-1", { deleteBatchId: "batch" }))).toMatchObject({ error: "该存储节点正在执行其他文件操作" });
  });

  it("tells an English user in English why access is refused, and that a name is not allowed", async () => {
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({ allowed: false, reason: "no_access" });

    expect(await restoreEntry(entryForm("entry-1", { deleteBatchId: "batch" }), "en")).toMatchObject({ error: "No access authorization for this storage node or path" });
    expect(await renameEntry(entryForm("entry-1", { newName: "a/b" }), "en")).toMatchObject({ error: "Name must not contain path separators" });
  });

  it("keeps the two languages apart between concurrent requests", async () => {
    const { tryAcquireAdvisoryLock } = await import("@/lib/concurrency/advisory-lock");
    vi.mocked(tryAcquireAdvisoryLock).mockResolvedValue(null);

    const [english, chinese] = await Promise.all([
      restoreEntry(entryForm("entry-1", { deleteBatchId: "batch" }), "en"),
      restoreEntry(entryForm("entry-1", { deleteBatchId: "batch" })),
    ]);

    expect(english).toMatchObject({ error: "Another operation is active on this storage node" });
    expect(chinese).toMatchObject({ error: "该存储节点正在执行其他文件操作" });
    vi.mocked(tryAcquireAdvisoryLock).mockResolvedValue(async () => undefined);
  });
});
