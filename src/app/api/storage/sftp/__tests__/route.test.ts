import { describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  assertStorageAccessMock,
  prismaMock,
  listRemoteDirectoryMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  assertStorageAccessMock: vi.fn<
    () => Promise<{ allowed: boolean; reason?: string }>
  >(() => Promise.resolve({ allowed: true })),
  prismaMock: {
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn(async (): Promise<{ relativePath: string }[]> => []) },
    storageNode: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
  },
  listRemoteDirectoryMock: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: (value: string) => `decrypted-password:${value}`,
  decryptSshPrivateKey: (value: string) => `decrypted:${value}`,
}));

vi.mock("@/lib/ssh/client", () => ({
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  listRemoteDirectory: listRemoteDirectoryMock,
}));

import { GET } from "../route";

function request(path = "/") {
  const params = new URLSearchParams({ nodeId: "node_1", path });
  return new Request(
    `https://example.com/api/storage/sftp?${params.toString()}`,
  );
}

function mockSftpNode(overrides: Record<string, unknown> = {}) {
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
      sshKey: { teamId: null, privateKey: "PRIVATE KEY" },
    },
    ...overrides,
  };
  prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
  prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
}

describe("/api/storage/sftp", () => {
  it("rejects a padded directory name before listing", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null },
    });
    mockSftpNode();
    const response = await GET(request("public "));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/空白|whitespace/) });
    expect(listRemoteDirectoryMock).not.toHaveBeenCalled();
  });

  it("omits a recycled physical child while keeping its similar-looking sibling", async () => {
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "reader", username: "reader", roles: ["admin"], currentTeamId: null },
    });
    mockSftpNode();
    listRemoteDirectoryMock.mockResolvedValueOnce([{ name: "old" }, { name: "older" }]);
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([{ relativePath: "docs/old" }]);
    const response = await GET(request("docs"));
    expect(response.status).toBe(200);
    expect((await response.json()).entries).toEqual([{ name: "older" }]);
    expect(prismaMock.fileEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { storageNodeId: "node_1", isDeleted: true, relativePath: { in: ["docs/old", "docs/older"] } },
    }));
  });

  it("checks the spelling of every directory ancestor on a verified Windows endpoint", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "reader", username: "reader", roles: ["admin"], currentTeamId: null },
    });
    mockSftpNode({
      basePath: "/C:/Data",
      server: {
        teamId: null, id: "srv_1", operatingSystem: "WINDOWS", host: "203.0.113.10", port: 3389,
        username: "reader", connectionType: "PASSWORD", password: "ENCRYPTED", hostKeySha256: "registered-pin",
      },
    });
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ id: "recycled-directory" });
    const response = await GET(request("Docs/Reports"));
    expect(response.status).toBe(404);
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", isDeleted: true, relativePath: { in: ["Docs", "Docs/Reports"], mode: "insensitive" } },
      select: { id: true },
    });
    expect(listRemoteDirectoryMock).not.toHaveBeenCalled();
  });

  it("lists a remote directory through the canonical storage API", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null },
    });
    mockSftpNode();
    listRemoteDirectoryMock.mockResolvedValueOnce([
      {
        name: "logs",
        longname: "drwxr-xr-x logs",
        type: "directory",
        size: 4096,
        modifyTime: 1,
        accessTime: 1,
      },
    ]);

    const response = await GET(request("/"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      nodeId: "node_1",
      nodeName: "remote",
      remotePath: "/",
      entries: [{ name: "logs", type: "directory" }],
    });
    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.113.10",
        port: 22,
        username: "root",
        privateKey: "decrypted:PRIVATE KEY",
        enforceHostKeyPin: true,
        remotePath: "/data/files",
      }),
    );
  });

  it("returns the browser-facing relative path while using the normalized absolute path for SSH", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null },
    });
    mockSftpNode();
    listRemoteDirectoryMock.mockResolvedValueOnce([]);

    const response = await GET(request("/logs//reports/"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      remotePath: "/logs//reports/",
    });
    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({ remotePath: "/data/files/logs/reports" }),
    );
    expect(assertStorageAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storageNodeId: "node_1",
        relativePath: "logs/reports",
        operation: "read",
      }),
    );
  });

  it("refuses a parent segment before asking for access or opening a connection", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null },
    });
    mockSftpNode();

    const response = await GET(request("/logs/../reports"));

    expect(response.status).toBe(400);
    expect(assertStorageAccessMock).not.toHaveBeenCalled();
    expect(listRemoteDirectoryMock).not.toHaveBeenCalled();
  });

  it("decrypts password-based VPS credentials before listing a remote directory", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "alice", roles: ["admin"], currentTeamId: null },
    });
    mockSftpNode({
      server: {
        teamId: null,
        id: "srv_1",
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        password: "ENCRYPTED PASSWORD",
        sshKey: null,
      },
    });
    listRemoteDirectoryMock.mockResolvedValueOnce([]);

    const response = await GET(request("/"));

    expect(response.status).toBe(200);
    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        password: "decrypted-password:ENCRYPTED PASSWORD",
        privateKey: undefined,
      }),
    );
  });
});
