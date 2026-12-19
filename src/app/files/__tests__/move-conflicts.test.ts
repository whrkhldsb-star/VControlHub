// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  auditUserAction,
  moveBackingObjectMock,
  fileEntryMock,
  copyFileEntryMock,
  executeDeleteFileMock,
  prisma,
  assertStorageAccess,
  baseEntry,
  mockEntryLookup,
  moveFile,
} from "./move-route-fixtures";

describe("PATCH /api/files/[id] move", () => {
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
      const result = await moveFile(moveForm());
      expect(result.error).toContain("/team-b/a.txt");
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
      expect(copyFileEntryMock).not.toHaveBeenCalled();
    });

    it("skips the entry when told to skip", async () => {
      mockOccupied("team-b/a.txt");
      const result = await moveFile(moveForm("skip"));
      expect(result).toMatchObject({ skipped: true });
      expect(auditUserAction).not.toHaveBeenCalled();
      expect(result.error).toBeUndefined();
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
      expect(prisma.fileEntry.update).not.toHaveBeenCalled();
    });

    it("keeps both under the first free name, and locks that name", async () => {
      mockOccupied("team-b/a.txt", "team-b/a (1).txt");
      const { lockStorageMove } = await import("@/lib/storage/mutation-lock");
      const result = await moveFile(moveForm("rename"));
      expect(result.error).toBeUndefined();
      expect(moveBackingObjectMock).toHaveBeenCalledWith(expect.objectContaining({ oldRelativePath: "team-a/a.txt", newRelativePath: "team-b/a (2).txt" }));
      expect(lockStorageMove).toHaveBeenCalledWith("node-1", "team-a/a.txt", "team-b/a (2).txt", expect.anything());
      expect(auditUserAction).toHaveBeenCalledExactlyOnceWith("user-1", "storage.file_move", {
        entryId: "file-1", storageNodeId: "node-1", oldPath: "team-a/a.txt", newPath: "team-b/a (2).txt",
      }, undefined, "team-1");
      expect(prisma.fileEntry.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ relativePath: "team-b/a (2).txt", name: "a (2).txt" }) }));
    });

    it.each(["rename", "skip", "overwrite"])("moves under its free name with %s", async policy => {
      mockOccupied();
      await moveFile(moveForm(policy));
      expect(moveBackingObjectMock).toHaveBeenCalledWith(expect.objectContaining({ newRelativePath: "team-b/a.txt" }));
      expect(copyFileEntryMock).not.toHaveBeenCalled();
      expect(executeDeleteFileMock).not.toHaveBeenCalled();
    });

    it("does not move a directory into itself through a Windows case alias", async () => {
      mockEntryLookup({
        ...baseEntry, name: "Folder", relativePath: "Folder", entryType: "DIRECTORY",
        storageNode: { ...baseEntry.storageNode, basePath: "C:/data" },
      });
      const form = moveForm("overwrite");
      form.set("targetDir", "folder/sub");
      expect(await moveFile(form)).toHaveProperty("error");
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
      expect(copyFileEntryMock).not.toHaveBeenCalled();
    });

    it("keeps an unconfirmed recycle out of ordinary retries", async () => {
      mockOccupied("team-b/a.txt");
      copyFileEntryMock.mockResolvedValueOnce({ path: "team-b/a.txt", skipped: false, copied: 1, verifySource: vi.fn() });
      executeDeleteFileMock.mockRejectedValueOnce(new Error("private database detail"));
      const result = await moveFile(moveForm("overwrite"));
      expect(result.details?.needsReconcile).toBe(true);
      expect(result.error).toContain("team-b/a.txt");
      expect(result.error).not.toContain("private database detail");
      expect(copyFileEntryMock.mock.calls[0]![1].lock.release).toHaveBeenCalledOnce();
    });

    it("replaces by copying over the item and recycling the original", async () => {
      mockOccupied("team-b/a.txt");
      const { requireApiPermission } = await import("@/lib/auth/require-api-permission");
      vi.mocked(requireApiPermission).mockResolvedValueOnce({ session: {
        userId: "admin", username: "admin", roles: ["admin"], currentTeamId: null, mustChangePassword: false,
      } });
      const verifySource = vi.fn();
      copyFileEntryMock.mockResolvedValue({ path: "team-b/a.txt", skipped: false, copied: 1, verifySource });
      executeDeleteFileMock.mockResolvedValue({ success: "ok" });
      const result = await moveFile(moveForm("overwrite"));
      // A rename onto an occupied path would destroy what is there: the bytes never move that way.
      expect(moveBackingObjectMock).not.toHaveBeenCalled();
      const move = copyFileEntryMock.mock.calls[0]![1];
      expect(copyFileEntryMock).toHaveBeenCalledWith(
        expect.objectContaining({ fileEntryId: "file-1", targetDir: "team-b", policy: "overwrite" }),
        expect.objectContaining({ lock: expect.objectContaining({ nodeId: "node-1", hasQuotaLock: true }) }),
      );
      expect((executeDeleteFileMock.mock.calls[0]![1] as FormData).get("fileEntryId")).toBe("file-1");
      const replacement = executeDeleteFileMock.mock.calls[0]![3].replacement;
      expect(replacement.lock).toBe(move.lock);
      expect(replacement.verifySource).toBe(verifySource);
      expect(move.lock.release).toHaveBeenCalledOnce();
      expect(executeDeleteFileMock).toHaveBeenCalledBefore(move.lock.release);
      expect(result.error).toBeUndefined();
      expect(result.success).toContain("/team-b/a.txt");
      expect(auditUserAction).toHaveBeenCalledExactlyOnceWith("admin", "storage.file_move", {
        entryId: "file-1", storageNodeId: "node-1", oldPath: "team-a/a.txt", newPath: "team-b/a.txt", overwrite: true,
      }, undefined, "team-1");
    });

    it("says so when the destination was replaced but the original could not be recycled", async () => {
      mockOccupied("team-b/a.txt");
      copyFileEntryMock.mockResolvedValue({ path: "team-b/a.txt", skipped: false, copied: 1, verifySource: vi.fn() });
      executeDeleteFileMock.mockResolvedValue({ error: "没有删除权限" });
      const result = await moveFile(moveForm("overwrite"));
      expect(result.details.needsReconcile).toBe(true);
      expect(auditUserAction).not.toHaveBeenCalled();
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
    const { FileOperationUncertainError } = await import("@/lib/storage/operation-result");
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

    const result = await moveFile(formData);

    // Denials render through storageAccessDeniedCopy: stable reason codes map
    // to localized copy at the boundary.
    expect(result).toMatchObject({ error: "没有此存储节点或路径的访问授权" });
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

    await moveFile(formData);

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

    expect(await moveFile(form)).toMatchObject({ error: expect.stringContaining("/trash/subdir/a.txt") });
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

    await moveFile(formData);

    expect(assertStorageAccess).toHaveBeenNthCalledWith(3, expect.objectContaining({ measureMove: expect.any(Function), movedFrom: "team-a/dir", relativePath: "team-b/dir" }));
    expect(moveBackingObjectMock).not.toHaveBeenCalled();
  });
});
