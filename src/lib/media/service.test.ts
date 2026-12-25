import { noRecycledAncestorSql } from "@/lib/storage/archive-access";
import { describe, expect, it, vi, beforeEach } from "vitest";
const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    fileEntry: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() },
    storageNode: { findMany: vi.fn(), findUnique: vi.fn(async () => ({ driver: "SFTP", basePath: "/", server: { operatingSystem: "LINUX" } })) },
    userStorageAccess: { findMany: vi.fn() },
    mediaItem: {
      upsert: vi.fn(),
      createMany: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      deleteMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      groupBy: vi.fn(),
    },
  },
}));
vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
const {
  classifyMedia,
  scanMediaFromFileEntries,
  listMediaItems,
  listMediaTypeCounts,
  getMediaItem,
} = await import("./service");
describe("media service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(fn => fn(mockPrisma));
    mockPrisma.$queryRaw.mockImplementation(query => query.sql.startsWith("SELECT count(*)") ? [{ total: 0 }] : []);
    // No media yet unless a test says so (the orphan sweep reads it).
    mockPrisma.fileEntry.findMany.mockResolvedValue([]);
    mockPrisma.mediaItem.findMany.mockResolvedValue([]);
    mockPrisma.mediaItem.deleteMany.mockResolvedValue({ count: 0 });
    // The customer's one node, without path grants: readable whole.
    mockPrisma.storageNode.findMany.mockResolvedValue([{ id: "node_a" }]);
    mockPrisma.userStorageAccess.findMany.mockResolvedValue([]);
  });
  it("classifies images and videos only", () => {
    expect(classifyMedia("image/png")).toBe("image");
    expect(classifyMedia("video/mp4")).toBe("video");
    expect(classifyMedia("text/plain")).toBeNull();
  });
  it("upserts media metadata from file entries", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ mediaType: "image" }]);
    mockPrisma.fileEntry.findMany
      .mockResolvedValueOnce([
        {
          id: "f1",
          name: "a.png",
          relativePath: "a.png",
          storageNodeId: "n1",
          mimeType: "image/png",
          size: BigInt(5),
        },
      ])
      .mockResolvedValueOnce([]);
    const res = await scanMediaFromFileEntries("u1");
    expect(res).toMatchObject({ scanned: 1, upserted: 1, removed: 0, created: 1, updated: 0, unchanged: 0, byType: { image: 1, video: 0, audio: 0 } });
    // One insert for the page, not an upsert per entry.
    expect(mockPrisma.mediaItem.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.$queryRaw.mock.calls[0]![0].values).toEqual(expect.arrayContaining(["f1", "image", "image/png"]));
  });

  it("upserts mp4 media even when the persisted MIME is generic", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ mediaType: "video" }]);
    mockPrisma.fileEntry.findMany
      .mockResolvedValueOnce([
        {
          id: "f_mp4",
          name: "movie.mp4",
          relativePath: "uploads/movie.mp4",
          storageNodeId: "n1",
          mimeType: "application/octet-stream",
          size: BigInt(99),
        },
      ])
      .mockResolvedValueOnce([]);
    const res = await scanMediaFromFileEntries("u1");

    expect(res).toMatchObject({ scanned: 1, upserted: 1, removed: 0 });
    expect(mockPrisma.$queryRaw.mock.calls[0]![0].values).toEqual(expect.arrayContaining(["f_mp4", "video", "video/mp4", "uploads/movie.mp4"]));
  });

  it("removes media rows linked to deleted or non-file entries during rescan", async () => {
    mockPrisma.fileEntry.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "deleted_file" }, { id: "folder_entry" }]);
    mockPrisma.mediaItem.deleteMany.mockResolvedValue({ count: 2 });

    const res = await scanMediaFromFileEntries("u1");

    expect(res).toMatchObject({ scanned: 0, upserted: 0, removed: 2 });
    expect(mockPrisma.fileEntry.findMany.mock.calls[1]![0]).toMatchObject({
      where: {
        OR: [{ isDeleted: true }, { entryType: { not: "FILE" } }],
      },
      select: { id: true },
    });
    expect(mockPrisma.mediaItem.deleteMany).toHaveBeenCalledWith({
      where: { fileEntryId: { in: ["deleted_file", "folder_entry"] } },
    });
  });

  it("removes media whose file entry a rescan hard-deleted, keeping media without a file source", async () => {
    mockPrisma.fileEntry.findMany
      .mockResolvedValueOnce([]) // nothing to index
      .mockResolvedValueOnce([]) // no soft-deleted or non-file entries
      // Which referenced entries exist, and whether they still are media.
      .mockResolvedValueOnce([
        { id: "still_here", name: "a.png", relativePath: "a.png", mimeType: "image/png" },
        { id: "now_text", name: "note.txt", relativePath: "note.txt", mimeType: "text/plain" },
      ]);
    mockPrisma.mediaItem.findMany.mockResolvedValueOnce([
      { id: "m1", fileEntryId: "still_here" },
      { id: "m2", fileEntryId: "hard_deleted" },
      { id: "m3", fileEntryId: "now_text" },
    ]);
    mockPrisma.mediaItem.deleteMany.mockResolvedValue({ count: 2 });

    const res = await scanMediaFromFileEntries("u1");

    expect(res.removed).toBe(2);
    expect(mockPrisma.mediaItem.findMany.mock.calls[0]![0]).toMatchObject({ where: { fileEntryId: { not: null } } });
    // A file renamed to text kept its media row: it is no longer media.
    expect(mockPrisma.mediaItem.deleteMany).toHaveBeenCalledWith({ where: { fileEntryId: { in: ["hard_deleted", "now_text"] } } });
  });

  it("scans past the first 1000 entries with deterministic cursor pagination", async () => {
    // Regression: a bare take:1000 with no orderBy re-read the same arbitrary
    // page forever, so media libraries over 1000 files were never fully scanned.
    const makeEntry = (index: number) => ({
      id: `f${index}`,
      name: `a${index}.png`,
      relativePath: `a${index}.png`,
      storageNodeId: "n1",
      mimeType: "image/png",
      size: BigInt(1),
      updatedAt: new Date(index),
    });
    const fullPage = Array.from({ length: 1000 }, (_, index) => makeEntry(index));
    const tail = [makeEntry(1000)];
    mockPrisma.$queryRaw.mockResolvedValueOnce(fullPage.map(() => ({ mediaType: "image" }))).mockResolvedValueOnce([{ mediaType: "image" }]);
    mockPrisma.fileEntry.findMany
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce(tail)
      .mockResolvedValueOnce([]) // stale page 1 (empty → loop ends)
      .mockResolvedValue([]);

    const res = await scanMediaFromFileEntries("u1");

    expect(res.scanned).toBe(1001);
    // Two pages, two inserts: not 1001 round trips.
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(res.created).toBe(1001);
    // Every scan page must be deterministically ordered and follow the cursor.
    const scanCalls = mockPrisma.fileEntry.findMany.mock.calls.slice(0, 2);
    for (const [arg] of scanCalls) {
      expect(arg.orderBy).toEqual([{ updatedAt: "asc" }, { id: "asc" }]);
    }
    expect(scanCalls[1]![0]).toMatchObject({
      cursor: { id: "f999" },
      skip: 1,
    });
    // The stale cleanup shares the same ordering discipline.
    expect(mockPrisma.fileEntry.findMany.mock.calls[2]![0].orderBy).toEqual([
      { updatedAt: "asc" },
      { id: "asc" },
    ]);
  });

  it("returns JSON-safe media sizes without losing large byte counts", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ total: 3 }]).mockResolvedValueOnce([
      { id: "unknown", size: null },
      { id: "small", size: BigInt(42) },
      { id: "large", size: BigInt("9007199254740993") },
    ]);
    const items = await listMediaItems();
    expect(items.map(item => item.size)).toEqual([null, 42, "9007199254740993"]);
    expect(JSON.parse(JSON.stringify(items))).toEqual(items);
  });

  it("uses the same bound search, path and tag filters for counts and page rows", async () => {
    await listMediaItems({ mediaType: "image", q: "summer", favorite: true, tag: "cover" });
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2);
    for (const [query] of mockPrisma.$queryRaw.mock.calls) {
      expect(query.values).toEqual(expect.arrayContaining(["image", true, "cover", "summer"]));
      expect(query.sql).toContain("strpos(lower(e.name)");
      expect(query.sql).toContain('strpos(lower(e."relativePath")');
      expect(query.sql).toContain("ANY(e.tags)");
      expect(query.sql.replace(noRecycledAncestorSql.sql, "")).not.toMatch(/host|basePath|publicBaseUrl|password|privateKey/);
    }
  });

  it("counts all matching media types after applying search and favorite filters", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ mediaType: "image", n: 3 }, { mediaType: "audio", n: 2 }]);
    expect(await listMediaTypeCounts({ q: "summer", favorite: true, tag: "cover" })).toEqual({ image: 3, video: 0, audio: 2 });
    const [query] = mockPrisma.$queryRaw.mock.calls[0]!;
    expect(query.sql).toContain('GROUP BY "mediaType"');
    expect(query.values).toEqual(expect.arrayContaining(["summer", true, "cover"]));
  });

  it("selects connection credentials only when includeCredentials is requested", async () => {
    mockPrisma.mediaItem.findFirst.mockResolvedValue(null);

    await getMediaItem("media_1");
    expect(mockPrisma.mediaItem.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "media_1" },
        select: expect.objectContaining({
          storageNode: expect.objectContaining({
            select: expect.objectContaining({
              server: {
                select: {
                  name: true,
                },
              },
            }),
          }),
        }),
      }),
    );

    mockPrisma.mediaItem.findFirst.mockClear();
    await getMediaItem("media_1", undefined, { includeCredentials: true });
    expect(mockPrisma.mediaItem.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "media_1" },
        select: expect.objectContaining({
          storageNode: expect.objectContaining({
            select: expect.objectContaining({
              server: {
                select: expect.objectContaining({
                  connectionType: true,
                  password: true,
                  sshKey: { select: { teamId: true, privateKey: true, passphrase: true } },
                }),
              },
            }),
          }),
        }),
      }),
    );
  });

  it("restricts both page queries to the current team and readable prefixes", async () => {
    mockPrisma.userStorageAccess.findMany.mockResolvedValueOnce([{ id: "g1", storageNodeId: "node_a", pathPrefix: "projectA", canRead: true }]);
    await listMediaItems({ session: { userId: "u1", roles: ["operator"], currentTeamId: "team_a" }, q: "clip" });
    for (const [query] of mockPrisma.$queryRaw.mock.calls) {
      expect(query.sql).toContain('n."teamId" = ?');
      expect(query.sql).toContain('starts_with("relativePath", ?)');
      expect(query.values).toEqual(expect.arrayContaining(["team_a", "node_a", "projectA", "projectA/", "clip"]));
    }
  });

  it("getMediaItem uses findFirst with team scope", async () => {
    mockPrisma.mediaItem.findFirst = vi.fn().mockResolvedValueOnce(null);
    await getMediaItem("m1", {
      userId: "u1",
      roles: ["operator"],
      currentTeamId: "team_a",
    });
    expect(mockPrisma.mediaItem.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "m1",
          storageNode: { teamId: "team_a", team: { deletedAt: null } },
        },
      }),
    );
  });

  it("opens nothing for a media row that names no file entry, and never looks one up by its path", async () => {
    mockPrisma.mediaItem.findFirst.mockResolvedValueOnce({
      id: "m1", storageNode: { id: "node_a" }, fileEntryId: null, name: "movie.mp4", relativePath: "movies/movie.mp4",
    });
    expect(await getMediaItem("m1", null, { includeCredentials: true })).toBeNull();
    expect(mockPrisma.fileEntry.findUnique).not.toHaveBeenCalled();
  });

  it("hides a recycled ancestor on the resolved media path", async () => {
    const relativePath = "bin/sub/movie.mp4";
    mockPrisma.mediaItem.findFirst.mockResolvedValueOnce({
      id: "m1", storageNode: { id: "node_a" }, fileEntryId: "linked-file", name: "movie.mp4", relativePath: "old/movie.mp4",
    });
    mockPrisma.fileEntry.findUnique.mockResolvedValueOnce({ storageNodeId: "node_a", relativePath, updatedAt: new Date(0), name: "movie.mp4", isDeleted: false });
    mockPrisma.mediaItem.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.fileEntry.findFirst.mockResolvedValueOnce({ id: "recycled-bin" });
    expect(await getMediaItem("m1", null, { includeCredentials: true })).toBeNull();
    expect(mockPrisma.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { storageNodeId: "node_a", isDeleted: true, relativePath: { in: ["bin", "bin/sub", relativePath] } },
    }));
  });
});
