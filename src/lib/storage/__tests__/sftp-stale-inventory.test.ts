import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";

const { prismaFileEntryMock, listRemoteDirectoryMock } = vi.hoisted(() => ({
  prismaFileEntryMock: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  listRemoteDirectoryMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    fileEntry: prismaFileEntryMock,
  },
}));

vi.mock("@/lib/ssh/client", () => ({
  listRemoteDirectory: listRemoteDirectoryMock,
}));

vi.mock("@/lib/settings/runtime", () => ({
  getSftpSyncDirectoryTimeoutMs: vi.fn(async () => 60_000),
}));

import {
  detectAndPruneSftpStaleInventory,
  listSftpNodesForStaleInventory,
} from "../sftp-stale-inventory";

const baseNode = {
  id: "node_1",
  name: "remote",
  teamId: null, driver: "SFTP" as const,
  basePath: "/data",
  host: "203.0.113.10",
  port: 22,
  username: "root",
  hostKeySha256: "STALE-PIN",
  server: {
    teamId: null,
    id: "srv_1", origin: "PLATFORM" as const, agentTokenHash: null,
    host: "203.0.113.10",
    port: 22,
    username: "root",
    connectionType: "PASSWORD" as const,
    managementMode: "DIRECT" as const,
    sshKeyId: null,
    operatingSystem: "LINUX" as const,
    password: encryptServerPassword("secret"),
    hostKeySha256: "STALE-PIN",
    sshKey: null,
  },
};

describe("detectAndPruneSftpStaleInventory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("cancels a pending subtree immediately and never starts its sibling or the database diff", async () => {
    const controller = new AbortController();
    const lost = new Error("lease expired");
    listRemoteDirectoryMock.mockResolvedValueOnce([{ type: "directory", name: "a" }, { type: "directory", name: "b" }]);
    listRemoteDirectoryMock.mockImplementationOnce(({ signal }) => {
      controller.abort(lost);
      expect(signal.aborted).toBe(true);
      return new Promise(() => {});
    });
    await expect(detectAndPruneSftpStaleInventory({ node: baseNode, signal: controller.signal })).rejects.toBe(lost);
    expect(listRemoteDirectoryMock).toHaveBeenCalledTimes(2);
    expect(prismaFileEntryMock.findMany).not.toHaveBeenCalled();
  });

  it("stops between stale directory and row deletions on lease loss", async () => {
    const controller = new AbortController();
    const lost = new Error("lease expired");
    listRemoteDirectoryMock.mockResolvedValueOnce([{ type: "file", name: "live" }]);
    prismaFileEntryMock.findMany.mockResolvedValueOnce([
      { id: "dir", relativePath: "old", entryType: "DIRECTORY", updatedAt: new Date(0) },
    ]);
    prismaFileEntryMock.deleteMany.mockImplementationOnce(async () => {
      controller.abort(lost);
      return { count: 1 };
    });
    await expect(detectAndPruneSftpStaleInventory({ node: baseNode, signal: controller.signal })).rejects.toBe(lost);
    expect(prismaFileEntryMock.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("skips non-SFTP nodes without throwing", async () => {
    const localNode = { ...baseNode, driver: "LOCAL" as const };
    const result = await detectAndPruneSftpStaleInventory({
      // sftp-stale-inventory expects a strict node shape matching
      // SftpSyncNode; the LOCAL branch is rejected at runtime by the
      // driver check inside the service, so this is safe.
      node: localNode as unknown as Parameters<typeof detectAndPruneSftpStaleInventory>[0]["node"],
    });
    expect(result.scanned).toBe(0);
    expect(result.stale).toBe(0);
    expect(result.errors[0]).toContain("Node remote is not SFTP type; skipped");
    expect(listRemoteDirectoryMock).not.toHaveBeenCalled();
  });

  it("prunes entries that are missing from the remote listing", async () => {
    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "live.txt", type: "file", size: 12, mtime: 0 },
      { name: "live-dir", type: "directory", size: 0, mtime: 0 },
    ]);
    listRemoteDirectoryMock.mockResolvedValueOnce([
      // sub-directory contents
      { name: "inner.txt", type: "file", size: 4, mtime: 0 },
    ]);

    const indexedAt = new Date("2026-01-01T00:00:00Z");
    prismaFileEntryMock.findMany.mockResolvedValueOnce([
      { id: "fe_live", relativePath: "live.txt", entryType: "FILE", updatedAt: indexedAt },
      { id: "fe_stale_root", relativePath: "ghost.txt", entryType: "FILE", updatedAt: indexedAt },
      { id: "fe_live_dir", relativePath: "live-dir", entryType: "DIRECTORY", updatedAt: indexedAt },
      { id: "fe_live_inner", relativePath: "live-dir/inner.txt", entryType: "FILE", updatedAt: indexedAt },
      { id: "fe_stale_inner", relativePath: "live-dir/ghost.txt", entryType: "FILE", updatedAt: indexedAt },
    ]);

    prismaFileEntryMock.deleteMany.mockResolvedValueOnce({ count: 2 });

    const result = await detectAndPruneSftpStaleInventory({
      node: baseNode,
      directoryTimeoutMs: 30_000,
    });

    expect(result.scanned).toBe(3); // live.txt, live-dir, live-dir/inner.txt
    expect(result.stale).toBe(2);
    expect(result.dryRun).toBe(false);
    expect(result.errors).toHaveLength(0);
    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        hostKeySha256: "STALE-PIN",
        enforceHostKeyPin: true,
        remotePath: "/data",
      }),
    );

    // A file removed on the remote was never deleted in the hub. Its index row is removed, not
    // sent to the recycle bin (where nothing could restore it and it kept the name from being used again).
    expect(prismaFileEntryMock.updateMany).not.toHaveBeenCalled();
    expect(prismaFileEntryMock.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaFileEntryMock.deleteMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node_1", isDeleted: false,
        OR: [{ id: "fe_stale_root", updatedAt: indexedAt }, { id: "fe_stale_inner", updatedAt: indexedAt }],
        // History is not thrown away by a sweep, and a folder is not removed from under indexed children.
        versions: { none: {} }, children: { none: {} },
      },
    });
  });

  it("only treats rows written before the listing began as missing", async () => {
    // A file uploaded after its directory was listed (but before the index
    // was compared) is absent from the listing and present in the index; it
    // was marked deleted while still on disk.
    let listedAt = 0;
    listRemoteDirectoryMock.mockImplementationOnce(async () => {
      listedAt = Date.now();
      return [];
    });
    const indexedAt = new Date("2026-01-01T00:00:00Z");
    prismaFileEntryMock.findMany.mockResolvedValueOnce([{ id: "fe_old", relativePath: "old.txt", entryType: "FILE", updatedAt: indexedAt }]);
    prismaFileEntryMock.deleteMany.mockResolvedValueOnce({ count: 1 });

    await detectAndPruneSftpStaleInventory({ node: baseNode, directoryTimeoutMs: 30_000 });

    const candidates = prismaFileEntryMock.findMany.mock.calls[0]![0].where.updatedAt.lt as Date;
    expect(candidates.getTime()).toBeLessThanOrEqual(listedAt);
    // Rechecked at write time: only the row exactly as it was read, so one rewritten since is kept.
    expect(prismaFileEntryMock.deleteMany.mock.calls[0]![0].where.OR).toEqual([{ id: "fe_old", updatedAt: indexedAt }]);
  });

  it("respects maxDepth and does not descend beyond it", async () => {
    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "sub", type: "directory", size: 0, mtime: 0 },
    ]);
    // No second listing: sub-dir contents are out of scope
    prismaFileEntryMock.findMany.mockResolvedValueOnce([]);

    const result = await detectAndPruneSftpStaleInventory({
      node: baseNode,
      maxDepth: 0,
      directoryTimeoutMs: 30_000,
    });

    expect(result.scanned).toBe(1); // sub counted, not its children
    expect(result.stale).toBe(0);
    expect(listRemoteDirectoryMock).toHaveBeenCalledTimes(1);
  });

  it("does not prune deep entries beyond maxDepth as false-positive stale", async () => {
    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "sub", type: "directory", size: 0, mtime: 0 },
    ]);
    // maxDepth=0: we see "sub" but never list its children
    const indexedAt = new Date("2026-01-01T00:00:00Z");
    prismaFileEntryMock.findMany.mockResolvedValueOnce([
      { id: "fe_sub", relativePath: "sub", entryType: "DIRECTORY", updatedAt: indexedAt },
      { id: "fe_deep", relativePath: "sub/deep.txt", entryType: "FILE", updatedAt: indexedAt },
      { id: "fe_ghost", relativePath: "ghost.txt", entryType: "FILE", updatedAt: indexedAt },
    ]);
    prismaFileEntryMock.deleteMany.mockResolvedValueOnce({ count: 1 });

    const result = await detectAndPruneSftpStaleInventory({
      node: baseNode,
      maxDepth: 0,
      directoryTimeoutMs: 30_000,
    });

    expect(result.stale).toBe(1);
    expect(prismaFileEntryMock.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaFileEntryMock.deleteMany.mock.calls[0]![0].where.OR).toEqual([{ id: "fe_ghost", updatedAt: indexedAt }]);
  });

  it("captures per-directory errors without aborting the rest of the walk", async () => {
    listRemoteDirectoryMock.mockRejectedValueOnce(
      new Error("connection reset"),
    );

    prismaFileEntryMock.findMany.mockResolvedValueOnce([]);

    const result = await detectAndPruneSftpStaleInventory({
      node: baseNode,
      directoryTimeoutMs: 30_000,
    });

    expect(result.scanned).toBe(0);
    expect(result.stale).toBe(0);
    expect(result.errors[0]).toContain("connection reset");
  });

  it("does not write to the database when dryRun is true", async () => {
    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "live.txt", type: "file", size: 5, mtime: 0 },
    ]);
    prismaFileEntryMock.findMany.mockResolvedValueOnce([
      { id: "fe_ghost", relativePath: "ghost.txt" },
    ]);

    const result = await detectAndPruneSftpStaleInventory({
      node: baseNode,
      directoryTimeoutMs: 30_000,
      dryRun: true,
    });

    expect(result.stale).toBe(1);
    expect(result.dryRun).toBe(true);
    expect(prismaFileEntryMock.updateMany).not.toHaveBeenCalled();
  });

  it("records duration regardless of outcome", async () => {
    listRemoteDirectoryMock.mockRejectedValueOnce(new Error("boom"));
    prismaFileEntryMock.findMany.mockResolvedValueOnce([]);

    const result = await detectAndPruneSftpStaleInventory({
      node: baseNode,
      directoryTimeoutMs: 30_000,
    });

    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(typeof result.durationMs).toBe("number");
  });
});

describe("listSftpNodesForStaleInventory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("only returns SFTP nodes, ordered by name", async () => {
    const prismaStorageNodeMock = {
      findMany: vi.fn(async () => [
        { id: "n1", name: "alpha", driver: "SFTP" },
        { id: "n2", name: "beta", driver: "SFTP" },
      ]),
    };

    // The list helper hits prisma.storageNode, not prisma.fileEntry
    const { prisma } = await import("@/lib/db");
    const originalStorageNode = (prisma as { storageNode?: unknown }).storageNode;
    (prisma as unknown as { storageNode: typeof prismaStorageNodeMock }).storageNode = prismaStorageNodeMock;

    try {
      const result = await listSftpNodesForStaleInventory();
      expect(result.map((n) => n.id)).toEqual(["n1", "n2"]);
      expect(prismaStorageNodeMock.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // The system sweep skips a deleted customer's nodes.
          where: { driver: { in: ["SFTP"] }, OR: [{ teamId: null }, { team: { deletedAt: null } }] },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        }),
      );
    } finally {
      if (originalStorageNode === undefined) {
        delete (prisma as { storageNode?: unknown }).storageNode;
      } else {
        (prisma as unknown as { storageNode: unknown }).storageNode = originalStorageNode;
      }
    }
  });

  it("applies activeCustomerTeamWhere when session is provided", async () => {
    const prismaStorageNodeMock = {
      findMany: vi.fn(async () => [{ id: "n1", name: "alpha", driver: "SFTP" }]),
    };
    const { prisma } = await import("@/lib/db");
    const originalStorageNode = (prisma as { storageNode?: unknown }).storageNode;
    (prisma as unknown as { storageNode: typeof prismaStorageNodeMock }).storageNode = prismaStorageNodeMock;

    try {
      await listSftpNodesForStaleInventory({
        userId: "u1",
        roles: ["storage_manager"],
        currentTeamId: "team_a",
      });
      expect(prismaStorageNodeMock.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            driver: { in: ["SFTP"] },
            teamId: "team_a",
          }),
        }),
      );
    } finally {
      if (originalStorageNode === undefined) {
        delete (prisma as { storageNode?: unknown }).storageNode;
      } else {
        (prisma as unknown as { storageNode: unknown }).storageNode = originalStorageNode;
      }
    }
  });
});
