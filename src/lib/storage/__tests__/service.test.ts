import { localRootIdentity, localPathVersion } from "../local-identity";
import { ConflictError } from "@/lib/errors";
import {
  mkdir,
  mkdtemp,
  rm,
  readFile as readFileToDisk,
  readdir,
  writeFile as writeFileToDisk,
} from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

const { mockPrisma, listRemoteDirectoryMock, statRemoteEntryMock, assertStorageAccessMock } =
  vi.hoisted(() => ({
    mockPrisma: {
      $executeRaw: vi.fn(),
      shareLink: { updateMany: vi.fn(), count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
      mediaItem: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      $queryRaw: vi.fn(async () => [{ id: "bound-server" }]),
      storageNode: {
        updateMany: vi.fn(),
        deleteMany: vi.fn(),
        create: vi.fn(),
        findMany: vi.fn(),
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      },
      server: {
        findFirst: vi.fn(),
      },
      fileEntry: {
        updateMany: vi.fn(),
        deleteMany: vi.fn(async () => ({ count: 0 })),
        count: vi.fn(),
        create: vi.fn(),
        findMany: vi.fn(),
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        update: vi.fn(),
      },
    },
    listRemoteDirectoryMock: vi.fn(),
    statRemoteEntryMock: vi.fn(),
    assertStorageAccessMock: vi.fn(async (): Promise<{ allowed: boolean; reason?: string; releaseQuotaGuard?: () => Promise<void> }> => ({ allowed: true })),
  }));
// Default-node changes run in a transaction; the mock runs it against itself.
Object.assign(mockPrisma, { $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(mockPrisma)) });

vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => async () => {} }));
vi.mock("../service-statistics", () => ({
  getFileIndexStatistics: vi.fn(async () => ({totalEntries:1208,deletedEntries:0,previewableEntries:1,remoteDirectoryCount:2})),
}));

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
  isUniqueViolation: (e: unknown) =>
    typeof e === "object" && e !== null && "code" in e && (e as { code?: string }).code === "P2002",
  isDatabaseUnavailableError: vi.fn(() => false),
}));
vi.mock("@/lib/ssh/client", () => ({
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  listRemoteDirectory: listRemoteDirectoryMock,
  statRemoteEntry: statRemoteEntryMock,
}));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  lockStorageWriteAccess: async (input: { measureRestore?: () => Promise<unknown> }) => {
    const access = await assertStorageAccessMock();
    if (access.allowed) await input.measureRestore?.();
    return Object.assign(access, { assertHeld: vi.fn(), signal: new AbortController().signal });
  },
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => vi.fn(async () => undefined)),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: (value: string) => `decrypted:${value}`,
  decryptSshPrivateKey: (value: string) => `decrypted:${value}`,
}));
import {
  createFileEntry,
  createStorageNode,
  deleteStorageNode,
  checkStorageNodeHealth,
  getLocalEditableFileDraft,
  getStorageOverview,
  listDeletedFileEntries,
  listFileEntries,
  listStorageNodes,
  restoreFileEntry,
  saveLocalEditableFileDraft,
  updateStorageNode,
} from "@/lib/storage/service";
import { prisma } from "@/lib/db";
import { tenantStorageBasePath } from "@/lib/storage/path-utils";

describe("storage service", () => {
  const storageSession = {
    userId: "u_1",
    username: "admin",
    roles: ["admin"],
  } as any;
  const teamStorageSession = {
    userId: "u_1",
    roles: ["operator"],
    currentTeamId: "team-1",
  } as any;
  it("rejects tenant-managed local roots outside the workspace namespace", async () => {
    vi.clearAllMocks();
    await expect(createStorageNode({
      name: "Other tenant",
      driver: "LOCAL",
      basePath: tenantStorageBasePath("team-2"),
    }, teamStorageSession)).rejects.toThrow();
    expect(prisma.storageNode.create).not.toHaveBeenCalled();
  });
  it("creates a local default storage node", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.updateMany).mockResolvedValue({ count: 0 });
    vi.mocked(prisma.storageNode.create).mockResolvedValueOnce({
      id: "node_1",
      name: "主控本机",
      driver: "LOCAL",
      isDefault: true,
      basePath: "/srv/whrkhldsb/storage",
      host: null,
      port: null,
      username: null,
      serverId: null,
      directAccessMode: "PROXY",
      publicBaseUrl: null,
      directAccessExpiresSeconds: 300,
      server: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const result = await createStorageNode({
      name: "主控本机",
      driver: "LOCAL",
      basePath: "/srv/whrkhldsb/storage",
      isDefault: true,
    });

    expect(prisma.storageNode.updateMany).toHaveBeenCalledWith({
      where: { teamId: null, id: { not: "node_1" } },
      data: { isDefault: false },
    });
    expect(result.connectionSummary).toContain(
      "本地存储：/srv/whrkhldsb/storage",
    );
    expect(result.directAccess.mode).toBe("managed-download");
  });

  it("retires defaults only in the selected workspace for a platform administrator", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.create).mockResolvedValueOnce({
      id: "node_team_1", teamId: "team-1", name: "Team storage", driver: "SFTP",
      isDefault: true, basePath: "/data/team-1", host: "203.0.113.12", port: 22,
      username: "root", serverId: "srv_team_1", directAccessMode: "PROXY",
      publicBaseUrl: null, directAccessExpiresSeconds: 300, server: null,
      createdAt: new Date(), updatedAt: new Date(),
    } as any);
    vi.mocked(prisma.server.findFirst).mockResolvedValueOnce({ id: "srv_team_1" } as any);

    await createStorageNode({
      name: "Team storage", driver: "SFTP", basePath: "/data/team-1",
      host: "203.0.113.12", serverId: "srv_team_1", isDefault: true,
    }, { ...storageSession, currentTeamId: "team-1" });

    expect(prisma.storageNode.updateMany).toHaveBeenCalledWith({
      where: { teamId: "team-1", id: { not: "node_team_1" } },
      data: { isDefault: false },
    });
  });

  it("creates an sftp node with managed-download strategy", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.create).mockResolvedValueOnce({
      id: "node_2",
      name: "香港媒体库",
      driver: "SFTP",
      isDefault: false,
      basePath: "/data/media",
      host: "203.0.113.11",
      port: 22,
      username: "root",
      serverId: "srv_1",
      directAccessMode: "DIRECT",
      publicBaseUrl: "https://cdn.example.com/media",
      directAccessExpiresSeconds: 900,
      server: {
        id: "srv_1",
        name: "hk-media-1",
        host: "203.0.113.11",
        port: 22,
        username: "root",
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const result = await createStorageNode({
      name: "香港媒体库",
      driver: "SFTP",
      basePath: "/data/media",
      isDefault: false,
      host: "203.0.113.11",
      port: 22,
      username: "root",
      serverId: "srv_1",
    });

    expect(result.connectionSummary).toContain(
      "SFTP 存储：root@203.0.113.11:22（绑定服务器 hk-media-1），根目录 /data/media",
    );
    expect(result.directAccess.mode).toBe("direct-url");
    expect(result.directAccess.description).toContain(
      "存储服务器直连",
    );
  });

  it("rejects binding a second storage node to the same server with a business error", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findUnique).mockResolvedValueOnce({ id: "node_existing" } as any);

    await expect(
      createStorageNode({
        name: "duplicate server node",
        driver: "SFTP",
        basePath: "/data/duplicate",
        serverId: "srv_1",
      }),
    ).rejects.toThrow("该服务器已经绑定了云盘");
    expect(prisma.storageNode.create).not.toHaveBeenCalled();
  });

  it("lists file entries with preview flags and direct access strategy", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findMany).mockResolvedValueOnce([
      {
        id: "file_1",
        name: "demo.mp4",
        entryType: "FILE",
        mimeType: "video/mp4",
        size: BigInt(1024),
        checksumSha256: null,
        relativePath: "videos/demo.mp4",
        storageNodeId: "node_2",
        parentId: null,
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        storageNode: {
          id: "node_2",
          name: "香港媒体库",
          driver: "SFTP",
          basePath: "/data/media",
          host: "203.0.113.11",
          port: 22,
          username: "root",
          directAccessMode: "DIRECT",
          publicBaseUrl: "https://cdn.example.com/media",
          directAccessExpiresSeconds: 900,
          server: {
            id: "srv_1",
            name: "hk-media-1",
            host: "203.0.113.11",
            port: 22,
          },
        },
      } as any,
    ]);

    const result = await listFileEntries();

    expect(result[0]?.previewable).toBe(true);
    expect(result[0]?.directAccess.mode).toBe("direct-url");
    expect(result[0]?.directAccess.href).toContain(
      "/api/storage/direct-access",
    );
    expect(result[0]?.sizeLabel).toBe("1.0 KB");
  });

  it("marks editable SFTP text files for the remote editor", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findMany).mockResolvedValueOnce([
      {
        id: "file_sftp_text",
        name: "app.conf",
        entryType: "FILE",
        mimeType: "text/plain",
        size: BigInt(12),
        checksumSha256: null,
        relativePath: "etc/app.conf",
        storageNodeId: "node_2",
        parentId: null,
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        storageNode: {
          id: "node_2",
          name: "远端配置",
          driver: "SFTP",
          basePath: "/data",
          host: "203.0.113.11",
          port: 22,
          username: "root",
          directAccessMode: "PROXY",
          publicBaseUrl: null,
          directAccessExpiresSeconds: 300,
          server: null,
        },
      } as any,
    ]);

    const result = await listFileEntries();

    expect(result[0]?.localEditable).toBe(true);
  });

  it("applies take / skip / cursor to visible file ids before hydrating the page", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findMany).mockResolvedValueOnce([
      {
        id: "file_paginated",
        name: "page.mp4",
        entryType: "FILE",
        mimeType: "video/mp4",
        size: BigInt(2048),
        checksumSha256: null,
        relativePath: "videos/page.mp4",
        storageNodeId: "node_2",
        parentId: null,
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        storageNode: {
          id: "node_2",
          name: "香港媒体库",
          driver: "SFTP",
          basePath: "/data/media",
          host: null,
          port: null,
          username: null,
          serverId: null,
          directAccessMode: "PROXY",
          publicBaseUrl: null,
          directAccessExpiresSeconds: 300,
          server: null,
        },
      } as any,
    ]);

    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "file_paginated" }]);
    const result = await listFileEntries(undefined, { take: 25, skip: 10, cursor: "file_seed" });

    expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({
      values: expect.arrayContaining(["file_seed", 25, 11]),
    }));
    expect(prisma.fileEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { isDeleted: false, id: { in: ["file_paginated"] } },
      orderBy: [{ entryType: "asc" }, { relativePath: "asc" }, { id: "asc" }],
    }));
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("file_paginated");
  });

  it("uses cursor without skip when no skip is requested", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findMany).mockResolvedValueOnce([]);

    await listFileEntries(undefined, { cursor: "file_seed" });

    expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({
      values: expect.arrayContaining(["file_seed", 1000, 0]),
    }));
  });

  it("passes pagination options through listDeletedFileEntries to findMany", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findMany).mockResolvedValueOnce([]);

    await listDeletedFileEntries("node_1", { take: 5, cursor: "deleted_seed" });

    const callArgs = vi.mocked(prisma.fileEntry.findMany).mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect(callArgs).toMatchObject({
      where: { isDeleted: true, storageNodeId: "node_1" },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 5,
      cursor: { id: "deleted_seed" },
    });
    expect("skip" in callArgs ? callArgs.skip : undefined).toBeUndefined();
  });

  it("builds storage overview stats", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findMany).mockResolvedValueOnce([
      {
        id: "node_1",
        name: "主控本机",
        driver: "LOCAL",
        isDefault: true,
        basePath: "/srv/whrkhldsb/storage",
        host: null,
        port: null,
        username: null,
        serverId: null,
        directAccessMode: "PROXY",
        publicBaseUrl: null,
        directAccessExpiresSeconds: 300,
        server: null,
        _count: { fileEntries: 1208 },
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any,
    ]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "dir_1" }, { id: "file_1" }]);
    vi.mocked(prisma.fileEntry.findMany)
      .mockResolvedValueOnce([]) // The deleted listing runs in parallel with visible id selection.
      .mockResolvedValueOnce([
        {
          id: "dir_1",
          name: "archives",
          entryType: "DIRECTORY",
          mimeType: "inode/directory",
          size: null,
          checksumSha256: null,
          relativePath: "archives",
          storageNodeId: "node_1",
          parentId: null,
          isDeleted: false,
          createdAt: new Date(),
          updatedAt: new Date(),
          storageNode: {
            id: "node_1",
            name: "主控本机",
            driver: "LOCAL",
            basePath: "/srv/whrkhldsb/storage",
            host: null,
            port: null,
            username: null,
            server: null,
          },
        } as any,
        {
          id: "file_1",
          name: "cover.jpg",
          entryType: "FILE",
          mimeType: "image/jpeg",
          size: BigInt(128),
          checksumSha256: null,
          relativePath: "archives/2026/cover.jpg",
          storageNodeId: "node_1",
          parentId: null,
          isDeleted: false,
          createdAt: new Date(),
          updatedAt: new Date(),
          storageNode: {
            id: "node_1",
            name: "主控本机",
            driver: "LOCAL",
            basePath: "/srv/whrkhldsb/storage",
            host: null,
            port: null,
            username: null,
            server: null,
          },
        } as any,
      ]);

    const result = await getStorageOverview({ userId: "admin", roles: ["admin" as const], currentTeamId: null });

    expect(result.stats.totalNodes).toBe(1);
    expect(result.stats.totalEntries).toBe(1208);
    expect(result.stats.defaultNodeName).toBe("主控本机");
    expect(result.stats.previewableEntries).toBe(1);
    expect(
      result.remoteDirectories.map((directory: any) => directory.path),
    ).toEqual(["archives", "archives/2026"]);
    expect(result.stats.remoteDirectoryCount).toBe(2);
  });

  it("updates nullable SFTP connection fields when they are cleared in the edit form", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findUnique).mockResolvedValueOnce({
      id: "node_2",
      name: "远端存储",
      driver: "SFTP",
      isDefault: false,
      basePath: "/data/media",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      serverId: "srv_1",
      directAccessMode: "DIRECT",
      publicBaseUrl: "https://cdn.example.com/media",
      directAccessExpiresSeconds: 600,
      server: {
        id: "srv_1",
        name: "old",
        host: "203.0.113.10",
        port: 22,
        username: "root",
      },
    } as any);
    vi.mocked(prisma.storageNode.updateMany).mockResolvedValueOnce({ count: 1 } as any);
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce({
      id: "node_2", _count: { shareLinks: 1 },
    } as any);

    await updateStorageNode({
      storageNodeId: "node_2",
      driver: "LOCAL",
      serverId: null,
      host: null,
      username: null,
      directAccessMode: "PROXY",
      publicBaseUrl: "",
    });

    expect(prisma.storageNode.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "node_2", isDefault: false, driver: "SFTP", basePath: "/data/media" }),
        data: expect.objectContaining({
          driver: "LOCAL",
          serverId: null,
          host: null,
          username: null,
          directAccessMode: "PROXY",
          publicBaseUrl: null,
        }),
      }),
    );
    const [write] = vi.mocked(prisma.storageNode.updateMany).mock.calls[0]!;
    expect(write?.data).not.toHaveProperty("isDefault");
  });

  it.each([
    { basePath: "/new" }, { host: "new.test" }, { port: 2222 }, { serverId: "other" }, { username: "other" }, { driver: "LOCAL" as const },
  ])("revokes active public links in the node update transaction for %j", async (change) => {
    vi.clearAllMocks();
    const current = {
      id: "n", driver: "SFTP" as const, name: "Node", teamId: null, basePath: "/old", isDefault: false,
      host: "old.test", port: 22, username: "user", serverId: "srv_old", webdavConfigEncrypted: null,
      directAccessMode: "PROXY", publicBaseUrl: null, directAccessExpiresSeconds: 300,
    };
    mockPrisma.storageNode.findUnique.mockResolvedValueOnce(current);
    mockPrisma.storageNode.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.storageNode.findFirst.mockResolvedValueOnce({ ...current, ...change, _count: { shareLinks: 2 } });
    await updateStorageNode({ storageNodeId: "n", ...change });
    expect(mockPrisma.shareLink.updateMany).toHaveBeenCalledWith({
      where: { storageNodeId: "n", revokedAt: null }, data: { revokedAt: expect.any(Date) },
    });
    mockPrisma.shareLink.updateMany.mockClear();
    mockPrisma.storageNode.findUnique.mockResolvedValueOnce(current);
    mockPrisma.storageNode.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.storageNode.findFirst.mockResolvedValueOnce({ ...current, _count: { shareLinks: 2 } });
    await updateStorageNode({ storageNodeId: "n", name: "Display name" });
    expect(mockPrisma.shareLink.updateMany).not.toHaveBeenCalled();
  });

  it("rejects switching a remote node to local storage outside its workspace", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce({
      id: "node_remote",
      driver: "SFTP",
      isDefault: false,
      basePath: "/data/media",
      server: null,
    } as any);

    await expect(updateStorageNode({
      storageNodeId: "node_remote",
      driver: "LOCAL",
    }, teamStorageSession)).rejects.toThrow();
    expect(prisma.storageNode.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the current default node until another node is promoted", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findUnique).mockResolvedValueOnce({
      id: "node_default",
      name: "Local default",
      driver: "LOCAL",
      isDefault: true,
      basePath: "/srv/storage",
      server: null,
    } as any);
    vi.mocked(prisma.storageNode.findUnique).mockResolvedValueOnce({
      id: "node_default",
      name: "Local default",
      driver: "LOCAL",
      isDefault: true,
      basePath: "/srv/storage",
      server: null,
    } as any);

    await expect(updateStorageNode({
      storageNodeId: "node_default",
      isDefault: false,
    })).rejects.toThrow(/默认存储节点/);

    await expect(updateStorageNode({
      storageNodeId: "node_default",
      driver: "SFTP",
      host: "203.0.113.20",
    })).rejects.toThrow(/默认存储节点/);
    expect(prisma.storageNode.updateMany).not.toHaveBeenCalled();
  });

  it("blocks deleting the default node even when it has no files", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce({
      id: "node_default",
      isDefault: true,
      fileEntries: [],
    } as any);

    await expect(deleteStorageNode("node_default")).rejects.toThrow(
      /默认存储节点/,
    );
    expect(vi.mocked(prisma.$queryRaw).mock.calls[0]?.[0]).toEqual(expect.arrayContaining([expect.stringContaining("FOR UPDATE")]));
    expect(prisma.storageNode.deleteMany).not.toHaveBeenCalled();
  });

  // Removing a node is an unmount. It used to refuse while any file was indexed, so a mounted
  // disk had to be emptied (its data destroyed) before the hub would forget it.
  it("unmounts a non-default node with indexed files: drops its index rows in the transaction, nothing else", async () => {
    vi.clearAllMocks();
    mockPrisma.storageNode.findFirst.mockResolvedValueOnce({ id: "n", isDefault: false, serverId: null, agentFileShare: null });
    mockPrisma.shareLink.count.mockResolvedValueOnce(0);
    mockPrisma.fileEntry.deleteMany.mockResolvedValueOnce({ count: 1208 });
    mockPrisma.storageNode.deleteMany.mockResolvedValueOnce({ count: 1 });

    await expect(deleteStorageNode("n")).resolves.toEqual({ deleted: true, removedIndexEntries: 1208 });

    expect(prisma.$transaction).toHaveBeenCalledOnce();
    // Every row of the node, live and recycled; never a per-file delete that would reach the bytes.
    expect(mockPrisma.fileEntry.deleteMany).toHaveBeenCalledWith({ where: { storageNodeId: "n" } });
    expect(mockPrisma.fileEntry.count).not.toHaveBeenCalled();
    expect(mockPrisma.storageNode.deleteMany).toHaveBeenCalledWith({ where: { id: "n", isDefault: false } });
    // Locked first, then checked, then emptied, then removed.
    const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0]!;
    expect(order(mockPrisma.$queryRaw)).toBeLessThan(order(mockPrisma.storageNode.findFirst));
    expect(order(mockPrisma.storageNode.findFirst)).toBeLessThan(order(mockPrisma.shareLink.count));
    expect(order(mockPrisma.shareLink.count)).toBeLessThan(order(mockPrisma.fileEntry.deleteMany));
    expect(order(mockPrisma.fileEntry.deleteMany)).toBeLessThan(order(mockPrisma.storageNode.deleteMany));
    expect(listRemoteDirectoryMock).not.toHaveBeenCalled();
  });

  it("refuses to remove a node that still has active share links and names them", async () => {
    vi.clearAllMocks();
    mockPrisma.storageNode.findFirst.mockResolvedValueOnce({ id: "n", isDefault: false, serverId: null, agentFileShare: null });
    mockPrisma.shareLink.count.mockResolvedValueOnce(2);
    mockPrisma.shareLink.findMany.mockResolvedValueOnce([{ name: "季度报告.pdf", path: "docs/q3.pdf" }, { name: null, path: "media/clip.mp4" }] as never);

    await expect(deleteStorageNode("n")).rejects.toThrow(/2 个有效的分享链接（季度报告\.pdf, media\/clip\.mp4）/);

    // Only links a visitor can still open count: not revoked, not past their expiry.
    expect(mockPrisma.shareLink.count).toHaveBeenCalledWith({
      where: { storageNodeId: "n", revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] },
    });
    expect(mockPrisma.fileEntry.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.storageNode.deleteMany).not.toHaveBeenCalled();
  });

  it("does not remove a node that became the default while the request waited for its lock", async () => {
    vi.clearAllMocks();
    mockPrisma.storageNode.findFirst.mockResolvedValueOnce({ id: "n", isDefault: false, serverId: null, agentFileShare: null });
    mockPrisma.shareLink.count.mockResolvedValueOnce(0);
    mockPrisma.storageNode.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(deleteStorageNode("n")).rejects.toThrow(/默认存储节点/);
  });

  // A storage node holds no SSH credential; without a bound server it can never sign in.
  it("refuses to create an SFTP node from a remote host alone", async () => {
    vi.clearAllMocks();
    await expect(createStorageNode({ name: "Host only", driver: "SFTP", basePath: "/data", host: "203.0.113.40", username: "root" }))
      .rejects.toThrow(/必须绑定一台服务器[\s\S]*\/servers/);
    expect(prisma.storageNode.create).not.toHaveBeenCalled();
  });

  it("keeps a legacy host-only SFTP row renamable but refuses to repoint it or to unbind a bound node", async () => {
    vi.clearAllMocks();
    const legacy = {
      id: "legacy", driver: "SFTP" as const, name: "Old", teamId: null, basePath: "/data", isDefault: false,
      host: "old.test", port: 22, username: "user", serverId: null, webdavConfigEncrypted: null,
      directAccessMode: "PROXY", publicBaseUrl: null, directAccessExpiresSeconds: 300, server: null, agentFileShare: null,
    };
    mockPrisma.storageNode.findUnique.mockResolvedValueOnce(legacy);
    mockPrisma.storageNode.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.storageNode.findFirst.mockResolvedValueOnce({ ...legacy, name: "Renamed", _count: { shareLinks: 0 } });
    await expect(updateStorageNode({ storageNodeId: "legacy", name: "Renamed" })).resolves.toMatchObject({ name: "Renamed" });

    mockPrisma.storageNode.updateMany.mockClear();
    mockPrisma.storageNode.findUnique.mockResolvedValueOnce(legacy);
    await expect(updateStorageNode({ storageNodeId: "legacy", host: "new.test" })).rejects.toThrow(/必须绑定一台服务器/);

    mockPrisma.storageNode.findUnique.mockResolvedValueOnce({ ...legacy, id: "bound", host: null, serverId: "srv_1" });
    await expect(updateStorageNode({ storageNodeId: "bound", serverId: null, host: "203.0.113.9" })).rejects.toThrow(/必须绑定一台服务器/);

    mockPrisma.storageNode.findUnique.mockResolvedValueOnce({ ...legacy, id: "local", driver: "LOCAL", host: null });
    await expect(updateStorageNode({ storageNodeId: "local", driver: "SFTP", host: "203.0.113.9" })).rejects.toThrow(/必须绑定一台服务器/);
    expect(mockPrisma.storageNode.updateMany).not.toHaveBeenCalled();
  });

  it("normalizes safe public direct-access URLs before storage-node persistence", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.create).mockResolvedValueOnce({
      id: "node_ipv6",
      name: "IPv6 直连库",
      driver: "SFTP",
      isDefault: false,
      basePath: "/data/media",
      host: "2001:4860:4860::8888",
      port: 22,
      username: "root",
      serverId: "srv_ipv6",
      directAccessMode: "DIRECT",
      publicBaseUrl: "http://[2001:4860:4860::8888]:31888/files",
      directAccessExpiresSeconds: 900,
      server: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    await createStorageNode({
      name: "IPv6 直连库",
      driver: "SFTP",
      basePath: "/data/media",
      host: "2001:4860:4860::8888",
      serverId: "srv_ipv6",
      directAccessMode: "DIRECT",
      publicBaseUrl: " http://[2001:4860:4860::8888]:31888/files/ ",
      directAccessExpiresSeconds: 900,
    });

    expect(prisma.storageNode.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          publicBaseUrl: "http://[2001:4860:4860::8888]:31888/files",
        }),
      }),
    );
  });

  it("scopes listStorageNodes with activeCustomerTeamWhere for non-admin sessions", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findMany).mockResolvedValueOnce([]);

    await listStorageNodes({
      userId: "u_member",
      roles: ["operator"],
      currentTeamId: "team_ops",
    });

    expect(prisma.storageNode.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ teamId: "team_ops", OR: expect.any(Array) }),
      }),
    );
  });

  it("lists every live customer's nodes for administrators viewing all customers, but no archived customer's", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findMany).mockResolvedValueOnce([]);

    await listStorageNodes({
      userId: "u_admin",
      roles: ["admin"],
      currentTeamId: null,
    });

    // No customer filter, only the archived-owner exclusion (unassigned nodes stay listed).
    expect(prisma.storageNode.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { team: { isNot: { deletedAt: { not: null } } } },
      }),
    );
  });

  it("stamps teamId on createStorageNode when session has currentTeamId", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.create).mockResolvedValueOnce({
      id: "node_team",
      name: "team node",
      driver: "LOCAL",
      isDefault: false,
      basePath: tenantStorageBasePath("team_ops"),
      host: null,
      port: null,
      username: null,
      serverId: null,
      directAccessMode: "PROXY",
      publicBaseUrl: null,
      directAccessExpiresSeconds: 300,
      server: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    await createStorageNode(
      {
        name: "team node",
        driver: "LOCAL",
        basePath: tenantStorageBasePath("team_ops"),
        isDefault: false,
      },
      {
        userId: "u_member",
        roles: ["operator"],
        currentTeamId: "team_ops",
      },
    );

    expect(prisma.storageNode.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          teamId: "team_ops",
        }),
      }),
    );
  });

  it("creates file metadata entries", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce(null);
    vi.mocked(prisma.fileEntry.create).mockResolvedValueOnce({
      id: "file_2",
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(12),
      checksumSha256: null,
      relativePath: "docs/notes.txt",
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const result = await createFileEntry({
      storageNodeId: "node_1",
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: 12,
      relativePath: "docs/notes.txt",
    });

    expect(result.name).toBe("notes.txt");
    expect(prisma.fileEntry.create).toHaveBeenCalled();
  });

  it("refuses to revive a soft-deleted file metadata entry: the recycle bin holds that path", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce({
      id: "deleted-folder",
      isDeleted: true,
    } as any);

    // Reviving silently made the recycle-bin entry vanish; uploads and moves already answer 409 here.
    await expect(createFileEntry({
      storageNodeId: "node_1",
      name: "docs",
      entryType: "DIRECTORY",
      mimeType: "inode/directory",
      relativePath: "docs",
    })).rejects.toBeInstanceOf(ConflictError);

    expect(prisma.fileEntry.create).not.toHaveBeenCalled();
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("rejects duplicate active file metadata entries", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce({
      id: "active-folder",
      isDeleted: false,
    } as any);

    await expect(
      createFileEntry({
        storageNodeId: "node_1",
        name: "docs",
        entryType: "DIRECTORY",
        mimeType: "inode/directory",
        relativePath: "docs",
      }),
    ).rejects.toThrow(/Path already exists: docs|路径已存在：docs/);
    expect(prisma.fileEntry.create).not.toHaveBeenCalled();
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });

  it("loads editable local file drafts from local storage", async () => {
    vi.clearAllMocks();
    const tempRoot = await mkdtemp(path.join(tmpdir(), "storage-editable-"));
    const relativePath = "docs/notes.txt";
    const absolutePath = path.join(tempRoot, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFileToDisk(absolutePath, "hello world", "utf8");

    vi.mocked(prisma.fileEntry.findUnique).mockResolvedValueOnce({
      id: "file_3",
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(12),
      checksumSha256: null,
      relativePath,
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date("2026-04-20T01:02:03.000Z"),
      storageNode: {
        id: "node_1",
        name: "主控本机",
        driver: "LOCAL",
        basePath: tempRoot,
      },
    } as any);

    try {
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      const result = await getLocalEditableFileDraft({
        fileEntryId: "file_3",
        session: storageSession,
      });

      expect(result).toMatchObject({
        fileEntryId: "file_3",
        name: "notes.txt",
        relativePath,
        content: "hello world",
        byteSize: 11,
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects editable drafts without a matching storage path grant", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findUnique).mockResolvedValueOnce({
      id: "file_denied",
      name: "secret.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(6),
      checksumSha256: null,
      relativePath: "private/secret.txt",
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      storageNode: {
        id: "node_1",
        name: "主控本机",
        driver: "LOCAL",
        basePath: "/tmp/storage-denied",
      },
    } as any);
    assertStorageAccessMock.mockResolvedValueOnce({
      allowed: false,
      reason: "no_access",
    });

    await expect(
      getLocalEditableFileDraft({
        fileEntryId: "file_denied",
        session: storageSession,
      }),
      // Denial codes render localized copy via storageAccessDeniedCopy.
    ).rejects.toThrow("没有此存储节点或路径的访问授权");
    expect(assertStorageAccessMock).toHaveBeenCalledWith({
      session: storageSession,
      storageNodeId: "node_1",
      relativePath: "private/secret.txt",
      operation: "read",
      writeBytes: undefined,
    });
  });

  it("hides editable drafts below a recycled folder and rechecks before a waiting save", async () => {
    vi.clearAllMocks();
    const root = await mkdtemp(path.join(tmpdir(), "storage-editable-recycle-"));
    const relativePath = "docs/notes.txt";
    const absolutePath = path.join(root, relativePath);
    const entry = {
      id: "edit", name: "notes.txt", entryType: "FILE", mimeType: "text/plain",
      relativePath, isDeleted: false, updatedAt: new Date(),
      storageNode: { id: "node_1", driver: "LOCAL", basePath: root },
    };
    try {
      await mkdir(path.dirname(absolutePath));
      await writeFileToDisk(absolutePath, "original");
      mockPrisma.fileEntry.findUnique.mockResolvedValueOnce(entry);
      mockPrisma.fileEntry.findFirst.mockResolvedValueOnce({ id: "deleted-docs" });
      const input = { session: storageSession, fileEntryId: entry.id };
      await expect(getLocalEditableFileDraft(input)).rejects.toMatchObject({ status: 404 });
      mockPrisma.fileEntry.findUnique.mockResolvedValueOnce(entry).mockResolvedValueOnce(entry);
      mockPrisma.fileEntry.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "deleted-docs" });
      await expect(saveLocalEditableFileDraft({ ...input, content: "new" })).rejects.toMatchObject({ status: 409 });
      expect(mockPrisma.fileEntry.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
        where: {
          storageNodeId: "node_1",
          isDeleted: true,
          relativePath: {
            in: ["docs", relativePath],
            ...(process.platform === "win32" || process.platform === "darwin" ? { mode: "insensitive" } : {}),
          },
        },
      }));
      expect(await readFileToDisk(absolutePath, "utf8")).toBe("original");
      expect(mockPrisma.fileEntry.update).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("saves editable local file drafts and updates metadata", async () => {
    vi.clearAllMocks();
    const tempRoot = await mkdtemp(
      path.join(tmpdir(), "storage-editable-save-"),
    );
    const relativePath = "docs/notes.txt";
    const absolutePath = path.join(tempRoot, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFileToDisk(absolutePath, "old", "utf8");
    const updatedAt = new Date("2026-04-21T01:02:03.000Z");

    const editableEntrySave = {
      id: "file_save",
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(3),
      checksumSha256: "previous-checksum",
      relativePath,
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date("2026-04-20T01:02:03.000Z"),
      storageNode: {
        id: "node_1",
        name: "主控本机",
        driver: "LOCAL",
        basePath: tempRoot,
      },
    } as any;
    // Read once to resolve, once more under the editor lock.
    vi.mocked(prisma.fileEntry.findUnique).mockResolvedValueOnce(editableEntrySave).mockResolvedValueOnce(editableEntrySave);
    vi.mocked(prisma.fileEntry.update).mockResolvedValueOnce({
      id: "file_save",
      updatedAt,
    } as any);

    try {
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      const result = await saveLocalEditableFileDraft({
        fileEntryId: "file_save",
        content: "new content",
        session: storageSession,
        expectedUpdatedAt: "2026-04-20T01:02:03.000Z",
      });

      await expect(readFileToDisk(absolutePath, "utf8")).resolves.toBe(
        "new content",
      );
      expect(prisma.fileEntry.update).toHaveBeenCalledWith({
        where: { id: "file_save", storageNodeId: "node_1", relativePath, isDeleted: false, updatedAt: editableEntrySave.updatedAt, storageNode: { team: { isNot: { deletedAt: { not: null } } } } },
        data: expect.objectContaining({
          size: BigInt(11),
          checksumSha256: null,
        }),
      });
      expect(result).toMatchObject({
        fileEntryId: "file_save",
        byteSize: 11,
        previousByteSize: 3,
        updatedAt: updatedAt.toISOString(),
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("leaves the previous editor bytes intact and removes the staged file when the index update fails", async () => {
    vi.clearAllMocks();
    const root = await mkdtemp(path.join(tmpdir(), "storage-editable-index-"));
    const relativePath = "notes.txt";
    const absolutePath = path.join(root, relativePath);
    const entry = {
      id: "editor-row", name: "notes.txt", entryType: "FILE", mimeType: "text/plain",
      size: BigInt(3), checksumSha256: "prior", updatedAt: new Date(), isDeleted: false, relativePath,
      storageNode: { id: "node_1", driver: "LOCAL", basePath: root },
    };
    try {
      await writeFileToDisk(absolutePath, "old");
      mockPrisma.fileEntry.findUnique.mockResolvedValueOnce(entry).mockResolvedValueOnce(entry);
      mockPrisma.fileEntry.update.mockRejectedValueOnce(new Error("index unavailable"));
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });

      await expect(saveLocalEditableFileDraft({ fileEntryId: entry.id, content: "replacement", session: storageSession }))
        .rejects.toThrow("index unavailable");
      expect(await readFileToDisk(absolutePath, "utf8")).toBe("old");
      expect(await readdir(root)).toEqual([relativePath]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects stale editable saves when the stored file version changed", async () => {
    vi.clearAllMocks();
    const tempRoot = await mkdtemp(
      path.join(tmpdir(), "storage-editable-stale-"),
    );
    const relativePath = "docs/notes.txt";
    const absolutePath = path.join(tempRoot, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFileToDisk(absolutePath, "newer on disk", "utf8");

    const editableEntryStale = {
      id: "file_stale",
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(13),
      checksumSha256: null,
      relativePath,
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date("2026-04-22T01:02:03.000Z"),
      storageNode: {
        id: "node_1",
        name: "主控本机",
        driver: "LOCAL",
        basePath: tempRoot,
      },
    } as any;
    // Read once to resolve, once more under the editor lock.
    vi.mocked(prisma.fileEntry.findUnique).mockResolvedValueOnce(editableEntryStale).mockResolvedValueOnce(editableEntryStale);

    try {
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      await expect(
        saveLocalEditableFileDraft({
          fileEntryId: "file_stale",
          content: "overwrite attempt",
          session: storageSession,
          expectedUpdatedAt: "2026-04-20T01:02:03.000Z",
        }),
      ).rejects.toThrow(/updated by another operation|文件已被其他操作更新/);
      await expect(readFileToDisk(absolutePath, "utf8")).resolves.toBe(
        "newer on disk",
      );
      expect(prisma.fileEntry.update).not.toHaveBeenCalled();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("compares the version read under the lock, so two saves of the same version cannot both win", async () => {
    vi.clearAllMocks();
    const tempRoot = await mkdtemp(path.join(tmpdir(), "storage-editable-race-"));
    const relativePath = "docs/notes.txt";
    await mkdir(path.join(tempRoot, "docs"), { recursive: true });
    await writeFileToDisk(path.join(tempRoot, relativePath), "first editor's text", "utf8");
    const entry = {
      id: "file_race", name: "notes.txt", entryType: "FILE", mimeType: "text/plain", size: BigInt(19),
      checksumSha256: null, relativePath, storageNodeId: "node_1", parentId: null, isDeleted: false,
      createdAt: new Date(), updatedAt: new Date("2026-04-20T01:02:03.000Z"),
      storageNode: { id: "node_1", name: "主控本机", driver: "LOCAL", basePath: tempRoot },
    };
    // Resolved before the lock with the version both editors loaded; by the
    // time this save holds the lock, the other editor's save has landed.
    vi.mocked(prisma.fileEntry.findUnique)
      .mockResolvedValueOnce(entry as any)
      .mockResolvedValueOnce({ updatedAt: new Date("2026-04-20T01:05:00.000Z"), isDeleted: false } as any);
    try {
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      await expect(saveLocalEditableFileDraft({
        fileEntryId: "file_race",
        content: "second editor's text",
        session: storageSession,
        expectedUpdatedAt: "2026-04-20T01:02:03.000Z",
      })).rejects.toThrow(/updated by another operation|文件已被其他操作更新/);
      await expect(readFileToDisk(path.join(tempRoot, relativePath), "utf8")).resolves.toBe("first editor's text");
      expect(prisma.fileEntry.update).not.toHaveBeenCalled();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("releases the quota lock when a write is refused after it was taken", async () => {
    vi.clearAllMocks();
    const { releaseStorageQuotaGuard } = await import("@/lib/storage/access-control");
    const decision = { allowed: true, releaseQuotaGuard: vi.fn(async () => undefined) };
    vi.mocked(prisma.fileEntry.findUnique).mockResolvedValueOnce({
      id: "file_blob", name: "blob.bin", entryType: "FILE", mimeType: "application/octet-stream", size: BigInt(4),
      checksumSha256: null, relativePath: "blob.bin", storageNodeId: "node_1", parentId: null, isDeleted: false,
      createdAt: new Date(), updatedAt: new Date(),
      storageNode: { id: "node_1", name: "主控本机", driver: "LOCAL", basePath: "/tmp/unused" },
    } as any);
    assertStorageAccessMock.mockResolvedValueOnce(decision);
    await expect(saveLocalEditableFileDraft({
      fileEntryId: "file_blob",
      content: "x",
      session: storageSession,
    })).rejects.toThrow();
    expect(releaseStorageQuotaGuard).toHaveBeenCalledWith(decision);
  });

  it("loads editable local file drafts from local storage roots with app slug placeholders", async () => {
    vi.clearAllMocks();
    const previousSlug = process.env.APP_SLUG;
    const tempParent = await mkdtemp(
      path.join(tmpdir(), "storage-editable-expanded-"),
    );
    process.env.APP_SLUG = "vcontrolhub";
    const tempRoot = path.join(tempParent, "vcontrolhub", "storage");
    const relativePath = "docs/notes.txt";
    const absolutePath = path.join(tempRoot, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFileToDisk(absolutePath, "expanded hello", "utf8");

    vi.mocked(prisma.fileEntry.findUnique).mockResolvedValueOnce({
      id: "file_expanded",
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(14),
      checksumSha256: null,
      relativePath,
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date("2026-04-20T01:02:03.000Z"),
      storageNode: {
        id: "node_1",
        name: "主控本机",
        driver: "LOCAL",
        basePath: path.join(tempParent, "${APP_SLUG:-vcontrolhub}", "storage"),
      },
    } as any);

    try {
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      const result = await getLocalEditableFileDraft({
        fileEntryId: "file_expanded",
        session: storageSession,
      });
      expect(result.content).toBe("expanded hello");
      expect(result.relativePath).toBe(relativePath);
    } finally {
      if (previousSlug === undefined) {
        delete process.env.APP_SLUG;
      } else {
        process.env.APP_SLUG = previousSlug;
      }
      await rm(tempParent, { recursive: true, force: true });
    }
  });

  it("checks local storage health against expanded app slug roots", async () => {
    vi.clearAllMocks();
    const previousSlug = process.env.APP_SLUG;
    const tempParent = await mkdtemp(
      path.join(tmpdir(), "storage-health-expanded-"),
    );
    process.env.APP_SLUG = "vcontrolhub";
    const tempRoot = path.join(tempParent, "vcontrolhub", "storage");
    await mkdir(tempRoot, { recursive: true });

    vi.mocked(prisma.storageNode.findUnique).mockResolvedValueOnce({
      id: "node_health_expanded",
      driver: "LOCAL",
      basePath: path.join(tempParent, "${APP_SLUG:-vcontrolhub}", "storage"),
      server: null,
    } as any);
    vi.mocked(prisma.storageNode.updateMany).mockResolvedValueOnce({ count: 1 } as any);
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce({
      id: "node_health_expanded",
      healthStatus: "HEALTHY",
      lastHealthCheckAt: new Date("2026-06-04T00:00:00.000Z"),
      lastHealthError: null,
      lastHealthLatencyMs: 3,
    } as any);

    try {
      const result = await checkStorageNodeHealth("node_health_expanded");
      expect(result.healthStatus).toBe("HEALTHY");
      expect(prisma.storageNode.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // The result is written while the node still has the root that was probed.
          where: expect.objectContaining({ id: "node_health_expanded", driver: "LOCAL", basePath: path.join(tempParent, "${APP_SLUG:-vcontrolhub}", "storage") }),
          data: expect.objectContaining({ healthStatus: "HEALTHY" }),
        }),
      );
    } finally {
      if (previousSlug === undefined) {
        delete process.env.APP_SLUG;
      } else {
        process.env.APP_SLUG = previousSlug;
      }
      await rm(tempParent, { recursive: true, force: true });
    }
  });

  it("clears host port and username when editing an SFTP node back to VPS-bound credentials", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findUnique).mockResolvedValueOnce({
      id: "node_1",
      name: "旧远端",
      driver: "SFTP",
      basePath: "/old",
      isDefault: false,
      host: "198.51.100.9",
      port: 2222,
      username: "old-user",
      serverId: null,
      directAccessMode: "PROXY",
      publicBaseUrl: null,
      directAccessExpiresSeconds: 300,
      server: null,
    } as any);
    vi.mocked(prisma.storageNode.updateMany).mockResolvedValueOnce({ count: 1 } as any);
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce({ id: "node_1", _count: { shareLinks: 0 } } as any);

    await updateStorageNode({
      storageNodeId: "node_1",
      name: "绑定服务器",
      driver: "SFTP",
      basePath: "/data/files",
      host: null,
      port: null,
      username: null,
      serverId: "srv_1",
    });

    expect(prisma.storageNode.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          host: null,
          port: null,
          username: null,
          serverId: "srv_1",
        }),
      }),
    );
  });

  it("says which server is already taken when a node is rebound to it", async () => {
    // A server carries one storage node. Create said so; an edit surfaced the
    // unique-constraint error as a 500.
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findUnique).mockResolvedValueOnce({
      id: "node_1", name: "旧远端", driver: "SFTP", basePath: "/old", isDefault: false,
      host: "198.51.100.9", port: 22, username: "u", serverId: null, directAccessMode: "PROXY",
      publicBaseUrl: null, directAccessExpiresSeconds: 300, server: null,
    } as any);
    vi.mocked(prisma.storageNode.updateMany).mockRejectedValueOnce(Object.assign(new Error("Unique constraint failed on the fields: (`serverId`)"), { code: "P2002" }));

    await expect(updateStorageNode({ storageNodeId: "node_1", serverId: "srv_taken" }))
      .rejects.toMatchObject({ name: "ValidationError" });
  });

  it("refuses customer re-rooting of a node bound to a platform-assigned server", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce({
      id: "node_platform", name: "Platform node", driver: "SFTP", basePath: "/srv/customers/team-1",
      isDefault: true, host: null, port: null, username: null, serverId: "srv_platform", teamId: "team-1",
      webdavConfigEncrypted: null, directAccessMode: "PROXY", publicBaseUrl: null, directAccessExpiresSeconds: 300,
      server: null, agentFileShare: null,
    } as any);
    vi.mocked(prisma.server.findFirst).mockResolvedValueOnce(null);

    await expect(updateStorageNode({ storageNodeId: "node_platform", basePath: "/" }, teamStorageSession))
      .rejects.toMatchObject({ name: "ForbiddenError" });
    expect(prisma.server.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "srv_platform" }),
    }));
    expect(prisma.storageNode.updateMany).not.toHaveBeenCalled();
  });

  it("refuses customer SFTP nodes pointing at loopback or intranet hosts", async () => {
    vi.clearAllMocks();
    for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "localhost"]) {
      // The node is bound to a server the customer manages; the host override is what is being probed.
      vi.mocked(prisma.server.findFirst).mockResolvedValueOnce({ id: "srv_1" } as any).mockResolvedValueOnce({ id: "srv_1" } as any);
      await expect(createStorageNode({
        name: "Probe", driver: "SFTP", basePath: "/data", host, serverId: "srv_1",
      }, teamStorageSession)).rejects.toMatchObject({ name: "ValidationError", message: expect.stringMatching(/本地或内网主机/) });
    }
    expect(prisma.storageNode.create).not.toHaveBeenCalled();
  });

  it("restores a local deleted entry only when the real file still exists", async () => {
    vi.clearAllMocks();
    const tempRoot = await mkdtemp(path.join(tmpdir(), "storage-restore-"));
    const relativePath = "docs/notes.txt";
    const absolutePath = path.join(tempRoot, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFileToDisk(absolutePath, "recover me", "utf8");

    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce({
      id: "file_restore_local",
      deletedAgentRoot: await localRootIdentity(tempRoot), storageVersion: await localPathVersion(tempRoot, relativePath),
      name: "notes.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(10),
      checksumSha256: null,
      relativePath,
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      storageNode: {
        id: "node_1",
        teamId: "team-1",
        driver: "LOCAL",
        basePath: tempRoot,
        host: null,
        port: null,
        username: null,
        server: null,
      },
    } as any);
    vi.mocked(prisma.fileEntry.update).mockResolvedValueOnce({
      id: "file_restore_local",
      isDeleted: false,
    } as any);

    try {
      await restoreFileEntry({ fileEntryId: "file_restore_local" }, teamStorageSession);
      expect(prisma.fileEntry.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "file_restore_local",
            storageNode: { teamId: "team-1", team: { deletedAt: null } },
          },
        }),
      );
      expect(prisma.fileEntry.update).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: "file_restore_local",
          storageNode: { teamId: "team-1", team: { deletedAt: null }, driver: "LOCAL", basePath: tempRoot },
        }),
        data: { isDeleted: false, deleteBatchId: null, deletedAgentRoot: null, size: BigInt(10) },
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not restore a local deleted entry when the real file is missing", async () => {
    vi.clearAllMocks();
    const tempRoot = await mkdtemp(
      path.join(tmpdir(), "storage-restore-missing-"),
    );

    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce({
      id: "file_missing_local",
      name: "missing.txt",
      entryType: "FILE",
      mimeType: "text/plain",
      size: BigInt(10),
      checksumSha256: null,
      relativePath: "docs/missing.txt",
      storageNodeId: "node_1",
      parentId: null,
      isDeleted: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      storageNode: {
        id: "node_1",
        driver: "LOCAL",
        basePath: tempRoot,
        host: null,
        port: null,
        username: null,
        server: null,
      },
    } as any);

    try {
      await expect(
        restoreFileEntry({ fileEntryId: "file_missing_local" }, teamStorageSession),
      ).rejects.toThrow(/original file no longer exists|原始文件已不存在/);
      expect(prisma.fileEntry.update).not.toHaveBeenCalled();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("restores an SFTP deleted entry only after confirming the remote file still exists", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce({
      id: "file_restore_sftp",
      name: "report.pdf",
      entryType: "FILE",
      mimeType: "application/pdf",
      size: BigInt(123),
      checksumSha256: null,
      relativePath: "team/report.pdf",
      storageNodeId: "node_2",
      parentId: null,
      isDeleted: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      storageNode: {
        id: "node_2",
        teamId: "team-1",
        driver: "SFTP",
        basePath: "/data/files",
        host: "203.0.113.10",
        port: 2222,
        username: "deploy",
        server: {
          teamId: "team-1",
          host: "203.0.113.10",
          port: 22,
          username: "root",
          connectionType: "PASSWORD",
          password: "cipher",
          sshKey: null,
        },
      },
    } as any);
    statRemoteEntryMock.mockResolvedValueOnce({ type: "file", size: 456 });
    vi.mocked(prisma.fileEntry.update).mockResolvedValueOnce({
      id: "file_restore_sftp",
      isDeleted: false,
    } as any);

    await restoreFileEntry({ fileEntryId: "file_restore_sftp" }, teamStorageSession);

    expect(statRemoteEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.113.10",
        port: 2222,
        username: "deploy",
        remotePath: "/data/files/team/report.pdf",
        password: "decrypted:cipher",
      }),
    );
    expect(prisma.fileEntry.update).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "file_restore_sftp",
        storageNode: { teamId: "team-1", team: { deletedAt: null } },
      }),
      data: { isDeleted: false, deleteBatchId: null, deletedAgentRoot: null, size: BigInt(456), checksumSha256: null, storageVersion: null },
    });
  });

  it("does not restore an SFTP deleted entry when the remote file is missing", async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce({
      id: "file_missing_sftp",
      name: "missing.pdf",
      entryType: "FILE",
      mimeType: "application/pdf",
      size: BigInt(123),
      checksumSha256: null,
      relativePath: "team/missing.pdf",
      storageNodeId: "node_2",
      parentId: null,
      isDeleted: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      storageNode: {
        teamId: "team-1",
        id: "node_2",
        driver: "SFTP",
        basePath: "/data/files",
        host: "203.0.113.10",
        port: 22,
        username: "root",
        server: {
          teamId: "team-1",
          host: "203.0.113.10",
          port: 22,
          username: "root",
          connectionType: "SSH_KEY",
          password: null,
          sshKey: { teamId: "team-1", privateKey: "cipher-key" },
        },
      },
    } as any);
    statRemoteEntryMock.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));

    await expect(
      restoreFileEntry({ fileEntryId: "file_missing_sftp" }, teamStorageSession),
    ).rejects.toThrow(
      /original remote file no longer exists|原始远端文件已不存在/,
    );
    expect(prisma.fileEntry.update).not.toHaveBeenCalled();
  });
});
