import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireApiSessionMock,
  sessionHasPermissionMock,
  assertStorageAccessMock,
  prismaMock,
  deleteRemoteFileMock,
  createRemoteDirectoryMock,
  renameRemoteFileMock,
  readRemoteFileMock,
  writeRemoteFileMock,
  statRemoteEntryMock,
  releaseQuotaGuardMock,
  resolveRemoteRealPathMock,
} = vi.hoisted(() => ({
  releaseQuotaGuardMock: vi.fn(async (decision?: { releaseQuotaGuard?: () => Promise<void> }) => {
    await decision?.releaseQuotaGuard?.();
  }),
  resolveRemoteRealPathMock: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  requireApiSessionMock: vi.fn(),
  sessionHasPermissionMock: vi.fn(() => true),
  assertStorageAccessMock: vi.fn<
    (_input?: unknown) => Promise<{ allowed: boolean; reason?: string; releaseQuotaGuard?: () => Promise<void> }>
  >(() => Promise.resolve({ allowed: true })),
  prismaMock: {
    storageNode: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    fileEntry: {
      create: vi.fn(),
      deleteMany: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    shareLink: {
      findMany: vi.fn(async (): Promise<Array<{ id: string; path: string }>> => []),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    $transaction: vi.fn(),
  },
  deleteRemoteFileMock: vi.fn(),
  createRemoteDirectoryMock: vi.fn(),
  renameRemoteFileMock: vi.fn(),
  readRemoteFileMock: vi.fn(),
  writeRemoteFileMock: vi.fn(),
  statRemoteEntryMock: vi.fn(),
}));

vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: requireApiSessionMock,

  isSessionPayload: (value: unknown) => Boolean(value),
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: sessionHasPermissionMock,
}));

const { snapshotMock } = vi.hoisted(() => ({ snapshotMock: vi.fn(async () => null) }));
vi.mock("@/lib/storage/file-versions", () => ({ snapshotFileVersionBeforeOverwrite: snapshotMock }));
const { fileLockMock, fileUnlockMock } = vi.hoisted(() => {
  const fileUnlockMock = vi.fn(async () => undefined);
  return { fileUnlockMock, fileLockMock: vi.fn(async (_nodeId?: string, _dest?: string, _source?: string) => fileUnlockMock) };
});
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: vi.fn(async () => async () => {}) }));
vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: fileLockMock }));
vi.mock("@/lib/storage/mutation-lock", () => ({
  lockStorageWrite: vi.fn(async (nodeId: string, destination: string, options?: { sourcePath?: string }) => {
    const release = options?.sourcePath !== undefined
      ? await fileLockMock(nodeId, destination, options.sourcePath)
      : await fileLockMock(nodeId, destination);
    return { nodeId, hasQuotaLock: false, release };
  }),
}));

vi.mock("@/lib/http/rate-limit-presets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/http/rate-limit-presets")>()),
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0, remaining: 29 })),
}));

vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  lockStorageWriteAccess: vi.fn(async (input: { storageNodeId: string; relativePath: string; sourcePath?: string }) => {
    const decision = await assertStorageAccessMock(input);
    if (!decision?.allowed) return decision;
    const releasePath = input.sourcePath !== undefined
      ? await fileLockMock(input.storageNodeId, input.relativePath, input.sourcePath)
      : await fileLockMock(input.storageNodeId, input.relativePath);
    if (!decision.releaseQuotaGuard) {
      return Object.assign(decision, { releaseQuotaGuard: releasePath });
    }
    const prior = decision.releaseQuotaGuard;
    return Object.assign(decision, {
      releaseQuotaGuard: async () => {
        try { await releasePath?.(); } finally { await prior(); }
      },
    });
  }),
  releaseStorageQuotaGuard: releaseQuotaGuardMock,
  getStorageAccessCapabilityKey: (target: { storageNodeId: string; relativePath: string }) =>
    `${target.storageNodeId}:${target.relativePath}`,
  getStorageAccessCapabilities: vi.fn(
    async ({ targets }: { targets: Array<{ storageNodeId: string; relativePath: string }> }) =>
      new Map(
        targets.map((target) => [
          `${target.storageNodeId}:${target.relativePath}`,
          { canRead: true, canWrite: true, canDelete: true },
        ]),
      ),
  ),
}));

vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  prisma: prismaMock,
}));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: (value: string) => `decrypted-password:${value}`,
  decryptSshPrivateKey: (value: string) => `decrypted:${value}`,
}));

vi.mock("@/lib/ssh/client", async () => ({
  usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly,
  resolveRemoteRealPath: resolveRemoteRealPathMock,
  createRemoteDirectory: createRemoteDirectoryMock,
  deleteRemoteFile: deleteRemoteFileMock,
  renameRemoteFile: renameRemoteFileMock,
  readRemoteFile: readRemoteFileMock,
  writeRemoteFile: writeRemoteFileMock,
  statRemoteEntry: statRemoteEntryMock,
}));

import { POST } from "../route";

// The index rewrite of a rename runs in one transaction; the test client is its own transaction client.
beforeEach(() => {
  prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => unknown) => callback(prismaMock));
});

function request(body: unknown) {
  return new Request("https://example.com/api/storage/sftp-ops", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

function mockSftpNode(agentOnly = false) {
  statRemoteEntryMock.mockImplementation(async ({ remotePath }) => {
    if (remotePath === "/data/files/allowed/a.txt") return { type: "file", size: 2, modifyTime: 1000 };
    if (remotePath === "/data/files/allowed" || remotePath === "/data/files/a") return { type: "directory", size: 0, modifyTime: 1000 };
    throw Object.assign(new Error("missing"), { code: 2 });
  });
  const node = {
    teamId: null,
    id: "node_1",
    name: "remote",
    driver: "SFTP",
    basePath: "/data/files",
    host: null,
    port: null,
    username: null,
    serverId: "srv_1",
    server: {
      teamId: null,
      id: "srv_1",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      connectionType: "SSH_KEY",
      password: null,
      managementMode: agentOnly ? "AGENT" : "DIRECT",
      operatingSystem: "LINUX",
      sshKey: agentOnly ? null : { teamId: null, privateKey: "PRIVATE KEY" },
    },
  };
  prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
  prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
}

const session = {
  userId: "u_1",
  username: "alice",
  roles: ["admin"],
  currentTeamId: null,
};

describe("/api/storage/sftp-ops", () => {
  it("keeps the previous body of an indexed file as a version before an editor save", async () => {
    // The editor saves SFTP files through this action; unlike the LOCAL
    // editor it left no version, so an online edit could not be undone.
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({ userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "entry_1", isDeleted: false });
    statRemoteEntryMock.mockResolvedValue({ size: 2, type: "file", modifyTime: 9_000, accessTime: 0, mode: 0 });
    readRemoteFileMock.mockResolvedValueOnce(Buffer.from("v1"));

    const response = await POST(request({ action: "write", nodeId: "node_1", path: "notes.txt", content: "v2" }));

    expect(response.status).toBe(200);
    expect(snapshotMock).toHaveBeenCalledWith(expect.objectContaining({ fileEntryId: "entry_1", reason: "EDIT", userId: "u_1" }));
    expect(snapshotMock.mock.invocationCallOrder[0]).toBeLessThan(writeRemoteFileMock.mock.invocationCallOrder[0]!);
    // Check, snapshot and write run under the file's overwrite lock, which
    // version restore and the LOCAL editor take too: two saves that both
    // passed the mtime check left the first in neither file nor history.
    expect(fileLockMock).toHaveBeenCalledWith("node_1", "notes.txt");
    expect(fileLockMock.mock.invocationCallOrder[0]).toBeLessThan(statRemoteEntryMock.mock.invocationCallOrder[0]!);
    expect(fileUnlockMock.mock.invocationCallOrder[0]).toBeGreaterThan(writeRemoteFileMock.mock.invocationCallOrder[0]!);
  });

  it("allows writing a new file under a nested directory so users can create files from the file manager", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    statRemoteEntryMock.mockRejectedValueOnce(Object.assign(new Error("No such file"), { code: 2 }));

    const response = await POST(
      request({
        action: "write",
        nodeId: "node_1",
        path: "new-folder/hello.txt",
        content: "hello",
      }),
    );

    expect(response.status).toBe(200);
    expect(assertStorageAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node_1",
        relativePath: "new-folder/hello.txt",
        operation: "write",
        writeBytes: 5,
      }),
    );
    expect(writeRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/files/new-folder/hello.txt",
        content: Buffer.from("hello", "utf8"),
      }),
    );
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/files/new-folder",
        recursive: true,
      }),
    );
    expect(prismaMock.fileEntry.create).toHaveBeenCalledWith({
      select: { id: true, updatedAt: true },
      data: expect.objectContaining({
        storageNodeId: "node_1",
        name: "hello.txt",
        entryType: "FILE",
        relativePath: "new-folder/hello.txt",
        size: BigInt(5),
      }),
    });
  });

  it.each([false, true])("preserves remote bytes after failed indexing regardless of prior occupancy (%s)", async (existed) => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    if (existed) statRemoteEntryMock.mockResolvedValueOnce({ type: "file", size: 14, modifyTime: 1000 });
    else statRemoteEntryMock.mockRejectedValueOnce(Object.assign(new Error("No such file"), { code: 2 }));
    prismaMock.fileEntry.create.mockRejectedValueOnce(new Error("db unavailable"));

    const response = await POST(
      request({
        action: "write",
        nodeId: "node_1",
        path: "new-folder/hello.txt",
        content: "hello",
      }),
    );

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Remote file operation failed"),
    });
    expect(fileLockMock.mock.invocationCallOrder[0]).toBeLessThan(statRemoteEntryMock.mock.invocationCallOrder[0]!);
    expect(writeRemoteFileMock).not.toHaveBeenCalled();
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });

  it("preserves the new index and reports uncertainty when an existing remote file disappears during write", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce(session);
    mockSftpNode();
    const previous = {
      id: "old-row", name: "notes.txt", entryType: "FILE", isDeleted: false,
      size: BigInt(3), mimeType: "text/plain", checksumSha256: "prior", updatedAt: new Date(1),
    };
    const writtenAt = new Date(2);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(previous);
    statRemoteEntryMock.mockResolvedValueOnce({ type: "file", size: 3, modifyTime: 1000 });
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: previous.id, updatedAt: writtenAt });
    writeRemoteFileMock.mockRejectedValueOnce(new Error("write denied"));

    const response = await POST(request({ action: "write", nodeId: "node_1", path: "notes.txt", content: "replacement" }));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "FILE_OPERATION_UNCERTAIN" });
    expect(prismaMock.fileEntry.update.mock.invocationCallOrder[0]).toBeLessThan(writeRemoteFileMock.mock.invocationCallOrder[0]!);
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

  it("rejects an invalid index path before an SFTP write or index change", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce(session);
    mockSftpNode();
    const response = await POST(request({ action: "write", nodeId: "node_1", path: "p/" + "a".repeat(256), content: "new" }));
    expect(response.status).toBe(400);
    expect(writeRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
  });

  it("blocks a direct directory delete when it contains an independently recycled file", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce(session);
    mockSftpNode();
    prismaMock.fileEntry.findFirst
      .mockResolvedValueOnce({ entryType: "DIRECTORY" })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ relativePath: "dir_1/old.txt" });
    const response = await POST(request({ action: "delete", nodeId: "node_1", path: "dir_1", isDirectory: false }));
    expect(response.status).toBe(409);
    expect(prismaMock.fileEntry.findFirst).toHaveBeenLastCalledWith({
      where: { storageNodeId: "node_1", relativePath: { startsWith: "dir\\_1/" }, isDeleted: true },
      select: { relativePath: true },
    });
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

  it.each(["write", "rename"])("rejects %s into a recycled directory before changing the backing file or index", async (action) => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce(session);
    mockSftpNode();
    const target = "trashed/notes.txt";
    prismaMock.fileEntry.findFirst.mockImplementation(async ({ where }) => {
      return where.isDeleted && where.relativePath.in.includes("trashed") ? { id: "trashed-folder" } : null;
    });
    const response = await POST(request({
      action, nodeId: "node_1", path: action === "write" ? target : "live.txt", newPath: target, content: "v2",
    }));
    expect(response.status).toBe(409);
    expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
    expect(writeRemoteFileMock).not.toHaveBeenCalled();
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(fileUnlockMock).toHaveBeenCalled();
    prismaMock.fileEntry.findFirst.mockReset();
  });

  it("refuses to update a previously live index row recycled during an SFTP write", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce(session);
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "fe_1", isDeleted: false });
    statRemoteEntryMock.mockResolvedValueOnce({ size: 2, modifyTime: 1000 });
    readRemoteFileMock.mockResolvedValueOnce(Buffer.from("v1"));
    prismaMock.fileEntry.update.mockImplementationOnce(async ({ where }) => {
      if (where.isDeleted === false) throw Object.assign(new Error("no longer live"), { code: "P2025" });
      return { id: "fe_1" };
    });
    const response = await POST(request({ nodeId: "node_1", action: "write", path: "notes.txt", content: "v2" }));
    expect(response.status).toBe(409);
    expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });

  it("checks storage access for both source and destination before rename", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();

    const response = await POST(
      request({
        action: "rename",
        nodeId: "node_1",
        path: "allowed/a.txt",
        newPath: "allowed/b.txt",
      }),
    );

    expect(response.status).toBe(200);
    expect(assertStorageAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node_1",
        relativePath: "allowed/a.txt",
        operation: "write",
      }),
    );
    expect(assertStorageAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node_1",
        relativePath: "allowed/b.txt",
        operation: "write",
      }),
    );
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/files/allowed",
        recursive: true,
      }),
    );
    expect(renameRemoteFileMock).toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", relativePath: "allowed/a.txt" },
      data: { relativePath: "allowed/b.txt", name: "b.txt" },
    });
  });

  it("creates the destination directory before renaming a SFTP file into a nested new path", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();

    const response = await POST(
      request({
        action: "rename",
        nodeId: "node_1",
        path: "allowed/a.txt",
        newPath: "nested/path/b.txt",
      }),
    );

    expect(response.status).toBe(200);
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/files/nested/path",
        recursive: true,
      }),
    );
    expect(renameRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        oldPath: "/data/files/allowed/a.txt",
        newPath: "/data/files/nested/path/b.txt",
      }),
    );
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", relativePath: "allowed/a.txt" },
      data: { relativePath: "nested/path/b.txt", name: "b.txt" },
    });
  });

  it("rejects indexed oversized SFTP reads before downloading the remote file into memory", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      size: BigInt(1024 * 1024 + 1),
    });

    const response = await POST(
      request({
        action: "read",
        nodeId: "node_1",
        path: "large.log",
      }),
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("File exceeds 1 MB"),
      maxInlineBytes: 1024 * 1024,
    });
    expect(readRemoteFileMock).not.toHaveBeenCalled();
  });

  it("reads SFTP content through fs-backend (readRemoteFile) for text files", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      size: BigInt(5),
    });
    readRemoteFileMock.mockResolvedValueOnce(Buffer.from("hello"));
    statRemoteEntryMock.mockResolvedValueOnce({ size: 5, modifyTime: 1000 }).mockResolvedValueOnce({ size: 5, modifyTime: 1000 });

    const response = await POST(
      request({
        action: "read",
        nodeId: "node_1",
        path: "notes.txt",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      content: "hello",
      encoding: "text",
      size: 5,
    });
    expect(readRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/files/notes.txt",
      }),
    );
  });

  it("rejects oversized SFTP reads after download when the index has no size", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    readRemoteFileMock.mockResolvedValueOnce(Buffer.alloc(1024 * 1024 + 1));

    const response = await POST(
      request({
        action: "read",
        nodeId: "node_1",
        path: "large.log",
      }),
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("File exceeds 1 MB"),
      size: 1024 * 1024 + 1,
    });
  });

  it("keeps the remote bytes when moving an indexed file into the recycle bin", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();

    prismaMock.fileEntry.updateMany.mockResolvedValueOnce({ count: 1 });

    const response = await POST(
      request({
        action: "delete",
        nodeId: "node_1",
        path: "old/file.txt",
      }),
    );

    expect(response.status).toBe(200);
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ physicalDeleted: false, indexDeleted: true });
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", relativePath: "old/file.txt", isDeleted: false },
      data: { isDeleted: true, deleteBatchId: expect.any(String) },
    });
  });

  it("keeps the remote directory when any descendant is indexed", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ entryType: "DIRECTORY" });
    prismaMock.fileEntry.count.mockResolvedValueOnce(3);
    prismaMock.fileEntry.updateMany.mockResolvedValueOnce({ count: 3 });

    const response = await POST(
      request({
        action: "delete",
        nodeId: "node_1",
        path: "old-folder",
        isDirectory: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node_1", isDeleted: false,
        OR: [
          { relativePath: "old-folder" },
          { relativePath: { startsWith: "old-folder/" } },
        ],
      },
      data: { isDeleted: true, deleteBatchId: expect.any(String) },
    });
  });

  it("moves the live shares of a renamed SFTP directory with it", async () => {
    // Left at the old path, a share broke, and served whatever was later
    // created there.
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({ userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ entryType: "DIRECTORY" });
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([]);
    prismaMock.shareLink.findMany.mockResolvedValueOnce([
      { id: "s_dir", path: "allowed" },
      { id: "s_file", path: "allowed/nested/b.txt" },
    ]);

    const response = await POST(request({ action: "rename", nodeId: "node_1", path: "allowed", newPath: "renamed", isDirectory: true }));

    expect(response.status).toBe(200);
    expect(prismaMock.shareLink.update).toHaveBeenCalledWith({ where: { id: "s_dir" }, data: { path: "renamed" } });
    expect(prismaMock.shareLink.update).toHaveBeenCalledWith({ where: { id: "s_file" }, data: { path: "renamed/nested/b.txt" } });
  });

  it.each([true, false])("renames a SFTP directory and rewrites indexed descendants with a root index: %s", async (indexed) => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode(!indexed);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(indexed ? { entryType: "DIRECTORY" } : null);
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([
      { id: "child-1", relativePath: "allowed/a.txt" },
      { id: "child-2", relativePath: "allowed/nested/b.txt" },
    ]);

    const response = await POST(
      request({
        action: "rename",
        nodeId: "node_1",
        path: "allowed",
        newPath: "renamed",
        ...(indexed ? { isDirectory: true } : {}),
      }),
    );

    expect(response.status).toBe(200);
    expect(renameRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        oldPath: "/data/files/allowed",
        newPath: "/data/files/renamed",
        ...(!indexed && { agentServerId: "srv_1", noReplace: true }),
      }),
    );
    expect(prismaMock.fileEntry.findMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node_1",
        relativePath: { startsWith: "allowed/" },
      },
      select: { id: true, relativePath: true },
      take: 10_001,
    });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith({
      where: { id: "child-1" },
      data: { relativePath: "renamed/a.txt" },
    });
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith({
      where: { id: "child-2" },
      data: { relativePath: "renamed/nested/b.txt" },
    });
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", relativePath: "allowed" },
      data: { relativePath: "renamed", name: "renamed" },
    });
  });

  it("moves recycle-bin descendants with the directory, since their bytes moved with it", async () => {
    // Left at the old prefix, a trashed file came back under the new name and "delete permanently" removed nothing.
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ entryType: "DIRECTORY" });
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([
      { id: "child-live", relativePath: "allowed/live.txt" },
      { id: "child-trash", relativePath: "allowed/secret.txt" },
    ]);

    const response = await POST(
      request({
        action: "rename",
        nodeId: "node_1",
        path: "allowed",
        newPath: "renamed",
        isDirectory: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(prismaMock.fileEntry.findMany.mock.calls[0]![0].where).not.toHaveProperty("isDeleted");
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith({
      where: { id: "child-trash" },
      data: { relativePath: "renamed/secret.txt" },
    });
    // Only the path changes: a binned row stays in the bin.
    expect(prismaMock.fileEntry.update.mock.calls.every(([args]) => !("isDeleted" in (args as { data: object }).data))).toBe(true);
  });

  it("refuses to rename onto a path the index already holds, before touching the index", async () => {
    // The rollback after the failed physical rename used to move the destination's own rows back as well.
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({ userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null });
    mockSftpNode();
    prismaMock.fileEntry.findFirst
      .mockResolvedValueOnce({ entryType: "DIRECTORY" })
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "existing-b" });

    const response = await POST(request({ action: "rename", nodeId: "node_1", path: "a", newPath: "b", isDirectory: true }));

    expect(response.status).toBe(409);
    expect(prismaMock.fileEntry.findFirst.mock.calls.at(-1)![0].where.OR).toEqual([
      { relativePath: "b" },
      { relativePath: { startsWith: "b/" } },
    ]);
    expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
  });

  it("rejects rename when destination path is outside the user's storage grant", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    assertStorageAccessMock
      .mockResolvedValueOnce({ allowed: true })
      // The decision carries a code; the answer says it in words (it used to be the code itself).
      .mockResolvedValueOnce({ allowed: false, reason: "path_not_allowed" } as {
        allowed: boolean;
        reason?: string;
      });

    const response = await POST(
      request({
        action: "rename",
        nodeId: "node_1",
        path: "allowed/a.txt",
        newPath: "private/b.txt",
      }),
    );

    expect(response.status).toBe(403);
    const body = await response.json() as { error: string };
    expect(["请求路径无效或超出授权范围", "The requested path is invalid or outside the granted scope"]).toContain(body.error);
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
  });

  it("ignores client isDirectory=true when index says FILE on delete", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ entryType: "FILE" });

    prismaMock.fileEntry.updateMany.mockResolvedValueOnce({ count: 1 });

    const response = await POST(
      request({
        action: "delete",
        nodeId: "node_1",
        path: "old/file.txt",
        isDirectory: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", relativePath: "old/file.txt", isDeleted: false },
      data: { isDeleted: true, deleteBatchId: expect.any(String) },
    });
  });

  it("fails closed when directory rename would exceed child rewrite limit", async () => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValueOnce({
      userId: "u_1",
      username: "alice",
      roles: ["admin"],
      currentTeamId: null,
    });
    mockSftpNode();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ entryType: "DIRECTORY" });
    prismaMock.fileEntry.findMany.mockResolvedValueOnce(
      Array.from({ length: 10_001 }, (_, i) => ({
        id: `child-${i}`,
        relativePath: `allowed/f-${i}.txt`,
      })),
    );

    const response = await POST(
      request({
        action: "rename",
        nodeId: "node_1",
        path: "allowed",
        newPath: "renamed",
        isDirectory: true,
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("too many indexed children"),
    });
    expect(renameRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
  });

  describe("write optimistic lock", () => {
    /**
     * The LOCAL editable route (`PUT /api/files/editable/[id]`) has always
     * refused a write whose `expectedLastModifiedMs` no longer matches the file
     * on disk. This path had no equivalent, so two people editing the same
     * remote file produced a silent lost update: whoever saved second overwrote
     * the other's work from a stale read, with no version snapshot taken.
     */
    it("refuses the write when the remote file changed since load", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
      statRemoteEntryMock.mockResolvedValue({ size: 20, type: "file", modifyTime: 9_000, accessTime: 0, mode: 0 });
      readRemoteFileMock.mockResolvedValueOnce(Buffer.from("changed by someone else"));
      const { createHash } = await import("node:crypto");

      const response = await POST(
        request({
          nodeId: "node_1",
          action: "write",
          path: "notes.txt",
          content: "my edit",
          expectedContentVersion: createHash("sha256").update("what the editor loaded").digest("hex"),
        }),
      );

      expect(response.status).toBe(409);
      // Critically: the remote file must not have been touched.
      expect(writeRemoteFileMock).not.toHaveBeenCalled();
    });

    it("refuses to write over a file that is in the recycle bin", async () => {
      // Its bytes are what a restore brings back; the other upload paths refuse this too.
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "fe_trash", isDeleted: true });

      const response = await POST(request({ nodeId: "node_1", action: "write", path: "notes.txt", content: "new" }));

      expect(response.status).toBe(409);
      expect(writeRemoteFileMock).not.toHaveBeenCalled();
      expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
    });

    it("allows the write when the token still matches", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "fe_1" });
      prismaMock.fileEntry.create.mockResolvedValue({ id: "fe_1" });
      statRemoteEntryMock.mockResolvedValue({ size: 6, type: "file", modifyTime: 5_000, accessTime: 0, mode: 0 });
      readRemoteFileMock.mockResolvedValueOnce(Buffer.from("loaded"));
      const { createHash } = await import("node:crypto");

      const response = await POST(
        request({
          nodeId: "node_1",
          action: "write",
          path: "notes.txt",
          content: "my edit",
          expectedContentVersion: createHash("sha256").update("loaded").digest("hex"),
        }),
      );

      expect(response.status).toBe(200);
      expect(writeRemoteFileMock).toHaveBeenCalled();
    });

    it("rejects different bytes even when both SFTP versions have the same modification time", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValue(null);
      statRemoteEntryMock.mockResolvedValue({ size: 3, type: "file", modifyTime: 5_000 });
      readRemoteFileMock.mockResolvedValueOnce(Buffer.from("new"));
      const { createHash } = await import("node:crypto");
      const response = await POST(request({ nodeId: "node_1", action: "write", path: "notes.txt", content: "edit",
        expectedLastModifiedMs: 5_000, expectedContentVersion: createHash("sha256").update("old").digest("hex") }));
      expect(response.status).toBe(409);
      expect(writeRemoteFileMock).not.toHaveBeenCalled();
    });

    it("refuses a save that names only the modification time, asking the page to reload", async () => {
      // An editor page loaded before saves carried the digest. Its time even matches: it proves nothing about the bytes.
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValue(null);
      prismaMock.fileEntry.create.mockResolvedValue({ id: "fe_1" });
      statRemoteEntryMock.mockResolvedValue({ size: 20, type: "file", modifyTime: 5_000, accessTime: 0, mode: 0 });

      const response = await POST(
        request({
          nodeId: "node_1",
          action: "write",
          path: "notes.txt",
          content: "my edit",
          expectedLastModifiedMs: 5_000,
        }),
      );

      expect(response.status).toBe(409);
      expect(JSON.stringify(await response.json())).toMatch(/Reload the page|重新加载页面/);
      expect(writeRemoteFileMock).not.toHaveBeenCalled();
      expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
    });

    it("writes without a conflict check when no token is supplied", async () => {
      // Non-editor callers (and older clients) keep working; the editor always
      // sends a token, so only they get the protection.
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "fe_1" });
      prismaMock.fileEntry.create.mockResolvedValue({ id: "fe_1" });
      statRemoteEntryMock.mockResolvedValue({ size: 20, type: "file", modifyTime: 9_999, accessTime: 0, mode: 0 });

      const response = await POST(
        request({ nodeId: "node_1", action: "write", path: "notes.txt", content: "my edit" }),
      );

      expect(response.status).toBe(200);
      expect(writeRemoteFileMock).toHaveBeenCalled();
    });

    it("rejects a missing file for which the client supplied an existing revision", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValue(null);
      prismaMock.fileEntry.create.mockResolvedValue({ id: "fe_new" });
      statRemoteEntryMock.mockRejectedValue(Object.assign(new Error("No such file"), { code: 2 }));

      const response = await POST(
        request({
          nodeId: "node_1",
          action: "write",
          path: "fresh.txt",
          content: "new",
          expectedContentVersion: "a".repeat(64),
        }),
      );

      expect(response.status).toBe(409);
      expect(writeRemoteFileMock).not.toHaveBeenCalled();
    });

    it("returns the digest of what it wrote and the post-write mtime, so the next save's token matches", async () => {
      // A token taken from the client would make the following save 409 against the user's own write.
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "fe_1" });
      prismaMock.fileEntry.create.mockResolvedValue({ id: "fe_1" });
      statRemoteEntryMock
        .mockResolvedValueOnce({ size: 6, type: "file", modifyTime: 5_000, accessTime: 0, mode: 0 })
        .mockResolvedValueOnce({ size: 7, type: "file", modifyTime: 7_777, accessTime: 0, mode: 0 });
      readRemoteFileMock.mockResolvedValueOnce(Buffer.from("loaded"));
      const { createHash } = await import("node:crypto");

      const response = await POST(
        request({
          nodeId: "node_1",
          action: "write",
          path: "notes.txt",
          content: "my edit",
          expectedContentVersion: createHash("sha256").update("loaded").digest("hex"),
        }),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        contentVersion: createHash("sha256").update("my edit").digest("hex"), lastModifiedMs: 7_777,
      });
    });

    it("does not pair old bytes with a newer modification time for legacy editors", async () => {
      requireApiSessionMock.mockResolvedValueOnce(session);
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValue(null);
      readRemoteFileMock.mockResolvedValueOnce(Buffer.from("hello"));
      statRemoteEntryMock.mockResolvedValueOnce({ size: 5, type: "file", modifyTime: 1000 })
        .mockResolvedValueOnce({ size: 5, type: "file", modifyTime: 2000 });
      const response = await POST(request({ action: "read", nodeId: "node_1", path: "notes.txt" }));
      expect(response.status).toBe(409);
    });

    it("hands the editor a lock token on read", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "fe_1", size: BigInt(5) });
      readRemoteFileMock.mockResolvedValue(Buffer.from("hello"));
      statRemoteEntryMock.mockResolvedValue({ size: 5, type: "file", modifyTime: 4_242, accessTime: 0, mode: 0 });

      const response = await POST(request({ nodeId: "node_1", action: "read", path: "notes.txt" }));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ content: "hello", lastModifiedMs: 4_242 });
    });
  });

  describe("the quota lock a write's grant check takes", () => {
    // assertStorageAccess holds a write's quota lock — a connection of the
    // small advisory-lock pool — until it is released. A containment failure
    // returned before the release and kept the lock until the process
    // restarted: every later write under that grant waited for it, then failed.
    it("is released when the path leads out of the node through a link", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      const decision = { allowed: true };
      assertStorageAccessMock.mockResolvedValueOnce(decision);
      mockSftpNode();
      resolveRemoteRealPathMock
        .mockImplementationOnce(async ({ remotePath }) => remotePath) // the node root
        .mockImplementationOnce(async () => "/etc/notes.txt"); // notes.txt links out of it

      const response = await POST(request({ nodeId: "node_1", action: "write", path: "notes.txt", content: "v2" }));

      expect(response.status).toBe(400);
      expect(writeRemoteFileMock).not.toHaveBeenCalled();
      expect(releaseQuotaGuardMock).toHaveBeenCalledWith(decision);
    });

    it("is released when the check cannot reach the server", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      const decision = { allowed: true };
      assertStorageAccessMock.mockResolvedValueOnce(decision);
      mockSftpNode();
      resolveRemoteRealPathMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 203.0.113.10:22"));

      const response = await POST(request({ nodeId: "node_1", action: "write", path: "notes.txt", content: "v2" }));

      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(releaseQuotaGuardMock).toHaveBeenCalledWith(decision);
    });
  });

  describe("Windows OpenSSH SFTP case-insensitive recycle and index guards", () => {
    function mockWindowsSftpNode() {
      const node = {
        teamId: null,
        id: "node_win",
        name: "win-remote",
        driver: "SFTP",
        basePath: "/C:/Data",
        host: null,
        port: null,
        username: null,
        serverId: "srv_win",
        server: {
          teamId: null,
          id: "srv_win",
          host: "203.0.113.20",
          port: 22,
          username: "ops",
          connectionType: "SSH_KEY",
          password: null,
          managementMode: "DIRECT",
          operatingSystem: "WINDOWS",
          hostKeySha256: "SHA256:win",
          sshKey: { teamId: null, privateKey: "PRIVATE KEY" },
        },
      };
      prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
      prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    }

    it("passes case-insensitive recycle checks on read and write for Windows OpenSSH SFTP", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      mockWindowsSftpNode();
      prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "recycled_1" });

      const readRes = await POST(request({ nodeId: "node_win", action: "read", path: "secret/payroll.txt" }));
      expect(readRes.status).toBe(404);
      expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            storageNodeId: "node_win",
            isDeleted: true,
            relativePath: { in: ["secret", "secret/payroll.txt"], mode: "insensitive" },
          }),
        }),
      );
      expect(readRemoteFileMock).not.toHaveBeenCalled();

      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      mockWindowsSftpNode();
      statRemoteEntryMock.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: 2 }));
      // First findFirst = assertNotRecycled (null), second findFirst = write indexed lookup (recycled row)
      prismaMock.fileEntry.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "recycled_2", isDeleted: true, entryType: "FILE" });

      const writeRes = await POST(request({ nodeId: "node_win", action: "write", path: "secret/payroll.txt", content: "x" }));
      expect(writeRes.status).toBe(409);
      expect(prismaMock.fileEntry.findFirst).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: {
            storageNodeId: "node_win",
            relativePath: { equals: "secret/payroll.txt", mode: "insensitive" },
          },
        }),
      );
      expect(writeRemoteFileMock).not.toHaveBeenCalled();
    });

    it("checks rename destination occupancy case-insensitively on Windows OpenSSH SFTP", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockWindowsSftpNode();
      statRemoteEntryMock.mockResolvedValueOnce({ type: "file", size: 2, modifyTime: 1000 });
      // 1: source indexed lookup, 2: assertNotRecycled source, 3: assertNotRecycled dest, 4: sftpIndexHasPath dest
      prismaMock.fileEntry.findFirst
        .mockResolvedValueOnce({ entryType: "FILE", size: BigInt(2) })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "existing_case_variant" });

      const res = await POST(request({ nodeId: "node_win", action: "rename", path: "a.txt", newPath: "Report.txt" }));
      expect(res.status).toBe(409);
      expect(prismaMock.fileEntry.findFirst).toHaveBeenNthCalledWith(
        4,
        expect.objectContaining({
          where: {
            storageNodeId: "node_win",
            OR: [
              { relativePath: { equals: "Report.txt", mode: "insensitive" } },
              { relativePath: { startsWith: "Report.txt/", mode: "insensitive" } },
            ],
          },
        }),
      );
      expect(renameRemoteFileMock).not.toHaveBeenCalled();
    });

    it("refuses rename from a write-only source path (F-1)", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockImplementation(async (input?: unknown) => {
        const op = (input as { operation?: string } | undefined)?.operation;
        return op === "read" ? { allowed: false, reason: "no_access" } : { allowed: true };
      });
      mockWindowsSftpNode();

      const res = await POST(request({ nodeId: "node_win", action: "rename", path: "inbox/secret.txt", newPath: "mine/loot.txt" }));
      expect(res.status).toBe(403);
      expect(renameRemoteFileMock).not.toHaveBeenCalled();
    });

    it("keeps the updated index on lost rename acknowledgement when remote source is gone and destination matches (F-5)", async () => {
      vi.clearAllMocks();
      requireApiSessionMock.mockResolvedValueOnce(session);
      sessionHasPermissionMock.mockReturnValue(true);
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      mockWindowsSftpNode();
      prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof prismaMock) => Promise<unknown>) => fn(prismaMock));
      // 1: initial stat source, 2: pre-rename statBackingObject dest (missing), 3: post-error sourceAfter (missing), 4: post-error destAfter (file size 42)
      statRemoteEntryMock
        .mockResolvedValueOnce({ type: "file", size: 42, modifyTime: 1000 })
        .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: 2 }))
        .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: 2 }))
        .mockResolvedValueOnce({ type: "file", size: 42, modifyTime: 1000 });
      prismaMock.fileEntry.findFirst
        .mockResolvedValueOnce({ entryType: "FILE", size: BigInt(42) })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      renameRemoteFileMock.mockRejectedValueOnce(new Error("connection reset"));

      const res = await POST(request({ nodeId: "node_win", action: "rename", path: "a.txt", newPath: "b.txt" }));
      expect(res.status).toBe(200);
      // Only the forward index rename transaction ran — no rollback transaction.
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });
  });
});
