import path from "node:path";
import { Readable } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  assertStorageAccessMock,
  prismaMock,
  mkdirMock,
  writeFileMock,
  unlinkMock,
  renameMock,
  accessMock,
  statMock,
  createRemoteDirectoryMock,
  writeRemoteFileMock,
  statRemoteEntryMock,
  deleteRemoteFileMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  assertStorageAccessMock: vi.fn(() => Promise.resolve({ allowed: true })),
  prismaMock: {
    storageNode: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    fileEntry: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(async () => []),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
  mkdirMock: vi.fn(),
  writeFileMock: vi.fn(),
  unlinkMock: vi.fn(async () => undefined),
  renameMock: vi.fn(async () => undefined),
  accessMock: vi.fn(),
  statMock: vi.fn(),
  createRemoteDirectoryMock: vi.fn(),
  writeRemoteFileMock: vi.fn(),
  statRemoteEntryMock: vi.fn(),
  deleteRemoteFileMock: vi.fn(),
}));
const { matchTargetMode, openManagedLocalFileMock } = vi.hoisted(() => ({
  matchTargetMode: vi.fn(async () => undefined),
  openManagedLocalFileMock: vi.fn(),
}));
vi.mock("@/lib/storage/local-permissions", () => ({ matchTargetMode }));
vi.mock("@/lib/storage/open-local-file", () => ({
  openManagedLocalFile: openManagedLocalFileMock,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const createReadStream = vi.fn(() => new ReadableStream());
  return {
    ...actual,
    default: { ...actual, createReadStream },
    createReadStream,
  };
});

vi.mock("node:fs/promises", () => ({
  default: {
    access: accessMock,
    mkdir: mkdirMock,
    stat: statMock,
  lstat: statMock,
    writeFile: writeFileMock,
    unlink: unlinkMock,
    rename: renameMock,
  },
  access: accessMock,
  mkdir: mkdirMock,
  stat: statMock,
  lstat: statMock,
  writeFile: writeFileMock,
  unlink: unlinkMock,
  rename: renameMock,
}));
vi.mock("@/lib/storage/file-versions", () => ({ snapshotFileVersionBeforeOverwrite: vi.fn(async () => null) }));
// The single-upload limit is the runtime setting; pin it to the 100 MiB these cases were written for.
vi.mock("@/lib/upload/limits", () => ({ getStorageUploadMaxBytes: () => 100 * 1024 * 1024 }));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => async () => {} }));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  lockStorageWriteAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
  isUniqueViolation: (error: unknown) => {
    const code =
      typeof error === "object" && error && "code" in error
        ? String((error as { code?: string }).code)
        : "";
    return code === "P2002" || /Unique constraint/i.test(String(error));
  },
}));

vi.mock("@/lib/ssh/client", async () => ({
  usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly,
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  createRemoteDirectory: createRemoteDirectoryMock,
  writeRemoteFile: writeRemoteFileMock,
  deleteRemoteFile: deleteRemoteFileMock,
  statRemoteEntry: statRemoteEntryMock,
}));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: (value: string) => value,
  decryptSshPrivateKey: (value: string) => value,
}));

import { PROXY_CLIENT_MAX_BODY_BYTES } from "@/lib/http/proxy-body-limit";
import { GET, POST } from "../route";

const session = {
  userId: "u_1",
  username: "admin",
  roles: ["admin"],
  mustChangePassword: false,
};

function uploadForm(relativePath: string, file: File = new File(["hello world"], "notes.txt", { type: "text/plain" })) {
  const formData = new FormData();
  formData.set("storageNodeId", "node_1");
  formData.set("relativePath", relativePath);
  formData.set("file", file);
  return formData;
}

/**
 * Build the upload request the way a browser does: a multipart body plus a
 * declared Content-Length. `new Request(url, { body: formData })` alone streams
 * the body with no declared length, and the route answers 411 for that before
 * it lets request.formData() buffer an unbounded body into memory (see
 * requestContentLengthMissing in lib/http/request-body). Same pattern as
 * api/images/upload's test.
 */
function uploadRequest(relativePath: string, file?: File) {
  return new Request("https://example.com/api/storage/local", {
    method: "POST",
    headers: { "content-length": "1024" },
    body: file ? uploadForm(relativePath, file) : uploadForm(relativePath),
  });
}

describe("/api/storage/local", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    statRemoteEntryMock.mockRejectedValue(Object.assign(new Error("No such file"), { code: 2 }));
    statMock.mockResolvedValue({ isFile: () => true, isDirectory: () => false, size: 11 });
    openManagedLocalFileMock.mockImplementation(async () => ({
      stat: statMock,
      createReadStream: () => Readable.from([Buffer.from("hello world")]),
      close: vi.fn(async () => undefined),
    }));
  });

  it("returns 400 when path is missing", async () => {
    const response = await GET(
      new Request("https://example.com/api/storage/local"),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/缺少 path 参数|Missing path parameter/),
    });
  });

  it("rejects download without nodeId before path normalization", async () => {
    const response = await GET(
      new Request("https://example.com/api/storage/local?path=docs%2Fnotes.txt"),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/缺少 nodeId 参数|Missing nodeId parameter/),
    });
    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
  });

  it("rejects unsafe download paths before DB lookup", async () => {
    const response = await GET(
      new Request("https://example.com/api/storage/local?path=..%2Fsecret.txt&nodeId=node_1"),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Path must not contain . or ..",
    });
    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when local file entry is not registered", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);

    const response = await GET(
      new Request(
        "https://example.com/api/storage/local?path=docs%2Fnotes.txt&nodeId=node_1",
      ),
    );

    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          relativePath: "docs/notes.txt",
          storageNodeId: "node_1",
          storageNode: expect.objectContaining({
            driver: "LOCAL",
          }),
        }),
      }),
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/文件索引不存在|file entry not found/),
    });
  });

  it("team-scopes local download fileEntry lookup via storageNode relation", async () => {
    requireApiPermissionMock.mockResolvedValueOnce({
      session: {
        userId: "u_ops",
        username: "ops",
        roles: ["operator"],
        mustChangePassword: false,
        currentTeamId: "team_a",
      },
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);

    await GET(
      new Request(
        "https://example.com/api/storage/local?path=docs%2Fnotes.txt&nodeId=node_1",
      ),
    );

    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          storageNodeId: "node_1",
          storageNode: expect.objectContaining({
            driver: "LOCAL",
            teamId: "team_a",
          }),
        }),
      }),
    );
  });
  it("normalizes safe Windows-style upload paths and creates a file entry", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      id: "node_1",
      name: "主控本机",
      driver: "LOCAL",
      basePath: "/tmp/storage",
    });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node_1",
      name: "主控本机",
      driver: "LOCAL",
      basePath: "/tmp/storage",
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.create.mockResolvedValueOnce({ id: "file_1" });

    const response = await POST(uploadRequest("docs\\notes.txt"));

    expect(response.status).toBe(200);
    expect(assertStorageAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        relativePath: "docs/notes.txt",
        operation: "write",
      }),
    );
    expect(prismaMock.fileEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: "notes.txt",
          relativePath: "docs/notes.txt",
        }),
      }),
    );
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      storageNodeId: "node_1",
      relativePath: "docs/notes.txt",
    });
    expect(payload.size).toEqual(expect.any(Number));
    expect(payload.size).toBeGreaterThan(0);
  });

  it("names why a server does not take the folder of an upload, and lists no file", async () => {
    const node = {
      teamId: null, id: "node_1", name: "远端媒体库", driver: "SFTP", basePath: "/data/storage", host: null, port: null, username: null,
      server: { teamId: null, host: "203.0.113.20", port: 2222, username: "deploy", connectionType: "PASSWORD", password: "secret", sshKey: null },
    };
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.create.mockResolvedValueOnce({ id: "file_1" });
    createRemoteDirectoryMock.mockRejectedValueOnce(new Error("Permission denied"));

    const response = await POST(uploadRequest("nested/docs/notes.txt"));

    expect(response.status).toBe(502);
    expect((await response.json()).error).toMatch(/(?:远端上传失败：|Remote upload failed: )Permission denied/);
    expect(writeRemoteFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalled();
  });

  it("uploads files to SFTP nodes through the same endpoint", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      teamId: null,
      id: "node_1",
      name: "远端媒体库",
      driver: "SFTP",
      basePath: "/data/storage",
      host: null,
      port: null,
      username: null,
      server: {
        teamId: null,
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        password: "secret",
        sshKey: null,
      },
    });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      teamId: null,
      id: "node_1",
      name: "远端媒体库",
      driver: "SFTP",
      basePath: "/data/storage",
      host: null,
      port: null,
      username: null,
      server: {
        teamId: null,
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        password: "secret",
        sshKey: null,
      },
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.create.mockResolvedValueOnce({ id: "file_1" });

    const response = await POST(uploadRequest("nested/docs/notes.txt"));

    expect(response.status).toBe(200);
    expect(assertStorageAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node_1",
        relativePath: "nested/docs/notes.txt",
        operation: "write",
      }),
    );
    expect(createRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        password: "secret",
        remotePath: "/data/storage/nested/docs",
        recursive: true,
      }),
    );
    expect(writeRemoteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remotePath: "/data/storage/nested/docs/notes.txt",
        content: expect.any(Buffer),
      }),
    );
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          storageNodeId: "node_1",
          name: "notes.txt",
          relativePath: "nested/docs/notes.txt",
        }),
      }),
    );
  });

  it("rejects oversized uploads before reading the file body into memory", async () => {
    const file = {
      name: "huge.bin",
      type: "application/octet-stream",
      size: 100 * 1024 * 1024 + 1,
      arrayBuffer: vi.fn(async () => new ArrayBuffer(1)),
    };
    const formData = {
      get: (key: string) => {
        if (key === "storageNodeId") return "node_1";
        if (key === "relativePath") return "huge.bin";
        if (key === "file") return file;
        return null;
      },
    };

    // A declared Content-Length within the multipart allowance, so the request
    // reaches the post-parse check on the *file's* claimed size — that is what
    // this test covers. A length-less body would be refused with 411 first.
    const response = await POST({
      url: "https://example.com/api/storage/local",
      headers: new Headers({ "content-length": "2048" }),
      formData: async () => formData,
    } as unknown as Request);

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/超过 100 MB|exceeds 100 MB/),
      maxUploadBytes: 100 * 1024 * 1024,
    });
    expect(file.arrayBuffer).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findFirst).not.toHaveBeenCalled();
    expect(assertStorageAccessMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(writeRemoteFileMock).not.toHaveBeenCalled();
  });

  // The route reads its whole body into memory behind the proxy, which passes
  // on no more than PROXY_CLIENT_MAX_BODY_BYTES: a larger body arrived cut
  // short and failed as "Failed to parse body as FormData".
  it("points a single request too large for the proxy at the chunked upload, without parsing it", async () => {
    const formData = vi.fn();
    const response = await POST({
      url: "https://example.com/api/storage/local",
      headers: new Headers({ "content-length": String(PROXY_CLIENT_MAX_BODY_BYTES + 1) }),
      formData,
    } as unknown as Request);

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("/api/storage/upload/init"),
      maxUploadBytes: PROXY_CLIENT_MAX_BODY_BYTES - 1024 * 1024,
    });
    expect(formData).not.toHaveBeenCalled();
    expect(assertStorageAccessMock).not.toHaveBeenCalled();
  });

  it("still takes a single request as large as the proxy passes on", async () => {
    const formData = vi.fn(async () => ({ get: () => null }));
    const response = await POST({
      url: "https://example.com/api/storage/local",
      headers: new Headers({ "content-length": String(PROXY_CLIENT_MAX_BODY_BYTES) }),
      formData,
    } as unknown as Request);

    // Parsed, then refused for what it lacks: not for its size.
    expect(formData).toHaveBeenCalled();
    expect(response.status).toBe(400);
  });

  it.each([false, true])("never publishes an SFTP upload after failed indexing, regardless of prior occupancy (%s)", async (existed) => {
    if (existed) statRemoteEntryMock.mockResolvedValueOnce({ size: 13, modifyTime: 1000 });
    // i18n: error message now in English ("Failed to write upload index: ...")
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      teamId: null,
      id: "node_1",
      name: "远端媒体库",
      driver: "SFTP",
      basePath: "/data/storage",
      host: null,
      port: null,
      username: null,
      server: {
        teamId: null,
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        password: "secret",
        sshKey: null,
      },
    });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      teamId: null,
      id: "node_1",
      name: "远端媒体库",
      driver: "SFTP",
      basePath: "/data/storage",
      host: null,
      port: null,
      username: null,
      server: {
        teamId: null,
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        password: "secret",
        sshKey: null,
      },
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.create.mockRejectedValueOnce(new Error("db down"));

    const response = await POST(uploadRequest("nested/docs/notes.txt"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/写入上传索引失败|Failed to write upload index/),
    });
    expect(writeRemoteFileMock).not.toHaveBeenCalled();
    expect(deleteRemoteFileMock).not.toHaveBeenCalled();
  });

  it("cleans up LOCAL uploads when DB indexing fails after the disk write", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      id: "node_1",
      name: "主控本机",
      driver: "LOCAL",
      basePath: "/tmp/storage",
    });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node_1",
      name: "主控本机",
      driver: "LOCAL",
      basePath: "/tmp/storage",
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.create.mockRejectedValueOnce(new Error("db down"));

    const response = await POST(uploadRequest("docs/notes.txt"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/写入上传索引失败|Failed to write upload index/),
    });
    expect(unlinkMock).toHaveBeenCalledWith(writeFileMock.mock.calls[0]![0]);
    expect(unlinkMock).not.toHaveBeenCalledWith(path.resolve("/tmp/storage/docs/notes.txt"));
  });

  it("stages a LOCAL upload when an unindexed file occupies the path", async () => {
    const target = path.resolve("/tmp/storage/docs/notes.txt");
    const node = { id: "node_1", name: "local", driver: "LOCAL", basePath: "/tmp/storage" };
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    prismaMock.fileEntry.create.mockRejectedValueOnce(new Error("db down"));

    const response = await POST(uploadRequest("docs/notes.txt"));

    expect(response.status).toBe(500);
    expect(writeFileMock).not.toHaveBeenCalledWith(target, expect.anything(), expect.anything());
    const staged = writeFileMock.mock.calls[0]![0] as string;
    expect(path.dirname(staged)).toBe(path.dirname(target));
    expect(staged).not.toBe(target);
    expect(unlinkMock).toHaveBeenCalledWith(staged);
    expect(unlinkMock).not.toHaveBeenCalledWith(target);
    expect(renameMock).not.toHaveBeenCalled();
  });

  it("compensates the new index when publishing over an unindexed LOCAL file fails", async () => {
    const target = path.resolve("/tmp/storage/docs/notes.txt");
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({ id: "node_1", driver: "LOCAL", basePath: "/tmp/storage" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce(null);
    const writtenIndex = { id: "fe_1", updatedAt: new Date() };
    prismaMock.fileEntry.create.mockResolvedValueOnce(writtenIndex);
    renameMock.mockRejectedValueOnce(new Error("rename failed"));

    expect((await POST(uploadRequest("docs/notes.txt"))).status).toBe(500);
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledWith({ where: { ...writtenIndex, isDeleted: false, storageNodeId: "node_1", relativePath: "docs/notes.txt" } });
    expect(unlinkMock).not.toHaveBeenCalledWith(target);
  });

  it("keeps the previous LOCAL file when indexing an overwrite fails", async () => {
    // The new body was written over the file, then "cleaned up" by deleting
    // the path: the user's previous file was gone as well.
    const node = { id: "node_1", name: "主控本机", driver: "LOCAL", basePath: "/tmp/storage" };
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "file_existing" });
    prismaMock.fileEntry.update.mockRejectedValueOnce(new Error("db down"));

    const response = await POST(uploadRequest("docs/notes.txt"));

    expect(response.status).toBe(500);
    const target = path.resolve("/tmp/storage/docs/notes.txt");
    expect(writeFileMock).not.toHaveBeenCalledWith(target, expect.anything());
    expect(unlinkMock).not.toHaveBeenCalledWith(target);
    expect(renameMock).not.toHaveBeenCalled();
    const staged = writeFileMock.mock.calls[0]![0] as string;
    expect(path.dirname(staged)).toBe(path.dirname(target));
    expect(unlinkMock).toHaveBeenCalledWith(staged);
  });

  it("refuses a file whose name is a folder's, before writing or touching its row", async () => {
    // The row of the folder used to be rewritten as a file's and the move into place failed on the real folder.
    const node = { id: "node_1", name: "主控本机", driver: "LOCAL", basePath: "/tmp/storage" };
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "folder_1", entryType: "DIRECTORY" });

    const response = await POST(uploadRequest("photos"));

    expect(response.status).toBe(409);
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
    expect(renameMock).not.toHaveBeenCalled();
  });

  it("keeps the previous LOCAL bytes if the row was recycled while the upload was staged", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({ id: "node_1", driver: "LOCAL", basePath: "/tmp/storage" });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "fe_1", entryType: "FILE", isDeleted: false });
    prismaMock.fileEntry.update.mockImplementationOnce(async ({ where }) => {
      if (where.isDeleted === false) throw Object.assign(new Error("no longer live"), { code: "P2025" });
      return { id: "fe_1", updatedAt: new Date() };
    });
    expect((await POST(uploadRequest("docs/notes.txt"))).status).toBe(409);
    expect(renameMock).not.toHaveBeenCalled();
    expect(unlinkMock).not.toHaveBeenCalledWith(path.resolve("/tmp/storage/docs/notes.txt"));
  });

  it("removes the staged file when the move into place fails", async () => {
    const node = { id: "node_1", name: "主控本机", driver: "LOCAL", basePath: "/tmp/storage" };
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    const previous = { name: "notes.txt", entryType: "FILE", size: BigInt(42), mimeType: "text/plain", checksumSha256: "prior" };
    const indexedAt = new Date();
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "file_existing", isDeleted: false, ...previous });
    prismaMock.fileEntry.update.mockResolvedValueOnce({ updatedAt: indexedAt });
    renameMock.mockRejectedValueOnce(Object.assign(new Error("EXDEV"), { code: "EXDEV" }));
    unlinkMock.mockResolvedValueOnce(undefined);

    const response = await POST(uploadRequest("docs/notes.txt"));

    expect(response.status).toBe(500);
    const staged = writeFileMock.mock.calls[0]![0] as string;
    expect(unlinkMock).toHaveBeenCalledWith(staged);
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({ where: { id: "file_existing", updatedAt: indexedAt, isDeleted: false, entryType: "FILE", storageNodeId: "node_1", relativePath: "docs/notes.txt" }, data: previous });
  });

  it("names the staged file independently of the target, so a long name still fits", async () => {
    const node = { id: "node_1", name: "主控本机", driver: "LOCAL", basePath: "/tmp/storage" };
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "file_existing", entryType: "FILE" });
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "file_existing" });
    const longName = `${"长".repeat(80)}.pdf`;

    await POST(uploadRequest(`docs/${longName}`));

    expect(path.basename(writeFileMock.mock.calls[0]![0] as string)).toMatch(/^\.vch-upload-[0-9a-f]{12}\.tmp$/);
  });

  it("moves a LOCAL overwrite into place once it is indexed", async () => {
    const node = { id: "node_1", name: "主控本机", driver: "LOCAL", basePath: "/tmp/storage" };
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "file_existing" });
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "file_existing" });

    const response = await POST(uploadRequest("docs/notes.txt"));

    expect(response.status).toBe(200);
    const staged = writeFileMock.mock.calls[0]![0] as string;
    expect(matchTargetMode).toHaveBeenCalledWith(staged, path.resolve("/tmp/storage/docs/notes.txt"));
    expect(renameMock).toHaveBeenCalledWith(staged, path.resolve("/tmp/storage/docs/notes.txt"));
  });

  it("recovers concurrent first-time LOCAL upload index races without unlinking winner blob", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      id: "node_1",
      name: "主控本机",
      driver: "LOCAL",
      basePath: "/tmp/storage",
    });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({
      id: "node_1",
      name: "主控本机",
      driver: "LOCAL",
      basePath: "/tmp/storage",
    });
    // No existing entry or recycled ancestor, then a raced row after P2002
    prismaMock.fileEntry.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "file_winner" });
    const uniqueErr = Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    prismaMock.fileEntry.create.mockRejectedValueOnce(uniqueErr);
    prismaMock.fileEntry.update.mockResolvedValueOnce({ id: "file_winner" });

    const response = await POST(uploadRequest("docs/notes.txt"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      relativePath: "docs/notes.txt",
    });
    expect(prismaMock.fileEntry.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "file_winner", storageNodeId: "node_1", relativePath: "docs/notes.txt", isDeleted: false, entryType: "FILE" } }),
    );
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it.each([
    { relativePath: Array(6).fill("a".repeat(180)).join("/"), mimeType: "text/plain" },
    { relativePath: "docs/notes.txt", mimeType: "text/" + "a".repeat(256) },
  ])("rejects invalid index metadata before touching the backing store", async ({ relativePath, mimeType }) => {
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({ id: "node_1", driver: "LOCAL", basePath: "/tmp/storage" });

    const response = await POST(uploadRequest(relativePath, new File(["payload"], "notes.txt", { type: mimeType })));

    expect(response.status).toBe(400);
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
  });

  it("rejects unsafe upload relativePath before storage node lookup or writes", async () => {
    const response = await POST(uploadRequest("/etc/passwd"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Path must be a relative path",
    });
    expect(prismaMock.storageNode.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findFirst).not.toHaveBeenCalled();
    expect(assertStorageAccessMock).not.toHaveBeenCalled();
    expect(mkdirMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
  });

  it("returns 206 with byte-range headers for local downloads", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({
      id: "file_video",
      name: "demo.mp4",
      relativePath: "videos/demo.mp4",
      entryType: "FILE",
      mimeType: "video/mp4",
      storageNode: {
        id: "node_1",
        name: "本机存储",
        basePath: "/tmp/storage",
        driver: "LOCAL",
      },
    });

    const response = await GET(
      new Request("https://example.com/api/storage/local?path=videos%2Fdemo.mp4&nodeId=node_1", {
        headers: { range: "bytes=2-5" },
      }),
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-range")).toBe("bytes 2-5/11");
    expect(response.headers.get("content-length")).toBe("4");
  });

  it.each([
    ["EACCES", 422, /无权使用/],
    ["ENOENT", 404, /不存在/],
  ])("says why the server's disk does not give a file: %s", async (code, status, reason) => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({
      id: "file_kept", name: "kept.zip", relativePath: "kept.zip", entryType: "FILE", mimeType: "application/zip",
      storageNode: { id: "node_1", name: "本机存储", basePath: "/tmp/storage", driver: "LOCAL" },
    });
    openManagedLocalFileMock.mockRejectedValueOnce(Object.assign(new Error(`${code}: refused, open '/tmp/storage/kept.zip'`), { code, syscall: "open" }));
    const response = await GET(new Request("https://example.com/api/storage/local?path=kept.zip&nodeId=node_1", { headers: { cookie: "vps-locale=zh" } }));
    expect(response.status).toBe(status);
    const { error } = await response.json();
    expect(error).toMatch(reason);
    expect(error).not.toContain("/tmp");
  });

  it("returns 416 for invalid local download ranges", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({
      id: "file_video",
      name: "demo.mp4",
      relativePath: "videos/demo.mp4",
      entryType: "FILE",
      mimeType: "video/mp4",
      storageNode: {
        id: "node_1",
        name: "本机存储",
        basePath: "/tmp/storage",
        driver: "LOCAL",
      },
    });

    const response = await GET(
      new Request("https://example.com/api/storage/local?path=videos%2Fdemo.mp4&nodeId=node_1", {
        headers: { range: "bytes=99-100" },
      }),
    );

    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */11");
  });

  it("returns 200 with RFC 5987 content-disposition for Chinese filename downloads", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({
      id: "file_cn",
      name: "新建文档.docx",
      relativePath: "新建文档.docx",
      entryType: "FILE",
      mimeType: null,
      storageNode: {
        id: "node_1",
        name: "本机存储",
        basePath: "/tmp/storage",
        driver: "LOCAL",
      },
    });

    const response = await GET(
      new Request(
        "https://example.com/api/storage/local?path=%E6%96%B0%E5%BB%BA%E6%96%87%E6%A1%A3.docx&nodeId=node_1",
      ),
    );

    expect(response.status).toBe(200);
    const cd = response.headers.get("content-disposition");
    expect(cd).toContain("filename*=UTF-8''");
    expect(cd).toContain(encodeURIComponent("新建文档.docx"));
  });
});
