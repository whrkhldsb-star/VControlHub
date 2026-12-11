import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    fileEntry: model(), storageNode: model(), shareLink: model(), mediaItem: model(), userStorageAccess: model(),
  };
});
const tree = vi.hoisted(() => ({
  /** Folder -> names of its sub-folders, as the storage itself has them. */
  folders: new Map<string, string[]>(),
  synced: [] as string[],
  failing: new Set<string>(),
  csrf: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
import { createStorageNodeSchema } from "@/lib/storage/schema";
import { deleteStorageNode } from "@/lib/storage/service-nodes";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
});

describe("S3-P1-1 an SFTP node needs the server its SSH credentials come from", () => {
  const sftp = { name: "Remote disk", driver: "SFTP" as const, basePath: "/data", host: "203.0.113.9" };

  it("refuses an SFTP node described by a remote host alone", () => {
    const parsed = createStorageNodeSchema.safeParse(sftp);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toContain("serverId");
  });

  it("accepts it once a server is bound, and leaves LOCAL nodes alone", () => {
    expect(createStorageNodeSchema.safeParse({ ...sftp, serverId: "srv_1" }).success).toBe(true);
    expect(createStorageNodeSchema.safeParse({ name: "Local disk", driver: "LOCAL", basePath: "/srv/files" }).success).toBe(true);
  });

  it("says a legacy unbound node has no credentials instead of a bare missing-key error", () => {
    const connect = () => resolveStorageSshCredentials({ host: "203.0.113.9", port: 22, username: "root", hostKeySha256: null, server: null });
    expect(connect).toThrow();
    let message = "";
    try { connect(); } catch (error) { message = (error as Error).message; }
    expect(message).not.toMatch(/missing ssh key/i);
    expect(message.length).toBeGreaterThan(20);
  });
});

describe("S3-P1-7 removing a non-default node is an unmount: its index goes, its files stay", () => {
  beforeEach(() => {
    db.$transaction.mockImplementation(async (run: (tx: typeof db) => unknown) => run(db));
    db.$queryRaw.mockResolvedValue([]);
  });

  it("removes a node that still has indexed files, dropping index rows only", async () => {
    db.storageNode.findFirst.mockResolvedValue({ id: "n", isDefault: false, serverId: null, agentFileShare: null });
    db.shareLink.count.mockResolvedValue(0);
    db.fileEntry.deleteMany.mockResolvedValue({ count: 1_208 });
    db.mediaItem.deleteMany.mockResolvedValue({ count: 3 });
    db.storageNode.deleteMany.mockResolvedValue({ count: 1 });

    await expect(deleteStorageNode("n")).resolves.toEqual({ deleted: true, removedIndexEntries: 1_208 });

    // Never asked how many files are left: that used to be the refusal.
    expect(db.fileEntry.count).not.toHaveBeenCalled();
    expect(db.fileEntry.deleteMany).toHaveBeenCalledWith({ where: { storageNodeId: "n" } });
    expect(db.storageNode.deleteMany).toHaveBeenCalledWith({ where: { id: "n", isDefault: false } });
  });

  it("does not drop a node that still has share links someone may be using", async () => {
    db.storageNode.findFirst.mockResolvedValue({ id: "n", isDefault: false, serverId: null, agentFileShare: null });
    db.shareLink.count.mockResolvedValue(2);
    db.shareLink.findMany.mockResolvedValue([{ name: "Quarterly report", path: "reports/q3.pdf" }, { name: null, path: "public" }]);

    await expect(deleteStorageNode("n")).rejects.toThrow(/Quarterly report|public/);
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();
    expect(db.storageNode.deleteMany).not.toHaveBeenCalled();
  });

  it("still refuses the default node", async () => {
    db.storageNode.findFirst.mockResolvedValue({ id: "n", isDefault: true, serverId: null, agentFileShare: null });

    await expect(deleteStorageNode("n")).rejects.toThrow();
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();
  });
});
