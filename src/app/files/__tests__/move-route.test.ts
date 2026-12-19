// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  moveBackingObjectMock,
  fileEntryMock,
  shareLinkMock,
  prisma,
  assertStorageAccess,
  baseEntry,
  mockEntryLookup,
  moveFile,
} from "./move-route-fixtures";

describe("PATCH /api/files/[id] move", () => {
  const originalBinding = {
    id: baseEntry.id, storageNodeId: baseEntry.storageNodeId, relativePath: baseEntry.relativePath,
    isDeleted: false, updatedAt: baseEntry.updatedAt,
  };
  it("loads WebDAV credentials, pinned host keys and Agent routing for the backing move", async () => {
    mockEntryLookup({ ...baseEntry, storageNode: { ...baseEntry.storageNode, driver: "WEBDAV", webdavConfigEncrypted: "encrypted" } });
    const form = new FormData();
    form.set("fileEntryId", "file-1");
    form.set("targetDir", ".");
    await moveFile(form);
    expect(prisma.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ storageNode: { select: expect.objectContaining({
        webdavConfigEncrypted: true, hostKeySha256: true,
        server: { select: expect.objectContaining({ id: true, managementMode: true, hostKeySha256: true }) },
      }) } }),
    }));
    expect(moveBackingObjectMock).toHaveBeenCalledWith(expect.objectContaining({
      storageNode: expect.objectContaining({ webdavConfigEncrypted: "encrypted" }),
      newRelativePath: "a.txt",
    }));
  });

  it("rejects moving a directory inside itself before touching storage", async () => {
    mockEntryLookup({ ...baseEntry, name: "docs", relativePath: "docs", entryType: "DIRECTORY" });
    const form = new FormData();
    form.set("fileEntryId", "file-1");
    form.set("targetDir", "docs/nested");
    const result = await moveFile(form);
    expect(result.error).toBeTruthy();
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("rejects moves when source path lacks write ACL even if destination is allowed", async () => {
    mockEntryLookup(baseEntry);
    vi.mocked(assertStorageAccess)
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({
        allowed: false,
        reason: "path_not_allowed",
      });

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "public");

    const result = await moveFile(formData);

    // Reason codes map to their own localized copy at the boundary.
    expect(result).toMatchObject({ error: "请求路径无效或超出授权范围" });
    expect(assertStorageAccess).toHaveBeenCalledTimes(2);
    expect(assertStorageAccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        relativePath: "team-a/a.txt",
        operation: "write",
      }),
    );
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("team-scopes entry lookup so foreign-team ids are not found", async () => {
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce(null);

    const formData = new FormData();
    formData.set("fileEntryId", "foreign-file");
    formData.set("targetDir", "team-b");

    const result = await moveFile(formData);

    expect(result).toMatchObject({ error: "文件条目不存在" });
    expect(prisma.fileEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "foreign-file",
          isDeleted: false,
          storageNode: expect.any(Object),
        }),
      }),
    );
    expect(assertStorageAccess).not.toHaveBeenCalled();
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
  });

  it("rejects unsafe target directories before ACL and DB writes", async () => {
    mockEntryLookup(baseEntry);

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "../escape");

    const result = await moveFile(formData);

    expect(result.error).toMatch(/路径/) // in the language of the action: these tests run as a Chinese user;
    expect(assertStorageAccess).not.toHaveBeenCalled();
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("returns an error and skips DB updates when LOCAL move fails inside the adapter", async () => {
    const localEntry = {
      ...baseEntry,
      storageNode: { driver: "LOCAL" as const, basePath: "/srv/storage" },
    };
    mockEntryLookup(localEntry);
    moveBackingObjectMock.mockRejectedValueOnce(new Error("EXDEV"));
    expect(localEntry.storageNode.driver).toBe("LOCAL");
    expect(localEntry.entryType).toBe("FILE");

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    const result = await moveFile(formData);

    expect(moveBackingObjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        oldRelativePath: "team-a/a.txt",
        newRelativePath: "team-b/a.txt",
      }),
    );
    expect(result).toMatchObject({ error: "本地文件移动失败：EXDEV" });
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("moves LOCAL files through the fs-backend adapter before DB update", async () => {
    const localEntry = {
      ...baseEntry,
      storageNode: {
        driver: "LOCAL" as const,
        basePath: "/var/lib/${APP_SLUG:-vcontrolhub}/storage",
      },
    };
    mockEntryLookup(localEntry);
    moveBackingObjectMock.mockResolvedValueOnce(undefined);
    vi.mocked(prisma.fileEntry.update).mockResolvedValueOnce({ id: "file-1" } as never);

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    const result = await moveFile(formData);

    expect(result).toEqual({ success: "已移动到 /team-b/a.txt" });
    expect(assertStorageAccess).toHaveBeenCalledTimes(3);
    expect(moveBackingObjectMock).toHaveBeenCalledWith({
      storageNode: localEntry.storageNode,
      oldRelativePath: "team-a/a.txt",
      newRelativePath: "team-b/a.txt",
    });
    expect(prisma.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: originalBinding,
        data: expect.objectContaining({ relativePath: "team-b/a.txt" }),
      }),
    );
  });

  it("moves SFTP files through the fs-backend adapter before updating the DB index", async () => {
    mockEntryLookup(baseEntry);
    moveBackingObjectMock.mockResolvedValueOnce(undefined);
    vi.mocked(prisma.fileEntry.update).mockResolvedValueOnce({
      id: "file-1",
    } as never);

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    const result = await moveFile(formData);

    expect(result).toEqual({ success: "已移动到 /team-b/a.txt" });
    expect(moveBackingObjectMock).toHaveBeenCalledWith({
      storageNode: baseEntry.storageNode,
      oldRelativePath: "team-a/a.txt",
      newRelativePath: "team-b/a.txt",
    });
    expect(prisma.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: originalBinding,
        data: expect.objectContaining({ relativePath: "team-b/a.txt" }),
      }),
    );
  });

  it("keeps active file shares usable by rewriting their path in the move transaction", async () => {
    mockEntryLookup(baseEntry);
    shareLinkMock.findMany.mockResolvedValueOnce([
      { id: "share-1", path: "team-a/a.txt" },
    ]);

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    const result = await moveFile(formData);

    expect(result.error).toBeUndefined();
    expect(shareLinkMock.findMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node-1",
        revokedAt: null,
        OR: [{ path: "team-a/a.txt" }],
      },
      select: { id: true, path: true },
      take: 10_001,
    });
    expect(shareLinkMock.update).toHaveBeenCalledWith({
      where: { id: "share-1" },
      data: { path: "team-b/a.txt" },
    });
  });

  it("moves SFTP files into a nested target path through the fs-backend adapter", async () => {
    mockEntryLookup(baseEntry);
    moveBackingObjectMock.mockResolvedValueOnce(undefined);
    vi.mocked(prisma.fileEntry.update).mockResolvedValueOnce({
      id: "file-1",
    } as never);

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b/nested");

    const result = await moveFile(formData);

    expect(result).toEqual({ success: "已移动到 /team-b/nested/a.txt" });
    expect(moveBackingObjectMock).toHaveBeenCalledWith({
      storageNode: baseEntry.storageNode,
      oldRelativePath: "team-a/a.txt",
      newRelativePath: "team-b/nested/a.txt",
    });
    expect(prisma.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: originalBinding,
        data: expect.objectContaining({ relativePath: "team-b/nested/a.txt" }),
      }),
    );
  });

  it("keeps untyped remote failures unconfirmed instead of offering a replay", async () => {
    mockEntryLookup(baseEntry);
    moveBackingObjectMock.mockRejectedValueOnce(new Error("permission denied"));

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    const result = await moveFile(formData);

    expect(result).toMatchObject({ details: { needsReconcile: true }, error: expect.stringContaining("permission denied") });
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("rewrites all descendant paths because recycle-bin bytes move with their parent", async () => {
    const dirEntry = {
      ...baseEntry,
      id: "dir-1",
      name: "team-a",
      relativePath: "team-a",
      entryType: "DIRECTORY",
    };
    // mockPrismaFindFirstById handles entry load (string id) + collision probe ({ not })
    mockEntryLookup(dirEntry);
    fileEntryMock.findMany.mockResolvedValue([
      { id: "child-live", relativePath: "team-a/live.txt" },
      { id: "child-trash", relativePath: "team-a/deleted.txt" },
    ]);
    fileEntryMock.update.mockResolvedValue({ id: "ok" });

    const formData = new FormData();
    formData.set("fileEntryId", "dir-1");
    formData.set("targetDir", "archive");

    const result = await moveFile(formData);

    expect(result.error).toBeUndefined();
    expect(result.success).toBeTruthy();
    expect(fileEntryMock.findMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node-1",
        relativePath: { startsWith: "team-a/" },
      },
      select: { id: true, relativePath: true },
      take: 10_001,
    });
    // One UPDATE rewrites every descendant (live and recycled) instead of a round trip per row.
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(fileEntryMock.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: "child-live" } }));
    expect(fileEntryMock.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: "child-trash" } }));
  });

});
