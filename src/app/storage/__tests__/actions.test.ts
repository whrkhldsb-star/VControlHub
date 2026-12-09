import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
const { lockPaths, unlockPaths } = vi.hoisted(() => {
  const unlockPaths = vi.fn(async () => undefined);
  return { lockPaths: vi.fn(async (_nodeId?: string, _dest?: string, _source?: string) => unlockPaths), unlockPaths };
});
vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: lockPaths }));
const operationLockMock = vi.hoisted(() => vi.fn().mockResolvedValue(async () => undefined));
// What the recycle bin hands out to be purged when it is emptied (S3-P2-1).
const purgeRootsMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/files/recycle-bin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/files/recycle-bin")>()),
  listRecycleBinRootsForPurge: purgeRootsMock,
}));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  tryAcquireAdvisoryLock: operationLockMock,
}));
// The subtree lock of an operation (S3-P2-2), stood in for by the lock mock the cases below already steer:
// one that answers null is an operation still running on the same paths.
vi.mock("@/lib/storage/operation-lock", () => ({
  STORAGE_OPERATION_WAIT_MS: 8_000,
  lockStorageOperation: (nodeId: string) => operationLockMock("storage-file-operation", nodeId),
}));
// The user's language as the cookie says it; "zh" is what the real lookup answers outside a request.
const getServerLocaleMock = vi.hoisted(() => vi.fn(async (): Promise<"zh" | "en"> => "zh"));
vi.mock("@/lib/i18n/server-locale-cookie", () => ({ getServerLocale: getServerLocaleMock }));

/** LOCAL driver paths resolve through node:path — build expectations natively. */
const localPath = (...segments: string[]) => path.resolve("/srv/storage", ...segments);

const {
  requirePermissionMock,
  prismaMock,
  createFileEntryMock,
  restoreFileEntryMock,
  createRemoteDirectoryMock,
  deleteRemoteFileMock,
  renameRemoteFileMock,
  mkdirMock,
  rmdirMock,
  lstatMock,
  rmMock,
  unlinkMock,
  renameExclusiveMock,
} = vi.hoisted(() => {
  const prismaMock: any = {
    fileEntry: {
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    storageNode: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    shareLink: {
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // permanentDeleteFileEntryAction purges version blobs before the cascade;
    // default to no versions so the purge is a no-op unless a test opts in.
    fileVersion: {
      findMany: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue({}),
    },
  };
  // Support both Prisma transaction forms: the array form ($transaction([...]))
  // and the interactive/callback form ($transaction(async (tx) => ...)). The
  // callback receives the same mock as the tx client (single in-memory store).
  prismaMock.$executeRaw = vi.fn().mockResolvedValue(1);
  prismaMock.$transaction = vi.fn(
    async (
      arg: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>),
    ) => (typeof arg === "function" ? arg(prismaMock) : Promise.all(arg)),
  );
  return {
  requirePermissionMock: vi.fn().mockResolvedValue({
    userId: "user-1",
    username: "alice",
    roles: ["operator"],
    currentTeamId: "team-1",
    mustChangePassword: false,
  }),
  prismaMock,
  createFileEntryMock: vi.fn(),
  restoreFileEntryMock: vi.fn(),
  createRemoteDirectoryMock: vi.fn(),
  deleteRemoteFileMock: vi.fn(),
  renameRemoteFileMock: vi.fn(),
  mkdirMock: vi.fn(),
  rmdirMock: vi.fn().mockResolvedValue(undefined),
  lstatMock: vi.fn().mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOENT" })),
  rmMock: vi.fn().mockResolvedValue(undefined),
  unlinkMock: vi.fn(),
  renameExclusiveMock: vi.fn(),
  };
});

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/auth/authorization", () => ({
  requirePermission: requirePermissionMock,
  sessionHasPermission: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/storage/service", () => ({
  createFileEntry: createFileEntryMock,
  restoreFileEntry: restoreFileEntryMock,
  createStorageNode: vi.fn(),
  deleteStorageNode: vi.fn(),
  listStorageNodes: vi.fn(),
  updateLocalFileContent: vi.fn(),
  updateStorageNode: vi.fn(),
}));

vi.mock("@/lib/storage/access-control", async () => {
  const assertStorageAccess = vi.fn().mockResolvedValue({ allowed: true, storageNode: { id: "sn_team_alpha", userId: "u_1" } });
  const releaseStorageQuotaGuard = vi.fn(async (decision?: { releaseQuotaGuard?: () => Promise<void> }) => {
    await decision?.releaseQuotaGuard?.();
  });
  return {
    assertStorageAccess,
    lockStorageWriteAccess: vi.fn(async (input: { storageNodeId: string; relativePath: string; sourcePath?: string; withOperationLock?: boolean }) => {
      const decision = await assertStorageAccess(input);
      if (!decision?.allowed) return decision;
      let releaseOp: (() => Promise<void>) | null = null;
      if (input.withOperationLock) {
        const { tryAcquireAdvisoryLock, AdvisoryLockBusyError } = await import("@/lib/concurrency/advisory-lock");
        releaseOp = await tryAcquireAdvisoryLock("storage-file-operation", input.storageNodeId);
        if (!releaseOp) throw new AdvisoryLockBusyError("storage-file-operation", "held", null);
      }
      const releasePath = input.sourcePath !== undefined
        ? await lockPaths(input.storageNodeId, input.relativePath, input.sourcePath)
        : await lockPaths(input.storageNodeId, input.relativePath);
      return {
        ...decision,
        releaseQuotaGuard: async () => {
          try { await releasePath?.(); } finally {
            try { await releaseOp?.(); } finally { await decision.releaseQuotaGuard?.(); }
          }
        },
      };
    }),
    releaseStorageQuotaGuard,
  };
});

vi.mock("@/lib/server/service", () => ({
  listServerProfiles: vi.fn(),
}));

vi.mock("@/lib/ssh/client", () => ({
  // No symlinks on the mocked host: physical path == lexical path.
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  createRemoteDirectory: createRemoteDirectoryMock,
  deleteRemoteFile: deleteRemoteFileMock,
  listRemoteDirectory: vi.fn(async () => []),
  renameRemoteFile: renameRemoteFileMock,
  statRemoteEntry: vi.fn(async () => {
    throw Object.assign(new Error("no such file"), { code: 2 });
  }),
}));

vi.mock("@/lib/ssh/rename-exclusive", () => ({ renameLocalExclusive: renameExclusiveMock }));

vi.mock("@/lib/storage/local-identity", () => ({ localRootIdentity: async () => "local:root", localPathVersion: async () => "version" }));

vi.mock("node:fs/promises", () => ({
  mkdir: mkdirMock,
  rmdir: rmdirMock,
  rm: rmMock,
  unlink: unlinkMock,
  rename: vi.fn(),
  readdir: vi.fn(async () => []),
  lstat: lstatMock,
  default: {
    mkdir: mkdirMock,
    rm: rmMock,
    unlink: unlinkMock,
    rename: vi.fn(),
    readdir: vi.fn(async () => []),
    lstat: vi.fn(async () => {
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    }),
  },
}));

import {
  createFolderAction,
  deleteFileEntryAction,
  emptyRecycleBinAction,
  permanentDeleteFileEntryAction,
  renameFileEntryAction,
  restoreFileEntryAction,
} from "../actions";

const { assertStorageAccess } = await import("@/lib/storage/access-control");
const { storageAccessDeniedCopy } = await import("@/lib/storage/access-denied");

function folderForm(input: {
  storageNodeId?: string;
  currentPath?: string;
  folderName?: string;
}) {
  const formData = new FormData();
  if (input.storageNodeId !== undefined)
    formData.set("storageNodeId", input.storageNodeId);
  if (input.currentPath !== undefined)
    formData.set("currentPath", input.currentPath);
  if (input.folderName !== undefined)
    formData.set("folderName", input.folderName);
  return formData;
}

describe("createFolderAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requirePermissionMock.mockResolvedValue({
      userId: "user-1",
      username: "alice",
      roles: ["operator"],
      mustChangePassword: false,
    });
  });

  it("rejects unsafe current paths before DB lookups or filesystem writes", async () => {
    const result = await createFolderAction(
      null,
      folderForm({
        storageNodeId: "node-1",
        currentPath: "..",
        folderName: "docs",
      }),
    );

    expect(result.error).toMatch(/路径/) // in the language of the action: these tests run as a Chinese user;
    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findFirst).not.toHaveBeenCalled();
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("normalizes safe folder paths before checking existence and creating SFTP directories", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-1",
      name: "remote",
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root/",
      host: "203.0.113.10",
      port: 22,
      username: "deployer",
      serverId: "srv-1",
      server: {
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: "PRIVATE KEY" },
      },
    });
    createFileEntryMock.mockResolvedValueOnce({ id: "folder-1" });

    const result = await createFolderAction(
      null,
      folderForm({
        storageNodeId: "node-1",
        currentPath: "team\\alpha",
        folderName: "docs",
      }),
    );

    expect(result.success).toContain("/team/alpha/docs");
    expect(assertStorageAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node-1",
        relativePath: "team/alpha/docs",
        operation: "write",
        session: expect.objectContaining({ userId: "user-1" }),
      }),
    );
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ relativePath: "team/alpha/docs" }),
      }),
    );
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/root/team/alpha/docs",
        recursive: false,
      }),
    );
    expect(createFileEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "docs",
        relativePath: "team/alpha/docs",
      }),
    );
  });

  it("checks directory write ACL before inspecting path occupancy", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-1",
      name: "remote",
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root/",
      host: "203.0.113.10",
      port: 22,
      username: "deployer",
      serverId: "srv-1",
      server: {
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: "PRIVATE KEY" },
      },
    });
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({
      allowed: false,
      reason: "path_not_allowed",
    });

    const result = await createFolderAction(
      null,
      folderForm({
        storageNodeId: "node-1",
        currentPath: "secrets",
        folderName: "leak",
      }),
    );

    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
    expect(result).toEqual({ error: "请求路径无效或超出授权范围" });
    expect(assertStorageAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node-1",
        relativePath: "secrets/leak",
        operation: "write",
      }),
    );
    expect(createRemoteDirectoryMock).not.toHaveBeenCalled();
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(createFileEntryMock).not.toHaveBeenCalled();
  });

  it("rolls back a newly-created local folder when indexing fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-local",
      name: "local",
      driver: "LOCAL",
      basePath: "/srv/storage",
      host: null,
      port: null,
      username: null,
      server: null,
    });
    mkdirMock.mockResolvedValueOnce(undefined);
    lstatMock.mockResolvedValueOnce({ dev: 1, ino: 2 }).mockResolvedValueOnce({ dev: 1, ino: 2 });
    createFileEntryMock.mockRejectedValueOnce(new Error("Index write failed"));

    const result = await createFolderAction(
      null,
      folderForm({
        storageNodeId: "node-local",
        currentPath: "docs",
        folderName: "drafts",
      }),
    );

    expect(result).toEqual({ error: "Index write failed" });
    expect(mkdirMock).toHaveBeenCalledWith(localPath("docs/drafts"), {
      recursive: false,
    });
    expect(rmdirMock).toHaveBeenCalledWith(localPath("docs/drafts"));
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("preserves a newly-created SFTP folder when indexing fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node-sftp",
      name: "remote",
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root",
      host: null,
      port: null,
      username: null,
      serverId: "srv-1",
      server: {
        host: "203.0.113.10",
        port: 22,
        username: "root",
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: "PRIVATE KEY" },
      },
    });
    createRemoteDirectoryMock.mockResolvedValueOnce(undefined);
    createFileEntryMock.mockRejectedValueOnce(new Error("Index write failed"));

    const result = await createFolderAction(
      null,
      folderForm({
        storageNodeId: "node-sftp",
        currentPath: "team",
        folderName: "drafts",
      }),
    );

    expect(result).toEqual({ error: "Index write failed" });
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/root/team/drafts",
        recursive: false,
      }),
    );
    // SFTP emptiness cannot be confirmed cheaply, so compensation keeps the
    // directory rather than risk deleting concurrently written files.
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });
});

function entryForm(fileEntryId: string, extra?: Record<string, string>) {
  const formData = new FormData();
  formData.set("fileEntryId", fileEntryId);
  for (const [key, value] of Object.entries(extra ?? {}))
    formData.set(key, value);
  return formData;
}

function sftpEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "entry-1",
    name: "old.txt",
    entryType: "FILE",
    relativePath: "docs/old.txt",
    storageNodeId: "node-sftp",
    storageNode: {
      teamId: "team-1",
      driver: "SFTP",
      basePath: "/data/root",
      host: null,
      port: null,
      username: null,
      server: {
        host: "203.0.113.10",
        port: 22,
        username: "root",
        connectionType: "SSH_KEY",
        password: null,
        teamId: "team-1",
        sshKey: { teamId: "team-1", privateKey: "PRIVATE KEY" },
      },
    },
    ...overrides,
  };
}

describe("SFTP file entry actions", () => {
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

  it("soft-deletes the indexed SFTP entry without removing remote backing (recycle bin)", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry()).mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "entry-1" });

    const result = await deleteFileEntryAction(null, entryForm("entry-1"));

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

    await deleteFileEntryAction(null, entryForm("entry-1"));

    expect(prismaMock.shareLink.updateMany).toHaveBeenCalledWith({
    where: { id: { in: ["share-file", "share-parent"] }, revokedAt: null },
    data: { revokedAt: expect.any(Date) },
    });
  });

  it("does not delete the backing file when recycle-bin indexing fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry()).mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.update.mockRejectedValueOnce(new Error("database unavailable"));

    const result = await deleteFileEntryAction(null, entryForm("entry-1"));

    expect(result).toEqual({ error: "database unavailable" });
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });

  it("restores through the storage service so physical existence is checked", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    restoreFileEntryMock.mockResolvedValueOnce({ id: "entry-1" });

    const result = await restoreFileEntryAction(null, entryForm("entry-1", { deleteBatchId: "batch" }));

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

    const result = await emptyRecycleBinAction(null, form);

    expect(result).toMatchObject({ deleted: 1, failed: 1, cursor: null });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(/^held.txt: /);
    expect(purgeRootsMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1" }), { nodeId: "node-sftp", after: null, take: 41 });
    expect(prismaMock.fileEntry.delete).toHaveBeenCalledWith({ where: { id: "entry-1", isDeleted: true, deleteBatchId: "batch" } });
    // Each purge takes the lock of its own subtree, not of the node.
    expect(operationLockMock).toHaveBeenCalledTimes(1);
  });

  it("empties a long recycle bin in rounds, continuing past what failed (S3-P2-1)", async () => {
    // Forty-one roots: a full round of forty, and one more that says there is another round.
    purgeRootsMock.mockResolvedValueOnce(Array.from({ length: 41 }, (_, index) => ({
      id: `entry-${index}`, name: `file-${index}`, deleteBatchId: `batch-${index}`, updatedAt: new Date(index), depth: 2,
    })));
    const first = await emptyRecycleBinAction(null, new FormData());
    expect(first).toMatchObject({ deleted: 0, failed: 40, cursor: "2:entry-39" });
    // No more than twenty reasons travel back, however many failed.
    expect(first.failures).toHaveLength(20);

    purgeRootsMock.mockResolvedValueOnce([]);
    const next = new FormData();
    next.set("cursor", first.cursor!);
    expect(await emptyRecycleBinAction(null, next)).toEqual({ deleted: 0, failed: 0, failures: [], cursor: null });
    expect(purgeRootsMock).toHaveBeenLastCalledWith(expect.anything(), { nodeId: undefined, after: { depth: 2, id: "entry-39" }, take: 41 });
    // A node id of another shape never reaches the query.
    const forged = new FormData();
    forged.set("storageNodeId", "x' OR 1=1 --");
    expect((await emptyRecycleBinAction(null, forged)).error).toBeTruthy();
    expect(purgeRootsMock).toHaveBeenCalledTimes(2);
  });

  it("cleans up the remote SFTP directory before removing directory index rows", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(
      sftpEntry({
        name: "docs",
        entryType: "DIRECTORY",
        relativePath: "docs",
      }),
    );
    prismaMock.fileEntry.deleteMany.mockResolvedValueOnce({ count: 2 });
    prismaMock.fileEntry.delete.mockResolvedValueOnce({ id: "entry-1" });

    const result = await permanentDeleteFileEntryAction(
      null,
      entryForm("entry-1", { deleteBatchId: "batch" }),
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
      where: { id: "entry-1", isDeleted: true, deleteBatchId: "batch" },
    });
  });

  it("clears a legacy batchless tombstone only at its displayed row version", async () => {
    const updatedAt = new Date("2026-01-01T12:00:00Z");
    const form = entryForm("entry-1", { deletedAt: updatedAt.toISOString() });
    const identity = { id: "entry-1", isDeleted: true, deleteBatchId: null, updatedAt };
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    expect((await permanentDeleteFileEntryAction(null, form)).error).toBeTruthy();
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp" }).mockResolvedValueOnce(sftpEntry());
    deleteRemoteFileMock.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 2 }));
    expect((await permanentDeleteFileEntryAction(null, form)).success).toBeTruthy();
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining(identity) }));
    expect(prismaMock.fileEntry.delete).toHaveBeenCalledWith({ where: identity });
  });

  it("permanent SFTP delete tolerates an already-missing remote file and still removes the recycle-bin row", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    deleteRemoteFileMock.mockRejectedValueOnce(
      Object.assign(new Error("No such file"), { code: "ENOENT" }),
    );
    prismaMock.fileEntry.delete.mockResolvedValueOnce({ id: "entry-1" });

    const result = await permanentDeleteFileEntryAction(
      null,
      entryForm("entry-1", { deleteBatchId: "batch" }),
    );

    expect(result.success).toMatch(/old\.txt/);
    expect(deleteRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/root/docs/old.txt",
        isDirectory: false,
      }),
    );
    expect(prismaMock.fileEntry.delete).toHaveBeenCalledWith({
      where: { id: "entry-1", isDeleted: true, deleteBatchId: "batch" },
    });
  });

  it("loads the node's WebDAV connection for permanent delete and rename", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp" });
    // The projection lacked webdavConfigEncrypted: on a WebDAV node the
    // backend failed reading its configuration and nothing was deleted.
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    await permanentDeleteFileEntryAction(null, entryForm("entry-1", { deleteBatchId: "batch" }));
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    const rename = new FormData();
    rename.set("fileEntryId", "entry-1");
    rename.set("newName", "renamed.txt");
    await renameFileEntryAction(null, rename);
    for (const call of prismaMock.fileEntry.findFirst.mock.calls.slice(-2)) {
      expect(call[0].select.storageNode.select).toMatchObject({ id: true, driver: true, webdavConfigEncrypted: true });
    }
  });

  it("keeps the recycle-bin row when permanent backing deletion fails", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ storageNodeId: "node-sftp" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    deleteRemoteFileMock.mockRejectedValueOnce(new Error("permission denied"));

    const result = await permanentDeleteFileEntryAction(null, entryForm("entry-1", { deleteBatchId: "batch" }));

    expect(result).toEqual({ error: "permission denied" });
    expect(prismaMock.fileEntry.delete).not.toHaveBeenCalled();
    expect(prismaMock.shareLink.updateMany).not.toHaveBeenCalled();
  });

  it("renames the remote SFTP file before updating indexed paths", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry());
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "entry-1" });

    const result = await renameFileEntryAction(
      null,
      entryForm("entry-1", { newName: "new.txt" }),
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

    const result = await renameFileEntryAction(null, entryForm("entry-1", { newName: "new.txt" }));

    expect(result.success).toContain("new.txt");
    expect(prismaMock.shareLink.update).toHaveBeenCalledWith({ where: { id: "share-1" }, data: { path: "docs/new.txt" } });
  });

  it("refuses a directory rename into a limited prefix when the remote inventory cannot be verified", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(sftpEntry({ name: "old", relativePath: "old", entryType: "DIRECTORY", size: null }));
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: true }).mockImplementationOnce(async input => {
      await input.measureMove!();
      return { allowed: true };
    });
    const result = await renameFileEntryAction(null, entryForm("entry-1", { newName: "limited" }));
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

    const result = await renameFileEntryAction(
      null,
      entryForm("entry-1", { newName: "docs-renamed" }),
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

    const result = await renameFileEntryAction(
      null,
      entryForm("entry-1", { newName: "new.txt" }),
    );

    expect(result).toEqual({ error: "没有此存储节点或路径的访问授权" });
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

    const result = await renameFileEntryAction(
      null,
      entryForm("entry-1", { newName: "new.txt" }),
    );

    expect(result).toEqual({ error: "没有此存储节点或路径的访问授权" });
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

    const result = await deleteFileEntryAction(null, entryForm("local-file"));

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

    const result = await renameFileEntryAction(
      null,
      entryForm("local-file", { newName: "new.txt" }),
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

    expect((await renameFileEntryAction(null, entryForm("entry-1", { newName: "new.txt" }))).error).toBeTruthy();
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

    const result = await renameFileEntryAction(null, entryForm("entry-1", { newName: "new.txt" }));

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

    expect((await renameFileEntryAction(null, entryForm("entry-1", { newName: "new.txt" }))).error).toBeTruthy();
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

    const result = await renameFileEntryAction(null, entryForm("local-file", { newName: "new.txt" }));

    expect(result.error).toBe("索引重命名失败，且磁盘回滚也失败：文件索引写入失败；回滚：EACCES: permission denied, rename。请人工核对该目录。");
  });

  it("rejects rename names that normalizeStorageEntryName would block (.. / . / controls)", async () => {
    const result = await renameFileEntryAction(
      null,
      entryForm("entry-1", { newName: ".." }),
    );

    expect(result.error).toBeTruthy();
    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(renameExclusiveMock).not.toHaveBeenCalled();
  });
});

describe("the language of a server action's messages", () => {
  // A server action runs outside withApiRoute, where the backend copy had no request to read a language from:
  // apiCopy() answered in English and the service-layer t() in Chinese, whatever the page's language was.
  beforeEach(() => {
    vi.clearAllMocks();
    requirePermissionMock.mockResolvedValue({ userId: "user-1", username: "alice", roles: ["operator"], mustChangePassword: false });
    vi.mocked(assertStorageAccess).mockResolvedValue({ allowed: true });
    prismaMock.fileEntry.findFirst.mockResolvedValue(sftpEntry());
  });

  it("tells a Chinese user in Chinese that the node is busy", async () => {
    const { tryAcquireAdvisoryLock } = await import("@/lib/concurrency/advisory-lock");
    vi.mocked(tryAcquireAdvisoryLock).mockResolvedValueOnce(null);
    getServerLocaleMock.mockResolvedValue("zh");

    expect(await restoreFileEntryAction(null, entryForm("entry-1", { deleteBatchId: "batch" }))).toEqual({ error: "该存储节点正在执行其他文件操作" });
  });

  it("tells an English user in English why access is refused, and that a name is not allowed", async () => {
    getServerLocaleMock.mockResolvedValue("en");
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({ allowed: false, reason: "no_access" });

    expect(await restoreFileEntryAction(null, entryForm("entry-1", { deleteBatchId: "batch" }))).toEqual({ error: "No access authorization for this storage node or path" });
    expect(await renameFileEntryAction(null, entryForm("entry-1", { newName: "a/b" }))).toEqual({ error: "Name must not contain path separators" });
  });

  it("keeps the two languages apart between concurrent actions", async () => {
    const { tryAcquireAdvisoryLock } = await import("@/lib/concurrency/advisory-lock");
    vi.mocked(tryAcquireAdvisoryLock).mockResolvedValue(null);
    getServerLocaleMock.mockResolvedValueOnce("en").mockResolvedValueOnce("zh");

    const [english, chinese] = await Promise.all([
      restoreFileEntryAction(null, entryForm("entry-1", { deleteBatchId: "batch" })),
      restoreFileEntryAction(null, entryForm("entry-1", { deleteBatchId: "batch" })),
    ]);

    expect(english).toEqual({ error: "Another operation is active on this storage node" });
    expect(chinese).toEqual({ error: "该存储节点正在执行其他文件操作" });
    vi.mocked(tryAcquireAdvisoryLock).mockResolvedValue(async () => undefined);
  });
});
