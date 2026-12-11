/**
 * Fable UX audit, wave 1A — regression tests for the storage / sync / shares / media findings.
 *
 *   S3-P0-1  a one-way MIRROR job deleted on the target with "delete orphans" unchecked
 *   S3-P1-1  an SFTP node could be saved without the server its SSH credentials come from
 *   S3-P1-2  a directory sync filled the recycle bin with files removed outside the hub, and those rows
 *            then refused every upload / new folder / move of the same name
 *   S3-P1-3  >30 small files a minute hit the per-address write limit and failed for good
 *   S3-P1-4  the Image Bed allowed 5 pictures a minute, with no retry
 *   S3-P1-5  the Shares file picker made links that never expire and have no password
 *   S3-P1-6  media scan, file search and folder shares only knew folders that had been opened
 *   S3-P1-7  a storage node could not be removed until its files were deleted
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
import { ConflictError } from "@/lib/errors";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { releaseStaleTombstones } from "@/lib/storage/recycled-backing";
import {
  isUnboundTombstone, removeEmptyTombstones, removeMissingIndexRows, shouldReviveTombstone, TOMBSTONE_REVIVE_SKEW_MS,
} from "@/lib/storage/sync-reconcile";

const source = (relative: string) => readFileSync(path.join(process.cwd(), relative), "utf8");

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
});

describe("S3-P1-2 a directory sync no longer fills the recycle bin, and stale rows stop blocking writes", () => {
  const rowAt = new Date("2026-01-01T00:00:00Z");
  let root = "";
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "fable-w1a-"));
    await mkdir(path.join(root, "docs"), { recursive: true });
    await writeFile(path.join(root, "docs", "recycled.txt"), "still here");
  });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });
  const localNode = () => ({ id: "node", driver: "LOCAL", basePath: root, host: null, port: null, username: null, hostKeySha256: null, server: null });

  it("removes the index row of a file that is gone instead of sending it to the recycle bin", async () => {
    const fileEntry = { deleteMany: vi.fn().mockResolvedValue({ count: 2 }), updateMany: vi.fn() };
    const stale = [
      { id: "a", relativePath: "logs/a.log", entryType: "FILE", updatedAt: rowAt },
      { id: "b", relativePath: "logs/b.log", entryType: "FILE", updatedAt: rowAt },
    ];

    const result = await removeMissingIndexRows({ storageNodeId: "node", stale, listedAt: new Date(), db: { fileEntry } as never });

    expect(result).toEqual({ deleted: 2, retained: 0 });
    expect(fileEntry.updateMany).not.toHaveBeenCalled();
    const where = fileEntry.deleteMany.mock.calls[0]![0].where;
    // Only live rows as they were read, and never one with saved versions or indexed children.
    expect(where).toMatchObject({ storageNodeId: "node", isDeleted: false, versions: { none: {} }, children: { none: {} } });
    expect(where.OR).toEqual(stale.map((row) => ({ id: row.id, updatedAt: row.updatedAt })));
  });

  it("drops what is indexed below a folder that is gone, and reports rows it had to keep", async () => {
    const fileEntry = { deleteMany: vi.fn().mockResolvedValueOnce({ count: 7 }).mockResolvedValueOnce({ count: 0 }) };
    const listedAt = new Date();

    const result = await removeMissingIndexRows({
      storageNodeId: "node", listedAt, db: { fileEntry } as never,
      stale: [{ id: "d", relativePath: "old", entryType: "DIRECTORY", updatedAt: rowAt }],
    });

    expect(fileEntry.deleteMany.mock.calls[0]![0].where).toMatchObject({
      storageNodeId: "node", isDeleted: false, updatedAt: { lt: listedAt }, relativePath: { startsWith: "old/" },
    });
    expect(result).toEqual({ deleted: 0, retained: 1 });
  });

  it("clears recycle-bin rows that hold nothing, and only those no hub delete bound to a root", async () => {
    const fileEntry = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) };

    const removed = await removeEmptyTombstones({
      storageNodeId: "node", db: { fileEntry } as never,
      empty: [
        { id: "legacy", relativePath: "logs/old.log", entryType: "FILE", updatedAt: rowAt, deletedAgentRoot: null },
        // Deleted in the hub and bound to its root: never touched, whatever the listing says.
        { id: "bound", relativePath: "logs/kept.log", entryType: "FILE", updatedAt: rowAt, deletedAgentRoot: "v2:root" },
        // A row whose binding was not read is not known to be unbound.
        { id: "unknown", relativePath: "logs/x.log", entryType: "FILE", updatedAt: rowAt } as never,
      ],
    });

    expect(removed).toBe(1);
    expect(fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(fileEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node", isDeleted: true, deletedAgentRoot: null,
        OR: [{ id: "legacy", updatedAt: rowAt }], versions: { none: {} },
      },
    });
  });

  it("only revives an unbound recycle-bin row for an object written after the row was", () => {
    const row = { isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt };
    const after = rowAt.getTime() + TOMBSTONE_REVIVE_SKEW_MS + 1;
    expect(shouldReviveTombstone(row, after)).toBe(true);
    // A file recycled in the hub stays untouched, so it is older than its row: it stays in the bin.
    expect(shouldReviveTombstone(row, rowAt.getTime() - 60_000)).toBe(false);
    expect(shouldReviveTombstone(row, rowAt.getTime() + TOMBSTONE_REVIVE_SKEW_MS)).toBe(false);
    expect(shouldReviveTombstone(row, null)).toBe(false);
    // A delete the hub bound to its storage root is never revived, whatever the disk says.
    expect(shouldReviveTombstone({ ...row, deletedAgentRoot: "v2:root" }, after)).toBe(false);
    expect(shouldReviveTombstone({ ...row, isDeleted: false }, after)).toBe(false);
    expect(isUnboundTombstone(row)).toBe(true);
    expect(isUnboundTombstone({ isDeleted: true, deletedAgentRoot: "v2:root" })).toBe(false);
  });

  it("releases a stale recycle-bin row whose file is gone, and keeps one whose bytes are still there", async () => {
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "gone", relativePath: "docs/gone.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
      { id: "kept", relativePath: "docs/recycled.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);
    db.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

    const released = await releaseStaleTombstones({ storageNode: localNode(), relativePath: "docs/gone.txt" });

    expect(released).toBe(1);
    // Rows a hub delete bound to its root are not even candidates.
    expect(db.fileEntry.findMany.mock.calls[0]![0].where).toMatchObject({ storageNodeId: "node", isDeleted: true, deletedAgentRoot: null });
    expect(db.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.fileEntry.deleteMany.mock.calls[0]![0].where).toMatchObject({
      id: "gone", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt, versions: { none: {} },
    });
  });

  it("releases nothing when the storage root itself is not there (a disk not mounted)", async () => {
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "gone", relativePath: "docs/gone.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);

    const released = await releaseStaleTombstones({
      storageNode: { ...localNode(), basePath: path.join(root, "not-mounted") }, relativePath: "docs/gone.txt",
    });

    expect(released).toBe(0);
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("lets a write through once the stale row is released: upload, new folder, move and copy share this guard", async () => {
    db.fileEntry.findFirst.mockResolvedValueOnce({ id: "gone" }).mockResolvedValueOnce(null);
    db.storageNode.findUnique.mockResolvedValueOnce(localNode());
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "gone", relativePath: "docs/gone.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);
    db.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

    await expect(assertNotRecycled("node", "docs/gone.txt", "write", "LOCAL")).resolves.toBeUndefined();
    expect(db.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("still refuses a write over a file that was really recycled in the hub, and never releases on a read", async () => {
    // The row holds bytes that are still on disk: nothing is released, the destination stays reserved.
    db.fileEntry.findFirst.mockResolvedValue({ id: "kept" });
    db.storageNode.findUnique.mockResolvedValueOnce(localNode());
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "kept", relativePath: "docs/recycled.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);

    await expect(assertNotRecycled("node", "docs/recycled.txt", "write", "LOCAL")).rejects.toBeInstanceOf(ConflictError);
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();

    db.storageNode.findUnique.mockClear();
    await expect(assertNotRecycled("node", "docs/recycled.txt", "read", "LOCAL")).rejects.toThrow();
    expect(db.storageNode.findUnique).not.toHaveBeenCalled();
  });

  it("no directory sync writes isDeleted for a file it found missing any more", () => {
    for (const file of ["src/lib/storage/local-sync.ts", "src/lib/storage/sftp-sync.ts", "src/lib/storage/sftp-stale-inventory.ts"]) {
      const code = source(file);
      expect(code, file).toContain("removeMissingIndexRows");
      expect(code, file).not.toMatch(/data:\s*\{\s*isDeleted:\s*true/);
    }
  });
});
