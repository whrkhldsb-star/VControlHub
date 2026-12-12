// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  lockPaths,
  unlockPaths,
  localPath,
  requirePermissionMock,
  prismaMock,
  renameRemoteFileMock,
  mkdirMock,
  lstatMock,
  unlinkMock,
  renameExclusiveMock,
  assertStorageAccess,
  storageAccessDeniedCopy,
  entryForm,
  sftpEntry,
  renameEntry,
  deleteEntry,
} from "./file-route-fixtures";

describe("File rename route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.fileEntry.findFirst.mockReset().mockResolvedValue(null);
    lstatMock.mockReset().mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" }));
    requirePermissionMock.mockResolvedValue({
      userId: "user-1",
      username: "alice",
      roles: ["operator"],
      mustChangePassword: false,
    });
    // clearAllMocks wipes the default; restore so permanent-delete's version-blob
    // purge is a no-op (no versions / no descendants) unless a test overrides it.
    prismaMock.fileEntry.findUnique.mockResolvedValue({ id: "source" });
    prismaMock.fileVersion.findMany.mockResolvedValue([]);
    prismaMock.fileEntry.findMany.mockResolvedValue([]);
  });

  it("renames the remote SFTP file before updating indexed paths", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "entry-1" });

    const result = await renameEntry(entryForm("entry-1", { newName: "new.txt" }),
    );

    expect(renameExclusiveMock).not.toHaveBeenCalled();
    expect(result.success).toContain("new.txt");
    expect(assertStorageAccess).toHaveBeenNthCalledWith(1, expect.objectContaining({ relativePath: "docs/old.txt", operation: "read" }));
    expect(assertStorageAccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        storageNodeId: "node-sftp",
        relativePath: "docs/old.txt",
        operation: "write",
        session: expect.objectContaining({ userId: "user-1" }),
      }),
    );
    expect(assertStorageAccess).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        storageNodeId: "node-sftp",
        relativePath: "docs/new.txt",
        operation: "write",
      }),
    );
    expect(renameRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        oldPath: "/data/root/docs/old.txt",
        newPath: "/data/root/docs/new.txt",
      }),
    );
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "entry-1", relativePath: "docs/old.txt", storageNodeId: "node-sftp", isDeleted: false }),
        data: { name: "new.txt", relativePath: "docs/new.txt" },
      }),
    );
  });

  it("moves the live shares of a renamed file with it", async () => {
    // Left at the old path, a share broke, and served whatever was later
    // created there (a link given out for one document handed out its replacement).
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "entry-1" });
    prismaMock.shareLink.findMany.mockResolvedValueOnce([{ id: "share-1", path: "docs/old.txt" }]);

    const result = await renameEntry(entryForm("entry-1", { newName: "new.txt" }));

    expect(result.success).toContain("new.txt");
    expect(prismaMock.shareLink.update).toHaveBeenCalledWith({ where: { id: "share-1" }, data: { path: "docs/new.txt" } });
  });

  it("refuses a directory rename into a limited prefix when the remote inventory cannot be verified", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry({ name: "old", relativePath: "old", entryType: "DIRECTORY", size: null }));
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: true }).mockImplementationOnce(async input => {
      await input.measureMove!();
      return { allowed: true };
    });
    const result = await renameEntry(entryForm("entry-1", { newName: "limited" }));
    expect(assertStorageAccess).toHaveBeenNthCalledWith(3, expect.objectContaining({ relativePath: "limited", movedFrom: "old", measureMove: expect.any(Function) }));
    expect(result.error).toBe(storageAccessDeniedCopy("unmetered_tree_write"));
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
  });

  it("rewrites only live (non-soft-deleted) descendants when renaming a directory", async () => {
    prismaMock.fileEntry.findFirst
      .mockResolvedValueOnce(
        sftpEntry({
          name: "docs",
          entryType: "DIRECTORY",
          relativePath: "docs",
        }),
      )
      .mockResolvedValueOnce(null);
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([
      { id: "child-live", relativePath: "docs/live.txt" },
    ]);
    prismaMock.fileEntry.update.mockResolvedValue({ id: "ok" });

    const result = await renameEntry(entryForm("entry-1", { newName: "docs-renamed" }),
    );

    expect(result.success).toContain("docs-renamed");
    expect(prismaMock.fileEntry.findMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node-sftp",
        relativePath: { startsWith: "docs/" },
      },
      select: { id: true, relativePath: true },
      take: 10_001,
    });
    // Descendants are rewritten by one UPDATE over the live subtree (A4-28), not a row at a time.
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "entry-1", relativePath: "docs", isDeleted: false }),
      data: { name: "docs-renamed", relativePath: "docs-renamed" },
    });
  });

  it("rejects rename when source path lacks read ACL even if destination would be allowed", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({
      allowed: false,
      reason: "no_access",
    });

    const result = await renameEntry(entryForm("entry-1", { newName: "new.txt" }),
    );

    expect(result).toMatchObject({ error: "没有此存储节点或路径的访问授权" });
    expect(assertStorageAccess).toHaveBeenCalledTimes(1);
    expect(assertStorageAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        relativePath: "docs/old.txt",
        operation: "read",
      }),
    );
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(renameExclusiveMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
  });

  it("rejects rename when destination path lacks write ACL", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    vi.mocked(assertStorageAccess)
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({
        allowed: false,
        reason: "no_access",
      });

    const result = await renameEntry(entryForm("entry-1", { newName: "new.txt" }),
    );

    expect(result).toMatchObject({ error: "没有此存储节点或路径的访问授权" });
    expect(assertStorageAccess).toHaveBeenCalledTimes(3);
    expect(assertStorageAccess).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        relativePath: "docs/new.txt",
        operation: "write",
      }),
    );
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
  });

  it("soft-deletes LOCAL entries without unlinking the disk file (recycle bin)", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValue({
      id: "local-file",
      name: "report.txt",
      entryType: "FILE",
      relativePath: "reports/report.txt",
      storageNodeId: "node-local",
      storageNode: {
        driver: "LOCAL",
        basePath: "/srv/storage",
        host: null,
        port: null,
        username: null,
        server: null,
      },
    });
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "local-file" });

    const result = await deleteEntry(entryForm("local-file"));

    expect(unlinkMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "local-file", relativePath: "reports/report.txt", isDeleted: false }),
        data: expect.objectContaining({ isDeleted: true }),
      }),
    );
    expect(result.success).toContain("report.txt");
    expect(result.physicalDeleted).toBe(false);
  });

  it("renames LOCAL files on disk before updating indexed paths", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({
      id: "local-file",
      name: "old.txt",
      entryType: "FILE",
      relativePath: "docs/old.txt",
      storageNodeId: "node-local",
      storageNode: {
        driver: "LOCAL",
        basePath: "/srv/storage",
        host: null,
        port: null,
        username: null,
        server: null,
      },
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    renameExclusiveMock.mockResolvedValueOnce(undefined);
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "local-file" });

    const result = await renameEntry(entryForm("local-file", { newName: "new.txt" }),
    );

    expect(result.success).toContain("new.txt");
    expect(assertStorageAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node-local",
        relativePath: "docs/old.txt",
        operation: "write",
      }),
    );
    expect(assertStorageAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node-local",
        relativePath: "docs/new.txt",
        operation: "write",
      }),
    );
    expect(mkdirMock).toHaveBeenCalledWith(localPath("docs"), {
      recursive: true,
    });
    expect(renameExclusiveMock).toHaveBeenCalledWith(
      localPath("docs/old.txt"),
      localPath("docs/new.txt"),
    );
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "local-file", relativePath: "docs/old.txt", isDeleted: false }),
        data: { name: "new.txt", relativePath: "docs/new.txt" },
      }),
    );
  });

  it("refuses an unindexed rename destination occupied under the overwrite lock", async () => {
    const entry = sftpEntry({ storageNode: { driver: "LOCAL", basePath: "/srv/storage" } });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(entry).mockResolvedValueOnce(null);
    lstatMock.mockResolvedValueOnce({ size: 10, mtimeMs: 2, isDirectory: () => false });

    expect((await renameEntry(entryForm("entry-1", { newName: "new.txt" }))).error).toBeTruthy();
    expect(lockPaths.mock.invocationCallOrder[0]).toBeLessThan(lstatMock.mock.invocationCallOrder[0]!);
    expect(lstatMock).toHaveBeenCalledWith(localPath("docs/new.txt"));
    expect(renameExclusiveMock).not.toHaveBeenCalled();
  });

  it("keeps both paths locked through rollback and preserves a replacement at the old name", async () => {
    const entry = sftpEntry({ updatedAt: new Date(), storageNode: { driver: "LOCAL", basePath: "/srv/storage" } });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(entry).mockResolvedValueOnce(null);
    lstatMock.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }))
      .mockResolvedValueOnce({ size: 3, mtimeMs: 2, isDirectory: () => false });
    prismaMock.fileEntry.update.mockRejectedValueOnce(new Error("index failed"));

    const result = await renameEntry(entryForm("entry-1", { newName: "new.txt" }));

    expect(result.error).toBeTruthy();
    expect(lockPaths).toHaveBeenCalledWith(entry.storageNodeId, "docs/new.txt", "docs/old.txt");
    expect(lockPaths.mock.invocationCallOrder[0]).toBeLessThan(lstatMock.mock.invocationCallOrder[0]!);
    expect(renameExclusiveMock.mock.calls).toEqual([[localPath("docs/old.txt"), localPath("docs/new.txt")]]);
    expect(lstatMock).toHaveBeenLastCalledWith(localPath("docs/old.txt"));
    expect(unlockPaths.mock.invocationCallOrder[0]).toBeGreaterThan(lstatMock.mock.invocationCallOrder.at(-1)!);
  });

  it("refuses an action rename if the source changed while waiting for its overwrite lock", async () => {
    const updatedAt = new Date();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry({ updatedAt }));
    prismaMock.fileEntry.findUnique.mockResolvedValueOnce(null);

    expect((await renameEntry(entryForm("entry-1", { newName: "new.txt" }))).error).toBeTruthy();
    expect(prismaMock.fileEntry.findUnique).toHaveBeenCalledWith({
      where: { id: "entry-1", storageNodeId: "node-sftp", relativePath: "docs/old.txt", updatedAt, isDeleted: false },
      select: { id: true },
    });
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(unlockPaths).toHaveBeenCalled();
  });

  it("names a failed index write without the query when the rollback fails too", async () => {
    // The file is renamed on disk, the index write fails and so does renaming it back: the one path that showed
    // "PrismaClientKnownRequestError: Invalid `prisma.fileEntry.update()` invocation…" in the rename dialog.
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({
      id: "local-file",
      name: "old.txt",
      entryType: "FILE",
      relativePath: "docs/old.txt",
      storageNodeId: "node-local",
      storageNode: { driver: "LOCAL", basePath: "/srv/storage", host: null, port: null, username: null, server: null },
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    renameExclusiveMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("EACCES: permission denied, rename"));
    prismaMock.fileEntry.update.mockRejectedValueOnce(
      Object.assign(new Error("\nInvalid `prisma.fileEntry.update()` invocation:\n\n\nUnique constraint failed on the fields: (`storageNodeId`,`relativePath`)"), {
        name: "PrismaClientKnownRequestError",
        code: "P2002",
        clientVersion: "7.9.0",
      }),
    );

    const result = await renameEntry(entryForm("local-file", { newName: "new.txt" }));

    expect(result.error).toBe("索引重命名失败，且磁盘回滚也失败：文件索引写入失败；回滚：EACCES: permission denied, rename。请人工核对该目录。");
  });

  it("rejects rename names that normalizeStorageEntryName would block (.. / . / controls)", async () => {
    const result = await renameEntry(entryForm("entry-1", { newName: ".." }),
    );

    expect(result.error).toBeTruthy();
    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(renameExclusiveMock).not.toHaveBeenCalled();
  });
});
