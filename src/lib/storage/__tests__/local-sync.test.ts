import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    $queryRaw: vi.fn(),
    fileEntry: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      createMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    storageNode: {
      findFirst: vi.fn(),
    },
  },
}));

vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => async () => {} }));
vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
  isUniqueViolation: vi.fn(() => false),
}));

import { syncLocalDirectoryEntries } from "../local-sync";

describe("local storage directory sync", () => {
  let root = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(path.join(tmpdir(), "vcontrolhub-local-sync-"));
    prismaMock.fileEntry.findFirst.mockResolvedValue(null);
    prismaMock.fileEntry.findMany.mockResolvedValue([]);
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.fileEntry.create.mockResolvedValue({});
    prismaMock.fileEntry.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));
    prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 0 });
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("removes the stages writers left that nothing touched for a day, and keeps what a replacement set aside", async () => {
    const left = [`.vch-transfers-${"a".repeat(32)}`, ".vch-copy-0f.tmp", ".vch-copy-1e", ".vch-upload-2d.tmp", ".vch-edit-3c.tmp", ".vch-write-4b.tmp", ".vch-extract-5a.tmp"];
    const restore = ".vch-restore-12345678-0123-abcd-abcd-0123456789af";
    const kept = [
      ".vch-backup-6f", ".vcontrolhub-webdav-7e.staged", ".vcontrolhub-recycled-8d", `.vch-transfers-${"b".repeat(32)}`,
      restore + ".old", restore + ".new",
    ];
    for (const name of [...left, ...kept]) await writeFile(path.join(root, name), "bytes");
    // The clock moves on a day: a time stamp can be set back, a file's change time cannot.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
      const current = new Date();
      await utimes(path.join(root, kept[3]!), current, current);

      const result = await syncLocalDirectoryEntries({ node: { id: "node_local", name: "Local", driver: "LOCAL", basePath: root } });

      expect(result.created).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect((await readdir(root)).sort()).toEqual([...kept].sort());
  });

  it("keeps a stage whose time stamp is old when the file itself is new, as a copy's is", async () => {
    const copy = path.join(root, ".vch-copy-9c.tmp");
    await writeFile(copy, "being copied");
    const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60_000);
    await utimes(copy, lastYear, lastYear);

    await syncLocalDirectoryEntries({ node: { id: "node_local", name: "Local", driver: "LOCAL", basePath: root } });

    expect(await readdir(root)).toEqual([path.basename(copy)]);
  });

  it("indexes files and folders already present on disk", async () => {
    await mkdir(path.join(root, "photos"));
    await writeFile(path.join(root, "readme.txt"), "hello");

    const result = await syncLocalDirectoryEntries({
      node: {
        id: "node_local",
        name: "Local",
        driver: "LOCAL",
        basePath: root,
      },
    });

    expect(result).toEqual({
      synced: 2,
      created: 2,
      updated: 0,
      deleted: 0,
      errors: [],
    });
    expect(prismaMock.fileEntry.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([{
        storageNodeId: "node_local",
        relativePath: "photos",
        name: "photos",
        entryType: "DIRECTORY",
        mimeType: "inode/directory",
        size: null,
        isDeleted: false,
      }, expect.objectContaining({
        storageNodeId: "node_local",
        relativePath: "readme.txt",
        entryType: "FILE",
        mimeType: "text/plain",
        size: BigInt(5),
      })]),
      skipDuplicates: true,
    });
  });

  it("indexes only the requested directory and preserves its relative path", async () => {
    await mkdir(path.join(root, "photos"));
    await writeFile(path.join(root, "photos", "cover.jpg"), "image");

    const result = await syncLocalDirectoryEntries({
      node: {
        id: "node_local",
        name: "Local",
        driver: "LOCAL",
        basePath: root,
      },
      relativePath: "photos",
    });

    expect(result.created).toBe(1);
    expect(prismaMock.fileEntry.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        relativePath: "photos/cover.jpg",
        name: "cover.jpg",
        entryType: "FILE",
      })],
      skipDuplicates: true,
    });
    expect(prismaMock.$queryRaw.mock.calls[0]![0].values).toContain("photos/");
  });

  // The fixture needs a ":" in a file name, which NTFS cannot represent
  // (it becomes an alternate data stream); the guard is exercised on Linux CI.
  it.skipIf(process.platform === "win32")("does not prune indexed rows when the disk inventory is incomplete", async () => {
    await writeFile(path.join(root, "unsupported\u0001name.txt"), "keep");

    const result = await syncLocalDirectoryEntries({
      node: {
        id: "node_local",
        name: "Local",
        driver: "LOCAL",
        basePath: root,
      },
    });

    expect(result.errors[0]).toContain("Skipped unsupported entry");
    expect(prismaMock.fileEntry.findMany).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("indexes Linux names with : ? * | instead of skipping them", async () => {
    await writeFile(path.join(root, "notes: v2?.txt"), "kept");

    const result = await syncLocalDirectoryEntries({
      node: { id: "node_local", name: "Local", driver: "LOCAL", basePath: root },
    });

    expect(result.errors).toEqual([]);
    expect(result.created).toBe(1);
    expect(prismaMock.fileEntry.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ name: "notes: v2?.txt", relativePath: "notes: v2?.txt" })],
    }));
  });

  const indexed = (overrides: Record<string, unknown> = {}) => ({
    id: "indexed-file", relativePath: "same.txt", name: "same.txt", entryType: "FILE",
    mimeType: "text/plain", size: BigInt(5), isDeleted: false, updatedAt: new Date("2026-09-07"), ...overrides,
  });
  const sync = (basePath: string) => syncLocalDirectoryEntries({ node: { id: "node_local", name: "Local", driver: "LOCAL", basePath } });

  it("does not change updatedAt or issue per-file lookups for unchanged files", async () => {
    await writeFile(path.join(root, "same.txt"), "hello");
    prismaMock.$queryRaw.mockResolvedValueOnce([indexed()]);
    expect(await sync(root)).toEqual({ synced: 1, created: 0, updated: 0, deleted: 0, errors: [] });
    expect(prismaMock.fileEntry.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.createMany).not.toHaveBeenCalled();
  });

  it("guards metadata updates against concurrent deletion or modification", async () => {
    await writeFile(path.join(root, "same.txt"), "changed");
    const row = indexed();
    prismaMock.$queryRaw.mockResolvedValueOnce([row]);
    await sync(root);
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: { id: row.id, isDeleted: false, updatedAt: row.updatedAt },
      // Another size: the checksum recorded for the old content goes with it.
      data: { name: "same.txt", entryType: "FILE", mimeType: "text/plain", size: BigInt(7), checksumSha256: null, storageVersion: null },
    });
  });

  it("includes files uploaded while the index inventory is being read", async () => {
    prismaMock.$queryRaw.mockImplementationOnce(async () => {
      await writeFile(path.join(root, "same.txt"), "hello");
      return [indexed()];
    });
    expect(await sync(root)).toEqual({ synced: 1, created: 0, updated: 0, deleted: 0, errors: [] });
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

  it("preserves recycle-bin entries even when the backing file still exists", async () => {
    await writeFile(path.join(root, "same.txt"), "changed");
    prismaMock.$queryRaw.mockResolvedValueOnce([indexed({ isDeleted: true })]);
    await sync(root);
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.createMany).not.toHaveBeenCalled();
  });

  it("prunes only unchanged live rows from the completed inventory", async () => {
    // Keep one entry on disk. A root that lists as empty is never pruned.
    await writeFile(path.join(root, "kept.txt"), "kept");
    const row = indexed();
    prismaMock.$queryRaw.mockResolvedValueOnce([
      row,
      indexed({ id: "kept", relativePath: "kept.txt", name: "kept.txt", size: BigInt(4) }),
      indexed({ id: "trash", relativePath: "trash.txt", isDeleted: true }),
    ]);
    prismaMock.fileEntry.deleteMany.mockResolvedValueOnce({ count: 1 });
    const result = await sync(root);
    // A file removed outside the hub was never deleted in it. Its index row is removed; it used to be
    // sent to the recycle bin, where nothing could restore it and it kept the name from being uploaded again.
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node_local", isDeleted: false, OR: [{ id: row.id, updatedAt: row.updatedAt }],
        versions: { none: {} }, children: { none: {} },
      },
    });
    expect(result.deleted).toBe(1);
  });

  // A disk that is not mounted lists as an empty root that reads without error. The sync took
  // that for the truth and removed every index row of the node, and with them the favourites and tags that
  // hang on the rows by cascade.
  describe("a root that lists as empty", () => {
    it("keeps the index while it has live entries, and reports why", async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([
        indexed(),
        indexed({ id: "photos", relativePath: "photos", name: "photos", entryType: "DIRECTORY", mimeType: "inode/directory", size: null }),
        // A leftover of the old sync: cleared by an ordinary sync, not by this one.
        indexed({ id: "legacy", relativePath: "gone.txt", name: "gone.txt", isDeleted: true, deletedAgentRoot: null }),
      ]);

      const result = await sync(root);

      expect(prismaMock.fileEntry.deleteMany).not.toHaveBeenCalled();
      expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
      expect(result).toMatchObject({ synced: 0, created: 0, updated: 0, deleted: 0 });
      // One message, naming how many entries were kept.
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain("2");
      expect(result.errors[0]).not.toContain("backend.storage");
    });

    it("reconciles as usual once anything is in the root again", async () => {
      await writeFile(path.join(root, "back.txt"), "back");
      const row = indexed();
      prismaMock.$queryRaw.mockResolvedValueOnce([row]);
      prismaMock.fileEntry.deleteMany.mockResolvedValueOnce({ count: 1 });

      const result = await sync(root);

      expect(result).toMatchObject({ created: 1, deleted: 1, errors: [] });
      expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ isDeleted: false, OR: [{ id: row.id, updatedAt: row.updatedAt }] }),
      }));
    });

    it("still empties the index of a folder below the root that was emptied", async () => {
      await mkdir(path.join(root, "photos"));
      const row = indexed({ id: "old", relativePath: "photos/old.jpg", name: "old.jpg" });
      prismaMock.$queryRaw.mockResolvedValueOnce([row]);
      prismaMock.fileEntry.deleteMany.mockResolvedValueOnce({ count: 1 });

      const result = await syncLocalDirectoryEntries({ node: { id: "node_local", name: "Local", driver: "LOCAL", basePath: root }, relativePath: "photos" });

      expect(result).toMatchObject({ deleted: 1, errors: [] });
    });

    it("has nothing to hold back when the root's index has no live entry", async () => {
      const legacy = indexed({ id: "legacy", relativePath: "gone.txt", name: "gone.txt", isDeleted: true, deletedAgentRoot: null });
      prismaMock.$queryRaw.mockResolvedValueOnce([legacy]);
      prismaMock.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

      const result = await sync(root);

      expect(result.errors).toEqual([]);
      expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    });
  });

  // The old sync sent every file it found missing to the recycle bin. Those rows hold nothing; a
  // sync of their folder now clears them, and leaves a file really deleted in the hub (bound to its root) alone.
  it("clears legacy recycle-bin rows whose file is not on disk, never one bound to the storage root", async () => {
    await writeFile(path.join(root, "recycled.txt"), "still here");
    const legacy = indexed({ id: "legacy", relativePath: "gone.txt", name: "gone.txt", isDeleted: true, deletedAgentRoot: null });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      legacy,
      // On disk, and older than its row (recycled after it was written): the recycle bin still holds its bytes.
      indexed({ id: "held", relativePath: "recycled.txt", name: "recycled.txt", isDeleted: true, deletedAgentRoot: null, size: BigInt(10), updatedAt: new Date(Date.now() + 60 * 60_000) }),
      // Bound by a hub delete: kept even though the file is not there.
      indexed({ id: "bound", relativePath: "bound.txt", name: "bound.txt", isDeleted: true, deletedAgentRoot: "local:root" }),
    ]);
    prismaMock.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

    await sync(root);

    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node_local", isDeleted: true, deletedAgentRoot: null,
        OR: [{ id: "legacy", updatedAt: legacy.updatedAt }], versions: { none: {} },
      },
    });
    // Nothing is ever put into the recycle bin by a sync.
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

  it("brings back a file that reappeared after the old sync had recycled it, but not one deleted in the hub", async () => {
    await writeFile(path.join(root, "back.txt"), "again");
    await writeFile(path.join(root, "bound.txt"), "recycled");
    // Both rows are older than the files on disk; only the one no hub delete bound to the root is revived.
    const back = indexed({ id: "back", relativePath: "back.txt", name: "back.txt", isDeleted: true, deletedAgentRoot: null, checksumSha256: "old" });
    prismaMock.$queryRaw.mockResolvedValueOnce([
      back,
      indexed({ id: "bound", relativePath: "bound.txt", name: "bound.txt", isDeleted: true, deletedAgentRoot: "local:root" }),
    ]);
    prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 1 });

    const result = await sync(root);

    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      // Guarded: a real delete racing the sync wins.
      where: { id: "back", isDeleted: true, deletedAgentRoot: null, updatedAt: back.updatedAt },
      // What is there now is not what the old checksum described.
      data: expect.objectContaining({ isDeleted: false, deleteBatchId: null, checksumSha256: null, name: "back.txt", size: BigInt(5) }),
    });
    expect(result.updated).toBe(1);
  });

  it("does not prune after a failed insert batch", async () => {
    await writeFile(path.join(root, "new.txt"), "new");
    prismaMock.$queryRaw.mockResolvedValueOnce([indexed()]);
    prismaMock.fileEntry.createMany.mockRejectedValueOnce(new Error("insert failed"));
    const result = await sync(root);
    expect(result.errors).toHaveLength(1);
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

  it("batches new entries and never overwrites concurrent insert winners", async () => {
    for (let index = 0; index < 501; index++) await writeFile(path.join(root, `new-${index}.txt`), "new");
    prismaMock.fileEntry.createMany.mockResolvedValueOnce({ count: 499 }).mockResolvedValueOnce({ count: 1 });
    const result = await sync(root);
    expect(result.created).toBe(500);
    expect(prismaMock.fileEntry.createMany.mock.calls.map(([input]) => input.data.length)).toEqual([500, 1]);
    expect(prismaMock.fileEntry.createMany.mock.calls.every(([input]) => input.skipDuplicates)).toBe(true);
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });
});
