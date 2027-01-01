import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  assertStorageAccessMock,
  connectMock,
  ssh,
  prismaMock,
  requireApiPermissionMock,
  sftpCreateReadStreamMock,
  sftpStatMock,
  sftpOpenMock,
  closeHandle,
  openSubsystem,
} = vi.hoisted(() => ({
  assertStorageAccessMock: vi.fn(() => Promise.resolve({ allowed: true })),
  connectMock: vi.fn(),
  ssh: { end: vi.fn() },
  prismaMock: {
    fileEntry: { findFirst: vi.fn() },
    storageNode: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
  },
  requireApiPermissionMock: vi.fn(),
  sftpCreateReadStreamMock: vi.fn(),
  sftpStatMock: vi.fn(),
  sftpOpenMock: vi.fn(),
  closeHandle: vi.fn(),
  openSubsystem: vi.fn(),
}));

// No symlinks on the mocked host: physical path == lexical path.
vi.mock("@/lib/ssh/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh/client")>()),
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
}));
vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Client: class MockClient extends EventEmitter {
      connect(config: unknown) {
        connectMock(config);
        queueMicrotask(() => this.emit("ready"));
      }
      sftp = openSubsystem;
      end = ssh.end;
    },
  };
});

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));
vi.mock("@/lib/storage/video-transcode", () => ({
  VIDEO_SEGMENT_SECONDS: 8,
  transcodeVideo: async ({ segment }: { segment: number }) => Buffer.from("segment " + segment),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/ssh/sftp-credentials", () => ({
  resolveStorageSshCredentials: vi.fn(() => ({
    host: "203.0.113.20",
    port: 2222,
    username: "deploy",
    password: "secret",
    privateKey: undefined,
    hostKeySha256: "a".repeat(64),
  })),
}));

import { GET } from "../route";

const session = {
  userId: "u_1",
  username: "admin",
  roles: ["admin"],
  mustChangePassword: false,
};

const sftpNode = {
  id: "node_1",
  name: "远端媒体库",
  driver: "SFTP",
  basePath: "/data/storage",
  host: null,
  port: null,
  username: null,
  serverId: "server_1",
  server: {
    id: "server_1",
    host: "203.0.113.20",
    port: 2222,
    username: "deploy",
    connectionType: "PASSWORD",
    password: "secret",
    sshKey: null,
  },
};

function streamWithData(data = "hello remote") {
  const stream = new PassThrough();
  queueMicrotask(() => {
    stream.end(data);
  });
  return stream;
}

const fileHandle = Buffer.from("file");

describe("/api/storage/sftp-download", () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    // One for each test: a download another test left unread closes its connection later.
    ssh.end = vi.fn();
    requireApiPermissionMock.mockResolvedValue({ session });
    prismaMock.storageNode.findUnique.mockResolvedValue(sftpNode);
    prismaMock.storageNode.findFirst.mockResolvedValue(sftpNode);
    assertStorageAccessMock.mockResolvedValue({ allowed: true });
    prismaMock.fileEntry.findFirst.mockResolvedValue(null);
    openSubsystem.mockImplementation(done => done(null, {
      realpath: (file: string, callback: (err: null, name: string) => void) => callback(null, file),
      end: vi.fn(),
      open: sftpOpenMock,
      fstat: sftpStatMock,
      close: closeHandle,
      createReadStream: sftpCreateReadStreamMock,
    }));
    sftpOpenMock.mockImplementation((_path, _flags, done) => done(null, fileHandle));
    sftpStatMock.mockImplementation((_handle: Buffer, callback: (err: Error | undefined, stats: unknown) => void) => {
      callback(undefined, { isFile: () => true, size: 12 });
    });
    sftpCreateReadStreamMock.mockImplementation(() => streamWithData());
  });

  it.each([false, true])("checks recycled ancestors before opening SSH (Windows OpenSSH: %s)", async windowsOpenSsh => {
    const { resolveStorageSshCredentials } = await import("@/lib/ssh/sftp-credentials");
    vi.mocked(resolveStorageSshCredentials).mockReturnValueOnce({ ...resolveStorageSshCredentials(sftpNode as never), windowsOpenSsh });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "deleted-path" });
    const response = await GET(
      new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4"),
    );

    expect(response.status).toBe(404);
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", isDeleted: true, relativePath: {
        in: ["movies", "movies/demo.mp4"], ...(windowsOpenSsh && { mode: "insensitive" }),
      } },
      select: { id: true },
    });
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("rejects a password node without a pin before realpath or any SSH authentication", async () => {
    const { resolveStorageSshCredentials } = await import("@/lib/ssh/sftp-credentials");
    const { resolveRemoteRealPath } = await import("@/lib/ssh/client");
    vi.mocked(resolveStorageSshCredentials).mockReturnValueOnce({ ...resolveStorageSshCredentials(sftpNode as never), hostKeySha256: null });
    const response = await GET(new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=test.txt"));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(resolveRemoteRealPath).not.toHaveBeenCalled();
    expect(connectMock).not.toHaveBeenCalled();
  });
  it.each(["subsystem", "open", "fstat"] as const)("bounds a stalled %s on timeout and request cancellation", async step => {
    vi.useFakeTimers();
    for (const reason of ["timeout", "cancel"]) {
      vi.clearAllMocks();
      const stalled = { subsystem: openSubsystem, open: sftpOpenMock, fstat: sftpStatMock }[step];
      stalled.mockImplementationOnce(() => {});
      const controller = new AbortController();
      const pending = GET(new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=test.txt", {
        signal: controller.signal,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(stalled).toHaveBeenCalledOnce();
      if (reason === "cancel") controller.abort();
      else await vi.advanceTimersByTimeAsync(15_000);
      expect((await pending).status).toBe(502);
      expect(ssh.end).toHaveBeenCalledOnce();
      expect(closeHandle).toHaveBeenCalledTimes(step === "fstat" ? 1 : 0);
      expect(sftpCreateReadStreamMock).not.toHaveBeenCalled();
    }
  });

  it("destroys a stalled download when the response reader cancels", async () => {
    const source = new PassThrough();
    sftpCreateReadStreamMock.mockReturnValueOnce(source);
    const response = await GET(new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=test.txt"));
    await response.body!.cancel();
    await vi.waitFor(() => expect(ssh.end).toHaveBeenCalledOnce());
    expect(source.destroyed).toBe(true);
  });

  it("absorbs multiple teardown errors from ssh2 when a stream is cancelled mid-read", async () => {
    const source = new PassThrough();
    sftpCreateReadStreamMock.mockReturnValueOnce(source);
    const response = await GET(new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=test.txt"));
    await response.body!.cancel();
    await vi.waitFor(() => expect(ssh.end).toHaveBeenCalledOnce());
    expect(() => {
      source.emit("error", new Error("No response from server (READ)"));
      source.emit("error", new Error("No response from server (CLOSE)"));
    }).not.toThrow();
  });

  it("streams full SFTP downloads through shared private headers", async () => {
    const response = await GET(
      new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-length")).toBe("12");
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toContain("inline");
    expect(sftpStatMock).toHaveBeenCalledWith(fileHandle, expect.any(Function));
    expect(sftpCreateReadStreamMock).toHaveBeenCalledWith("/data/storage/movies/demo.mp4", { handle: fileHandle });
    expect(assertStorageAccessMock).toHaveBeenCalledWith(expect.objectContaining({
      storageNodeId: "node_1",
      relativePath: "movies/demo.mp4",
      operation: "read",
    }));
  });

  it("returns 206 and opens the remote stream with byte range options", async () => {
    const response = await GET(
      new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4", {
        headers: { range: "bytes=2-5" },
      }),
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 2-5/12");
    expect(response.headers.get("content-length")).toBe("4");
    expect(sftpCreateReadStreamMock).toHaveBeenCalledWith("/data/storage/movies/demo.mp4", { handle: fileHandle, start: 2, end: 5 });
  });

  it("opens an authorized SFTP range for a low-quality segment and leaves attachments on the original range", async () => {
    const url = "https://example.com/api/storage/sftp-download?nodeId=node_1&path=demo.mp4&quality=low&segment=2";
    const headers = { range: "bytes=2-5" };
    const segment = await GET(new Request(url, { headers }));
    expect(segment.headers.get("content-type")).toBe("video/mp2t");
    expect(await segment.text()).toBe("segment 2");
    expect(sftpCreateReadStreamMock).toHaveBeenCalledWith("/data/storage/demo.mp4", { handle: fileHandle, start: 0, end: 11 });
    const attachment = await GET(new Request(url + "&download=true", { headers }));
    expect(attachment.headers.get("content-disposition")).toContain("attachment");
    expect(attachment.headers.get("content-range")).toBe("bytes 2-5/12");
    await attachment.body?.cancel();
  });

  it("returns 416 for unsatisfiable range without opening a data stream", async () => {
    const response = await GET(
      new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4", {
        headers: { range: "bytes=99-100" },
      }),
    );

    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */12");
    expect(sftpCreateReadStreamMock).not.toHaveBeenCalled();
    expect(ssh.end).toHaveBeenCalled();
  });

  it("rejects a padded final name before the query can trim it or open SSH", async () => {
    const response = await GET(new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=public%2Ffile%20"));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/空白|whitespace/) });
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("rejects paths outside the storage root before connecting", async () => {
    const response = await GET(
      new Request("https://example.com/api/storage/sftp-download?nodeId=node_1&path=..%2Fsecret.txt"),
    );

    expect(response.status).toBe(400);
    expect(connectMock).not.toHaveBeenCalled();
    expect(sftpStatMock).not.toHaveBeenCalled();
  });
});
