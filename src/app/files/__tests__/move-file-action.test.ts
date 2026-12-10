import { beforeEach, describe, expect, it, vi } from "vitest";

const { moveBackingObjectMock, fileEntryMock, shareLinkMock } = vi.hoisted(() => ({
  moveBackingObjectMock: vi.fn(),
  fileEntryMock: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    aggregate: vi.fn(),
  },
  shareLinkMock: {
    findMany: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock("@/lib/auth/authorization", () => ({
  requirePermission: vi.fn().mockResolvedValue({
    userId: "user-1",
    username: "alice",
    roles: ["operator"],
    currentTeamId: "team-1",
    mustChangePassword: false,
  }),
  sessionHasPermission: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/db", () => {
  // Descendant paths are rewritten by one UPDATE (A4-09); the same spy serves the root and the transaction client.
  const executeRaw = vi.fn(async () => 2);
  return {
    prisma: {
      fileEntry: fileEntryMock,
      shareLink: shareLinkMock,
      $executeRaw: executeRaw,
      $transaction: vi.fn(async (callback) => callback({ fileEntry: fileEntryMock, shareLink: shareLinkMock, $executeRaw: executeRaw })),
    },
  };
});

vi.mock("@/lib/storage/access-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/access-control")>()),
  assertStorageAccess: vi.fn().mockResolvedValue({ allowed: true }),
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
  // Descendants are authorized in one batch (A4-08); every target is writable here.
  getStorageAccessCapabilities: vi.fn(async () => ({ get: () => ({ canRead: true, canWrite: true, canDelete: true }) }) as never),
}));

vi.mock("@/lib/storage/fs-backend", () => ({
  moveBackingObject: moveBackingObjectMock,
  statBackingObject: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/storage/mutation-lock", () => ({ lockStorageMove: vi.fn(async (nodeId: string) => ({ nodeId, release: vi.fn() })) }));
// "Replace" on a move is a copy over the existing item followed by recycling the original (S3-P2-8).
const { copyFileEntryMock, executeDeleteFileMock } = vi.hoisted(() => ({ copyFileEntryMock: vi.fn(), executeDeleteFileMock: vi.fn() }));
vi.mock("@/lib/files/copy-operation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/files/copy-operation")>()),
  copyFileEntry: copyFileEntryMock,
}));
vi.mock("@/lib/files/delete-operation", () => ({ executeDeleteFile: executeDeleteFileMock }));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

import { moveFileAction } from "../move-file-action";
import { mockPrismaFindFirstById } from "@/test/prisma-mock";

const { prisma } = await import("@/lib/db");
const { assertStorageAccess } = await import("@/lib/storage/access-control");

const baseEntry = {
  id: "file-1",
  name: "a.txt",
  relativePath: "team-a/a.txt",
  entryType: "FILE",
  storageNodeId: "node-1",
  storageNode: {
    id: "node-1",
    driver: "SFTP" as const,
    basePath: "/srv/storage",
    host: null,
    port: null,
    username: null,
    server: {
      host: "203.0.113.10",
      port: 22,
      username: "root",
      connectionType: "SSH_KEY" as const,
      password: null,
      sshKey: { privateKey: "PRIVATE KEY" },
    },
  },
};

function mockEntryLookup(entry: unknown) {
  // Entry lookup uses where.id: string; collision probe uses where.id: { not }.
  mockPrismaFindFirstById(prisma.fileEntry.findFirst as never, entry);
}

describe("moveFileAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertStorageAccess).mockResolvedValue({ allowed: true });
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValue(null);
    shareLinkMock.findMany.mockResolvedValue([]);
    fileEntryMock.findMany.mockResolvedValue([]);
    moveBackingObjectMock.mockResolvedValue(undefined);
  });

  describe("when the destination already has an item of that name (S3-P2-8)", () => {
    /** The entry itself by id; an occupant for the paths in `taken`. */
    function mockOccupied(...taken: string[]) {
      vi.mocked(prisma.fileEntry.findFirst).mockImplementation((async (args: { where: { id?: unknown; relativePath?: unknown } }) => {
        if (typeof args.where.id === "string") return baseEntry;
        return taken.includes(String(args.where.relativePath)) ? { id: "occupant", isDeleted: false } : null;
      }) as never);
    }
    const moveForm = (policy?: string) => {
      const form = new FormData();
      form.set("fileEntryId", "file-1");
      form.set("targetDir", "team-b");
      if (policy) form.set("conflictPolicy", policy);
      return form;
    };

    it("refuses the move without a policy, as it always did", async () => {
      mockOccupied("team-b/a.txt");
      const result = await moveFileAction(null, moveForm());
      expect(result.error).toContain("/team-b/a.txt");
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
      expect(copyFileEntryMock).not.toHaveBeenCalled();
    });

    it("skips the entry when told to skip", async () => {
      mockOccupied("team-b/a.txt");
      const result = await moveFileAction(null, moveForm("skip"));
      expect(result).toMatchObject({ skipped: true });
      expect(result.error).toBeUndefined();
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
      expect(prisma.fileEntry.update).not.toHaveBeenCalled();
    });

    it("keeps both under the first free name, and locks that name", async () => {
      mockOccupied("team-b/a.txt", "team-b/a (1).txt");
      const { lockStorageMove } = await import("@/lib/storage/mutation-lock");
      const result = await moveFileAction(null, moveForm("rename"));
      expect(result.error).toBeUndefined();
      expect(moveBackingObjectMock).toHaveBeenCalledWith(expect.objectContaining({ oldRelativePath: "team-a/a.txt", newRelativePath: "team-b/a (2).txt" }));
      expect(lockStorageMove).toHaveBeenCalledWith("node-1", "team-a/a.txt", "team-b/a (2).txt", expect.anything());
      expect(prisma.fileEntry.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ relativePath: "team-b/a (2).txt", name: "a (2).txt" }) }));
    });

    it("moves under its own name when it is free, whatever the policy", async () => {
      mockOccupied();
      await moveFileAction(null, moveForm("rename"));
      expect(moveBackingObjectMock).toHaveBeenCalledWith(expect.objectContaining({ newRelativePath: "team-b/a.txt" }));
      expect(copyFileEntryMock).not.toHaveBeenCalled();
    });

    it("replaces by copying over the item and recycling the original", async () => {
      mockOccupied("team-b/a.txt");
      copyFileEntryMock.mockResolvedValue({ path: "team-b/a.txt", skipped: false, copied: 1 });
      executeDeleteFileMock.mockResolvedValue({ success: "ok" });
      const result = await moveFileAction(null, moveForm("overwrite"));
      // A rename onto an occupied path would destroy what is there: the bytes never move that way.
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
      expect(copyFileEntryMock).toHaveBeenCalledWith(expect.objectContaining({ fileEntryId: "file-1", targetDir: "team-b", policy: "overwrite" }));
      expect((executeDeleteFileMock.mock.calls[0]![1] as FormData).get("fileEntryId")).toBe("file-1");
      expect(result.error).toBeUndefined();
      expect(result.success).toContain("/team-b/a.txt");
    });

    it("says so when the destination was replaced but the original could not be recycled", async () => {
      mockOccupied("team-b/a.txt");
      copyFileEntryMock.mockResolvedValue({ path: "team-b/a.txt", skipped: false, copied: 1 });
      executeDeleteFileMock.mockResolvedValue({ error: "没有删除权限" });
      const result = await moveFileAction(null, moveForm("overwrite"));
      expect(result.needsReconcile).toBe(true);
      expect(result.error).toContain("没有删除权限");
    });

    it("reports a held path as busy, to be tried again", async () => {
      mockOccupied();
      const { lockStorageMove } = await import("@/lib/storage/mutation-lock");
      const { AdvisoryLockBusyError } = await import("@/lib/concurrency/advisory-lock");
      vi.mocked(lockStorageMove).mockRejectedValueOnce(new AdvisoryLockBusyError("storage-file-operation", "held", null));
      const { executeMoveFile } = await import("@/lib/files/move-operation");
      const result = await executeMoveFile({ userId: "user-1", currentTeamId: "team-1", roles: ["operator"] } as never, moveForm());
      expect(result.busy).toBe(true);
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
    });
  });

  it("rollback failure must retain an unconfirmed outcome", async () => {
    mockEntryLookup(baseEntry);
    moveBackingObjectMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("rollback connection lost"));
    fileEntryMock.update.mockRejectedValueOnce(new Error("database offline"));
    const form = new FormData();
    form.set("fileEntryId", "file-1");
    form.set("targetDir", "team-b");
    const { executeMoveFile } = await import("@/lib/files/move-operation");
    const { FileOperationUncertainError } = await import("@/lib/files/operation-schema");
    let failure: unknown;
    try { await executeMoveFile({userId: "user-1", currentTeamId: "team-1", roles: ["operator"]} as never, form); } catch (error) { failure = error; }
    expect(moveBackingObjectMock).toHaveBeenCalledTimes(2);
    expect(failure).toBeInstanceOf(FileOperationUncertainError);
  });

  it("names a failed index write without the query when the rollback fails too", async () => {
    // A database error's own message is the query; this path put it into the move dialog.
    mockEntryLookup(baseEntry);
    moveBackingObjectMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("rollback connection lost"));
    fileEntryMock.update.mockRejectedValueOnce(
      Object.assign(new Error("\nInvalid `prisma.fileEntry.update()` invocation:\n\n\nUnique constraint failed on the fields: (`storageNodeId`,`relativePath`)"), {
        name: "PrismaClientKnownRequestError",
        code: "P2002",
        clientVersion: "7.9.0",
      }),
    );
    const form = new FormData();
    form.set("fileEntryId", "file-1");
    form.set("targetDir", "team-b");
    const { executeMoveFile } = await import("@/lib/files/move-operation");
    let failure: unknown;
    try { await executeMoveFile({userId: "user-1", currentTeamId: "team-1", roles: ["operator"]} as never, form, "zh"); } catch (error) { failure = error; }
    const message = failure instanceof Error ? failure.message : "";
    expect(message).toContain("文件索引写入失败; rollback connection lost");
    expect(message).not.toContain("prisma");
  });

  it("validates destination ACL before updating DB", async () => {
    mockEntryLookup({
      ...baseEntry,
      storageNode: { ...baseEntry.storageNode, driver: "SFTP" as const },
    });
    vi.mocked(assertStorageAccess)
      .mockResolvedValueOnce({ allowed: true }) // source read
      .mockResolvedValueOnce({ allowed: true }) // source write
      .mockResolvedValueOnce({
        allowed: false,
        reason: "no_access",
      }); // destination

    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    const result = await moveFileAction(null, formData);

    // Denials render through storageAccessDeniedCopy: stable reason codes map
    // to localized copy at the boundary.
    expect(result).toEqual({ error: "没有此存储节点或路径的访问授权" });
    expect(assertStorageAccess).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        storageNodeId: "node-1",
        relativePath: "team-a/a.txt",
        operation: "read",
        session: expect.objectContaining({ userId: "user-1" }),
      }),
    );
    expect(assertStorageAccess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        storageNodeId: "node-1",
        relativePath: "team-a/a.txt",
        operation: "write",
        session: expect.objectContaining({ userId: "user-1" }),
      }),
    );
    expect(assertStorageAccess).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        storageNodeId: "node-1",
        relativePath: "team-b/a.txt",
        operation: "write",
      }),
    );
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("holds the destination to the moved bytes and releases its quota lock", async () => {
    mockEntryLookup({ ...baseEntry, size: BigInt(4_096) });
    const destination = { allowed: true as const, matchedGrantId: "grant-b", releaseQuotaGuard: vi.fn() };
    vi.mocked(assertStorageAccess)
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce(destination);
    vi.mocked(prisma.fileEntry.update).mockResolvedValueOnce({ id: "file-1" } as never);
    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    await moveFileAction(null, formData);

    expect(assertStorageAccess).toHaveBeenNthCalledWith(3, expect.objectContaining({
      relativePath: "team-b/a.txt",
      writeBytes: BigInt(4_096),
      largestFileBytes: BigInt(4_096),
      movedFrom: "team-a/a.txt",
    }));
    const { releaseStorageQuotaGuard } = await import("@/lib/storage/access-control");
    expect(releaseStorageQuotaGuard).toHaveBeenCalledWith(destination);
  });

  it("refuses a new destination below a recycled directory", async () => {
    fileEntryMock.findFirst.mockImplementation(({ where }) => {
      if (typeof where.id === "string") return baseEntry;
      return where.isDeleted && where.relativePath.in.includes("trash") ? { id: "deleted-dir" } : null;
    });
    const form = new FormData();
    form.set("fileEntryId", baseEntry.id);
    form.set("targetDir", "trash/subdir");

    expect(await moveFileAction(null, form)).toMatchObject({ error: expect.stringContaining("/trash/subdir/a.txt") });
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
    expect(fileEntryMock.update).not.toHaveBeenCalled();
  });

  it("requests a physical inventory for a folder moving into a limited grant", async () => {
    mockEntryLookup({ ...baseEntry, name: "dir", relativePath: "team-a/dir", entryType: "DIRECTORY", size: null });
    vi.mocked(assertStorageAccess)
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false, reason: "quota_exceeded" });
    const formData = new FormData();
    formData.set("fileEntryId", "file-1");
    formData.set("targetDir", "team-b");

    await moveFileAction(null, formData);

    expect(assertStorageAccess).toHaveBeenNthCalledWith(3, expect.objectContaining({ measureMove: expect.any(Function), movedFrom: "team-a/dir", relativePath: "team-b/dir" }));
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
  });

  it("loads WebDAV credentials, pinned host keys and Agent routing for the backing move", async () => {
    mockEntryLookup({ ...baseEntry, storageNode: { ...baseEntry.storageNode, driver: "WEBDAV", webdavConfigEncrypted: "encrypted" } });
    const form = new FormData();
    form.set("fileEntryId", "file-1");
    form.set("targetDir", ".");
    await moveFileAction(null, form);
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
    const result = await moveFileAction(null, form);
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

    const result = await moveFileAction(null, formData);

    // Reason codes map to their own localized copy at the boundary.
    expect(result).toEqual({ error: "请求路径无效或超出授权范围" });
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

    const result = await moveFileAction(null, formData);

    expect(result).toEqual({ error: "文件条目不存在" });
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

    const result = await moveFileAction(null, formData);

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

    const result = await moveFileAction(null, formData);

    expect(moveBackingObjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        oldRelativePath: "team-a/a.txt",
        newRelativePath: "team-b/a.txt",
      }),
    );
    expect(result).toEqual({ error: "本地文件移动失败：EXDEV" });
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

    const result = await moveFileAction(null, formData);

    expect(result).toEqual({ success: "已移动到 /team-b/a.txt" });
    expect(assertStorageAccess).toHaveBeenCalledTimes(3);
    expect(moveBackingObjectMock).toHaveBeenCalledWith({
      storageNode: localEntry.storageNode,
      oldRelativePath: "team-a/a.txt",
      newRelativePath: "team-b/a.txt",
    });
    expect(prisma.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "file-1" },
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

    const result = await moveFileAction(null, formData);

    expect(result).toEqual({ success: "已移动到 /team-b/a.txt" });
    expect(moveBackingObjectMock).toHaveBeenCalledWith({
      storageNode: baseEntry.storageNode,
      oldRelativePath: "team-a/a.txt",
      newRelativePath: "team-b/a.txt",
    });
    expect(prisma.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "file-1" },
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

    const result = await moveFileAction(null, formData);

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

    const result = await moveFileAction(null, formData);

    expect(result).toEqual({ success: "已移动到 /team-b/nested/a.txt" });
    expect(moveBackingObjectMock).toHaveBeenCalledWith({
      storageNode: baseEntry.storageNode,
      oldRelativePath: "team-a/a.txt",
      newRelativePath: "team-b/nested/a.txt",
    });
    expect(prisma.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "file-1" },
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

    const result = await moveFileAction(null, formData);

    expect(result).toMatchObject({ needsReconcile: true, error: expect.stringContaining("permission denied") });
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

    const result = await moveFileAction(null, formData);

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
    // One UPDATE rewrites every descendant (live and recycled) instead of a round trip per row (A4-09).
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(fileEntryMock.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: "child-live" } }));
    expect(fileEntryMock.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: "child-trash" } }));
  });

});
