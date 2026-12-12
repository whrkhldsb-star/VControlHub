import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  assembleMock,
  tempSpaceMock,
  completeMock,
  assertAccessMock,
  getNodeMock,
  writeBufferMock,
  fileEntryFindFirstMock,
  fileEntryUpdateMock,
  fileEntryCreateMock,
  sessionFindFirstMock,
  sessionUpdateManyMock,
  webdavStatMock,
} = vi.hoisted(() => ({
  assembleMock: vi.fn(),
  tempSpaceMock: vi.fn(async (_bytes: number) => undefined),
  completeMock: vi.fn(),
  assertAccessMock: vi.fn(),
  getNodeMock: vi.fn(),
  writeBufferMock: vi.fn(),
  fileEntryFindFirstMock: vi.fn(),
  fileEntryUpdateMock: vi.fn(),
  fileEntryCreateMock: vi.fn(),
  sessionFindFirstMock: vi.fn(),
  sessionUpdateManyMock: vi.fn(),
  webdavStatMock: vi.fn(),
}));

vi.mock("@/lib/storage/agent-file-client", async original => ({ ...await original<typeof import("@/lib/storage/agent-file-client")>(),
  createRemoteStorageClient: () => ({ stat: webdavStatMock }),
}));
vi.mock("@/lib/storage/upload-target", () => ({ captureUploadTarget: async () => ({ root: "bound", version: null }) }));
vi.mock("@/lib/storage/webdav-client", () => ({ createWebDavClient: () => ({ stat: webdavStatMock }) }));

vi.mock("@/lib/upload/service", () => ({
  assembleMediaUploadToFile: assembleMock,
  assertUploadDiskReserve: tempSpaceMock,
  completeMediaUploadSession: completeMock,
  cleanupMediaUploadTempDir: vi.fn(async () => undefined),
  MediaUploadError: class MediaUploadError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = "MediaUploadError";
    }
  },
}));

vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => async () => {} }));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertAccessMock,
  lockStorageWriteAccess: assertAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/storage/file-content", () => ({
  getStorageFileNode: getNodeMock,
  writeStorageFileFromLocalPath: writeBufferMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    setting: { findUnique: vi.fn(async () => null) },
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (callback) => { const { prisma } = await import("@/lib/db"); return callback(prisma); }),
    mediaUploadSession: {
      findFirst: sessionFindFirstMock,
      updateMany: sessionUpdateManyMock,
    },
    fileEntry: {
      findFirst: fileEntryFindFirstMock,
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
      update: fileEntryUpdateMock,
      create: fileEntryCreateMock,
    },
  },
}));

import { completeStorageFileUpload } from "@/lib/storage/resumable-upload";

describe("completeStorageFileUpload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    assembleMock.mockResolvedValue({ path: "/tmp/assembled-fixture", size: 11, checksum: "a".repeat(64) });
    sessionFindFirstMock.mockResolvedValue({
      filename: "report.bin",
      mimeType: "application/octet-stream",
      storageNodeId: "node_local",
      relativePath: "docs/report.bin",
      status: "UPLOADING",
      totalSize: BigInt(11),
      totalChunks: 1,
      recoveryMetadata: { storageTarget: { root: "bound", version: null } },
      receivedChunks: [0],
      expiresAt: new Date(Date.now() + 60_000),
    });
    sessionUpdateManyMock.mockResolvedValue({ count: 1 });
    assertAccessMock.mockResolvedValue({ allowed: true, assertHeld: vi.fn(), signal: new AbortController().signal });
    getNodeMock.mockResolvedValue({
      id: "node_local",
      driver: "LOCAL",
      basePath: "/data",
    });
    writeBufferMock.mockImplementation(async (_node, _relative, _path, upload) => {
      await upload.beforePublish();
      return "/data/docs/report.bin";
    });
    fileEntryFindFirstMock.mockResolvedValue(null);
    fileEntryCreateMock.mockResolvedValue({ id: "fe_1" });
    completeMock.mockResolvedValue({
      id: "sess_1",
      status: "COMPLETED",
      receivedChunks: [0],
      totalChunks: 1,
    });
  });

  it("removes the assembled attempt and retains chunks for an Agent retry before publication", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agent-retry-"));
    try {
      const assembled = path.join(dir, "assembled");
      const chunk = path.join(dir, "chunk");
      writeFileSync(assembled, "hello world");
      writeFileSync(chunk, "hello world");
      assembleMock.mockResolvedValueOnce({ path: assembled, size: 11, checksum: "a".repeat(64) });
      getNodeMock.mockResolvedValue({ id: "node_local", driver: "AGENT", agentFileShare: { rootIdentity: "root" } });
      webdavStatMock.mockResolvedValue(null);
      writeBufferMock.mockRejectedValueOnce(new Error("transfer interrupted"));
      await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never })).rejects.toThrow("transfer interrupted");
      expect(existsSync(assembled)).toBe(false);
      expect(existsSync(chunk)).toBe(true);
      expect(sessionUpdateManyMock).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "UPLOADING" }) }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("writes assembled bytes to storage and creates file index", async () => {
    const result = await completeStorageFileUpload({
      sessionId: "sess_1",
      session: {
        userId: "user_1",
        role: "admin",
        permissions: ["storage:write"],
      } as never,
    });

    expect(writeBufferMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "node_local" }),
      "docs/report.bin",
      "/tmp/assembled-fixture",
      expect.objectContaining({ onVersion: expect.any(Function) }),
    );
    expect(fileEntryCreateMock).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        storageNodeId: "node_local",
        name: "report.bin",
        relativePath: "docs/report.bin",
        size: BigInt(11),
      }),
    }));
    expect(completeMock).toHaveBeenCalledWith({
      sessionId: "sess_1",
      userId: "user_1",
      checksum: "a".repeat(64),
      finalizationToken: expect.any(String),
      allowedStatuses: ["FINALIZING"],
      transaction: expect.any(Object),
    });
    expect(result).toEqual({
      session: expect.objectContaining({ id: "sess_1", status: "COMPLETED" }),
      relativePath: "docs/report.bin",
      size: 11,
      storageNodeId: "node_local",
    });
  });

  it("updates existing file index instead of creating a new one", async () => {
    const updatedAt = new Date(0);
    fileEntryFindFirstMock.mockResolvedValueOnce({ id: "fe_existing", updatedAt });
    await completeStorageFileUpload({
      sessionId: "sess_1",
      session: { userId: "user_1" } as never,
    });
    expect(fileEntryUpdateMock).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "fe_existing", storageNodeId: "node_local", relativePath: "docs/report.bin", isDeleted: false, updatedAt },
      data: expect.objectContaining({
        name: "report.bin",
        size: BigInt(11),
      }),
    }));
    expect(fileEntryCreateMock).not.toHaveBeenCalled();
  });

  it("does not recreate a row that was recycled before the guarded index update", async () => {
    const updatedAt = new Date(0);
    fileEntryFindFirstMock.mockResolvedValueOnce({ id: "old", isDeleted: false, updatedAt });
    fileEntryUpdateMock.mockImplementationOnce(async ({ where }) => {
      if (where.id === "old" && where.isDeleted === false && where.updatedAt === updatedAt) {
        throw Object.assign(new Error("entry recycled"), { code: "P2025" });
      }
    });
    await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never }))
      .rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
    expect(fileEntryCreateMock).not.toHaveBeenCalled();
    expect(completeMock).not.toHaveBeenCalled();
  });

  describe("a folder in the way", () => {
    const lastFailure = () => sessionUpdateManyMock.mock.calls.at(-1)?.[0];

    it("refuses to replace an indexed folder, as a failure to fix and retry rather than one to review", async () => {
      fileEntryFindFirstMock.mockResolvedValueOnce({ id: "folder_1", entryType: "DIRECTORY" });
      await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never })).rejects.toMatchObject({ status: 409 });
      expect(writeBufferMock).not.toHaveBeenCalled();
      expect(lastFailure().data).toMatchObject({ status: "FAILED", recoveryRequired: false });
    });

    it("asks a WebDAV server first: a MOVE with Overwrite would delete the whole collection", async () => {
      getNodeMock.mockResolvedValue({ id: "node_dav", driver: "WEBDAV", basePath: "" });
      webdavStatMock.mockResolvedValue({ isDirectory: true });
      await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never })).rejects.toMatchObject({ status: 409 });
      expect(webdavStatMock).toHaveBeenCalledWith("docs/report.bin", true);
      expect(writeBufferMock).not.toHaveBeenCalled();
    });

    it("sees a real folder on a LOCAL disk that the index does not know", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "resumable-"));
      try {
        mkdirSync(path.join(root, "docs", "report.bin"), { recursive: true });
        getNodeMock.mockResolvedValue({ id: "node_local", driver: "LOCAL", basePath: root });
        await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never })).rejects.toMatchObject({ status: 409 });
        expect(writeBufferMock).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("does not send a LOCAL upload to manual review when the filesystem refused it before changing anything", async () => {
    // The write is a copy and a rename on this machine: an errno means the target is as it was.
    writeBufferMock.mockRejectedValue(Object.assign(new Error("ENAMETOOLONG: name too long"), { code: "ENAMETOOLONG" }));
    await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never })).rejects.toMatchObject({ code: "ENAMETOOLONG" });
    expect(sessionUpdateManyMock.mock.calls.at(-1)?.[0].data).toMatchObject({ status: "FAILED", recoveryRequired: false });
  });

  it("still reviews a remote write that failed, since it may have landed", async () => {
    getNodeMock.mockResolvedValue({ id: "node_sftp", driver: "SFTP", basePath: "/srv" });
    writeBufferMock.mockImplementationOnce(async (_node, _relative, _path, upload) => {
      await upload.beforePublish();
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });
    await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never })).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
    expect(sessionUpdateManyMock.mock.calls.at(-1)?.[0].data).toMatchObject({ recoveryRequired: true });
  });

  it("waits for room on the temp volume before it claims the session, so what was uploaded is kept", async () => {
    // Putting the file together needs its size again. Found out only after the session was claimed, the
    // failure removed the chunks and the whole file had to be sent again; now the session stays resumable.
    const { MediaUploadError } = await import("@/lib/upload/service");
    tempSpaceMock.mockRejectedValueOnce(new MediaUploadError("insufficient_storage", "Not enough free disk space"));
    await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "u1", username: "alice", roles: ["operator"], mustChangePassword: false, currentTeamId: null } }))
      .rejects.toMatchObject({ status: 507 });
    expect(tempSpaceMock).toHaveBeenCalledWith(11);
    // Not claimed (no status change), nothing assembled, nothing written.
    expect(sessionUpdateManyMock).not.toHaveBeenCalled();
    expect(assembleMock).not.toHaveBeenCalled();
    expect(writeBufferMock).not.toHaveBeenCalled();
  });

  it("claims the active session before writing storage side effects", async () => {
    await completeStorageFileUpload({
      sessionId: "sess_1",
      session: { userId: "user_1" } as never,
    });

    expect(sessionUpdateManyMock).toHaveBeenCalledWith({
      where: {
        id: "sess_1",
        userId: "user_1",
        teamId: null, teamBound: true,
        status: { in: ["PENDING", "UPLOADING"] },
        expiresAt: { gt: expect.any(Date) },
      },
      data: expect.objectContaining({ status: "FINALIZING", finalizationToken: expect.any(String) }),
    });
    expect(sessionUpdateManyMock.mock.invocationCallOrder[0]).toBeLessThan(assembleMock.mock.invocationCallOrder[0]!);
    expect(assembleMock.mock.invocationCallOrder[0]).toBeLessThan(writeBufferMock.mock.invocationCallOrder[0]!);
  });

  it.each([
    ["FINALIZING", 60_000, false, "UPLOAD_FINALIZATION_BUSY"],
    ["FINALIZING", -1, false, "UPLOAD_OUTCOME_UNKNOWN"],
    ["FAILED", -1, true, "UPLOAD_OUTCOME_UNKNOWN"],
  ] as const)("distinguishes %s with lease offset %i and review flag %s", async (status, offset, recoveryRequired, code) => {
    const row = await sessionFindFirstMock();
    sessionFindFirstMock.mockResolvedValueOnce({ ...row, status, recoveryRequired, finalizationLeaseUntil: new Date(Date.now() + offset) });
    await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never }))
      .rejects.toMatchObject({ code, status: 409 });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(sessionUpdateManyMock).not.toHaveBeenCalled();
  });

  it("reports a contended per-user slot as busy without claiming a second upload", async () => {
    const session = { userId: "user_1" } as never;
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    assembleMock.mockImplementationOnce(async () => {
      await wait;
      return { path: "/tmp/assembled-fixture", size: 11, checksum: "a".repeat(64) };
    });
    const first = completeStorageFileUpload({ sessionId: "sess_1", session });
    try {
      await vi.waitFor(() => expect(assembleMock).toHaveBeenCalledOnce());
      await expect(completeStorageFileUpload({ sessionId: "sess_2", session }))
        .rejects.toMatchObject({ status: 409, code: "UPLOAD_FINALIZATION_BUSY" });
      expect(sessionUpdateManyMock).toHaveBeenCalledOnce();
    } finally {
      finish();
      await first;
    }
  });

  it("refuses duplicate completion before rewriting the storage object", async () => {
    sessionUpdateManyMock.mockResolvedValue({ count: 0 });

    await expect(
      completeStorageFileUpload({
        sessionId: "sess_1",
        session: { userId: "user_1" } as never,
      }),
    ).rejects.toThrow(/active|正在处理|状态|finalizing/i);

    expect(assembleMock).not.toHaveBeenCalled();
    expect(writeBufferMock).not.toHaveBeenCalled();
    expect(fileEntryCreateMock).not.toHaveBeenCalled();
    expect(sessionUpdateManyMock).toHaveBeenCalledTimes(1);
  });

  it("does not fail another request's session when node lookup throws before claiming", async () => {
    getNodeMock.mockRejectedValueOnce(new Error("node lookup unavailable"));
    await expect(completeStorageFileUpload({
      sessionId: "sess_1", session: { userId: "user_1" } as never,
    })).rejects.toThrow("node lookup unavailable");
    expect(sessionUpdateManyMock).not.toHaveBeenCalled();
  });

  it("marks a claimed session failed when storage finalization throws", async () => {
    writeBufferMock.mockImplementationOnce(async (_node, _relative, _path, upload) => {
      await upload.beforePublish();
      throw new Error("disk full");
    });

    await expect(
      completeStorageFileUpload({
        sessionId: "sess_1",
        session: { userId: "user_1" } as never,
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });

    expect(sessionUpdateManyMock).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id: "sess_1", userId: "user_1", status: "FINALIZING", finalizationToken: expect.any(String) }),
      data: expect.objectContaining({ status: "FAILED", recoveryRequired: true }),
    });
  });

  it.each(["missing-session", "denied-access", "missing-chunks"])("does no chunk IO for %s", async (failure) => {
    if (failure === "missing-session") sessionFindFirstMock.mockResolvedValueOnce(null);
    if (failure === "denied-access") assertAccessMock.mockResolvedValueOnce({ allowed: false, reason: "permission" });
    if (failure === "missing-chunks") {
      const row = await sessionFindFirstMock();
      sessionFindFirstMock.mockResolvedValueOnce({ ...row, receivedChunks: [] });
    }
    await expect(completeStorageFileUpload({ sessionId: "sess_1", session: { userId: "user_1" } as never })).rejects.toThrow();
    expect(assembleMock).not.toHaveBeenCalled();
    expect(writeBufferMock).not.toHaveBeenCalled();
    expect(sessionUpdateManyMock).not.toHaveBeenCalled();
  });
});
