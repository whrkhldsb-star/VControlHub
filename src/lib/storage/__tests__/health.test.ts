import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, accessMock, statMock, listRemoteDirectoryMock } = vi.hoisted(() => ({
  prismaMock: {
    storageNode: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
    },
  },
  accessMock: vi.fn(),
  statMock: vi.fn(),
  listRemoteDirectoryMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
  isDatabaseUnavailableError: vi.fn(() => false),
}));

vi.mock("node:fs/promises", () => ({
  default: { access: accessMock, stat: statMock, readFile: vi.fn(), writeFile: vi.fn() },
  access: accessMock,
  stat: statMock,
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("@/lib/ssh/client", async () => ({
  usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly,
  listRemoteDirectory: listRemoteDirectoryMock,
}));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: vi.fn((value: string) => (value === "enc:v1:SECRET" ? "SECRET" : value)),
  decryptSshPrivateKey: vi.fn((value: string) => (value === "enc:v1:PRIVATE KEY" ? "PRIVATE KEY" : value)),
}));

import { checkStorageNodeHealth } from "../node-health";

describe("checkStorageNodeHealth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.storageNode.updateMany.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node-1", ...data });
      return { count: 1 };
    });
    prismaMock.storageNode.findFirst.mockResolvedValue({ id: "node-1", healthStatus: "HEALTHY", lastHealthError: null });
  });

  it("marks a LOCAL node healthy when its base path is an accessible directory", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      id: "node-1",
      driver: "LOCAL",
      basePath: "/srv/storage",
      host: null,
      port: null,
      username: null,
      server: null,
    });
    statMock.mockResolvedValueOnce({ isDirectory: () => true });
    accessMock.mockResolvedValueOnce(undefined);

    const result = await checkStorageNodeHealth("node-1");

    expect(result.healthStatus).toBe("HEALTHY");
    expect(result.lastHealthError).toBeNull();
    expect(accessMock).toHaveBeenCalledWith("/srv/storage", expect.any(Number));
    expect(prismaMock.storageNode.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      // Guarded by the probed root, not by updatedAt (which a rename or another probe moves).
      where: expect.objectContaining({ id: "node-1", basePath: "/srv/storage", driver: "LOCAL", host: null }),
      data: expect.objectContaining({ healthStatus: "HEALTHY", lastHealthError: null }),
    }));
  });

  it("marks a LOCAL node unhealthy when the base path is not a directory", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      id: "node-1",
      driver: "LOCAL",
      basePath: "/srv/storage-file",
      host: null,
      port: null,
      username: null,
      server: null,
    });
    statMock.mockResolvedValueOnce({ isDirectory: () => false });

    const result = await checkStorageNodeHealth("node-1");

    expect(result.healthStatus).toBe("UNHEALTHY");
    expect(result.lastHealthError).toMatch(/不是目录/);
    expect(accessMock).not.toHaveBeenCalled();
  });

  it("checks an SFTP node by listing its normalized remote base path", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      teamId: null,
      id: "node-1",
      driver: "SFTP",
      basePath: "/data/root/",
      host: "203.0.113.10",
      port: 2222,
      username: "deployer",
      server: { teamId: null, host: "server-host", port: 22, username: "root", password: null, sshKeyId: "key-1", sshKey: { teamId: null, privateKey: "PRIVATE KEY" } },
    });
    listRemoteDirectoryMock.mockResolvedValueOnce([]);

    const result = await checkStorageNodeHealth("node-1");

    expect(result.healthStatus).toBe("HEALTHY");
    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(expect.objectContaining({
      host: "203.0.113.10",
      port: 2222,
      username: "deployer",
      privateKey: "PRIVATE KEY",
      remotePath: "/data/root",
    }));
  });

  it("identifies an Agent-only cloud drive when checking its root", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      teamId: null,
      id: "node-1", driver: "SFTP", basePath: "/data", host: null, port: null, username: null,
      server: { teamId: null, id: "agent", managementMode: "AGENT", operatingSystem: "LINUX", host: "server", port: 22, username: "ops", connectionType: "PASSWORD", password: null },
    });
    listRemoteDirectoryMock.mockResolvedValueOnce([]);
    expect(await checkStorageNodeHealth("node-1")).toMatchObject({ transport: "Agent", healthStatus: "HEALTHY" });
    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(expect.objectContaining({ agentServerId: "agent", remotePath: "/data" }));
  });

  it("decrypts encrypted SFTP server credentials before health checks", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      teamId: null,
      id: "node-1",
      driver: "SFTP",
      basePath: "/data/root",
      host: null,
      port: null,
      username: null,
      server: { teamId: null, host: "server-host", port: 22, username: "root", password: "enc:v1:SECRET", sshKeyId: null, sshKey: null },
    });
    listRemoteDirectoryMock.mockResolvedValueOnce([]);

    await checkStorageNodeHealth("node-1");

    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(expect.objectContaining({
      host: "server-host",
      port: 22,
      username: "root",
      password: "SECRET",
    }));
  });

  it("marks an SFTP node unhealthy without leaking credentials when the remote check fails", async () => {
    prismaMock.storageNode.findUnique.mockResolvedValueOnce({
      teamId: null,
      id: "node-1",
      driver: "SFTP",
      basePath: "/data/root",
      host: null,
      port: null,
      username: null,
      server: { teamId: null, host: "server-host", port: 22, username: "root", password: "SECRET", sshKeyId: null, sshKey: null },
    });
    listRemoteDirectoryMock.mockRejectedValueOnce(new Error("Auth failed with SECRET"));

    const result = await checkStorageNodeHealth("node-1");

    expect(result.healthStatus).toBe("UNHEALTHY");
    expect(result.lastHealthError).toContain("Auth failed with [REDACTED]");
    expect(result.lastHealthError).not.toContain("SECRET");
  });

  it("keeps answering for a node edited while it was probed, and says not found only when it is gone", async () => {
    // A rename or a second probe finishing first moved updatedAt, and the probe answered "node not found".
    const node = { id: "node-1", driver: "LOCAL", basePath: "/srv/storage", host: null, port: null, username: null, server: null };
    statMock.mockResolvedValue({ isDirectory: () => true });
    accessMock.mockResolvedValue(undefined);
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce({ id: "node-1", name: "renamed", healthStatus: "UNKNOWN", lastHealthError: null });
    await expect(checkStorageNodeHealth("node-1")).resolves.toMatchObject({ id: "node-1", healthStatus: "UNKNOWN" });

    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(null);
    await expect(checkStorageNodeHealth("node-1")).rejects.toMatchObject({ status: 404 });
  });
});
