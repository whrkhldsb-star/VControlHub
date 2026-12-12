import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
  nodeFindMany: vi.fn(),
  grantFindMany: vi.fn(),
  hasPermission: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction: mocks.transaction,
    $queryRaw: mocks.queryRaw,
    storageNode: { findMany: mocks.nodeFindMany },
    userStorageAccess: { findMany: mocks.grantFindMany },
  },
}));
vi.mock("@/lib/auth/team-scope", async () => {
  const { Prisma: sql } = await import("@prisma/client");
  return {
    isGlobalTeamManager: () => false,
    storageNodeTeamWhere: () => ({ teamId: "team-a" }),
    rawTeamScope: (_session: unknown, column: Prisma.Sql) => sql.sql`${column} = ${"team-a"}`,
  };
});
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: mocks.hasPermission }));
vi.mock("@/lib/storage/path-utils", () => ({
  isCaseInsensitiveStorageNode: () => false,
  normalizeStorageTargetDirectory: (value: string) => ({ ok: true, path: value }),
}));
import { getRecycleBinPage, listRecycleBinRootsForPurge, recycleBinQuerySchema } from "../recycle-bin";
const session: Parameters<typeof getRecycleBinPage>[0] = {
  userId: "viewer",
  roles: ["viewer"],
  currentTeamId: "team-a",
};
/** The statement as PostgreSQL receives it, with "?" where a value is bound. */
const text = (query: Prisma.Sql) => query.sql.replace(/\s+/g, " ");
const statements = () => mocks.queryRaw.mock.calls.map(([query]) => query as Prisma.Sql);
const statement = (marker: string) => statements().find((query) => text(query).includes(marker))!;
const deletedAt = new Date("2026-10-20T06:31:00Z");
let total = 1208;
let pageIds = ["last-deleted-file"];
beforeEach(() => {
  vi.resetAllMocks();
  total = 1208;
  pageIds = ["last-deleted-file"];
  mocks.queryRaw.mockImplementation(async (query: Prisma.Sql) => {
    const sql = text(query);
    if (sql.includes("count(*) AS total")) return [{ total: BigInt(total) }];
    if (sql.includes("count(c.id) AS items")) return [{ id: "old-photos", items: BigInt(5000) }];
    if (sql.includes('FROM "StorageNode" n WHERE n.id IN')) return [{ id: "node-1", name: "本机存储" }, { id: "node-2", name: "东京 VPS" }];
    if (sql.includes("SELECT e.id, e.name")) return [{ id: "deep", name: "deep.txt", deleteBatchId: "b", updatedAt: deletedAt, depth: 3 }];
    return pageIds.map((id) => ({ id }));
  });
  mocks.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.map((id) => ({
      id, name: id, entryType: id === "old-photos" ? "DIRECTORY" : "FILE", deleteBatchId: "batch-1", updatedAt: deletedAt, storageNode: { name: "本机存储" },
    })));
  mocks.transaction.mockImplementation((callback) =>
    callback({ $queryRaw: mocks.queryRaw, fileEntry: { findMany: mocks.findMany } }),
  );
  // Default: viewer without storage:manage-node and with a full-node read
  // grant, so the recycle-bin filter keeps the plain tenant + tombstone shape.
  mocks.hasPermission.mockReturnValue(false);
  mocks.nodeFindMany.mockResolvedValue([{ id: "node-1" }]);
  mocks.grantFindMany.mockResolvedValue([
    { id: "g1", storageNodeId: "node-1", pathPrefix: "", canRead: true },
  ]);
});

describe("Recycle bin pagination", () => {
  it("keeps exact SQL totals, last-page rounding and folder counts", async () => {
    const large = BigInt("9007199254740993");
    mocks.queryRaw.mockResolvedValueOnce([{ total: large }])
      .mockResolvedValueOnce([{ id: "old-photos" }])
      .mockResolvedValueOnce([{ id: "old-photos", items: large }]);
    const result = await getRecycleBinPage(session, { page: 1, pageSize: 2 });
    expect(result.pagination).toEqual({ page: 1, pageSize: 2, totalItems: "9007199254740993", totalPages: 4503599627370497 });
    expect(JSON.parse(JSON.stringify(result)).entries[0].childCount).toBe("9007199254740993");
  });

  it("applies the same tenant and tombstone filter to counts and page rows", async () => {
    const result = await getRecycleBinPage(session, { page: 25, pageSize: 50 });
    const count = statement("count(*) AS total");
    const page = statement("SELECT e.id FROM file_entries e");
    for (const query of [count, page]) {
      expect(text(query)).toContain('e."isDeleted"');
      expect(text(query)).toContain('SELECT n.id FROM "StorageNode" n WHERE n."teamId" = ?');
      expect(query.values).toEqual(expect.arrayContaining(["team-a", "node-1"]));
    }
    expect(text(page)).toContain('ORDER BY e."updatedAt" DESC, e.id ASC LIMIT ? OFFSET ?');
    expect(page.values.slice(-2)).toEqual([50, 1200]);
    // The page is chosen in SQL; the Prisma tenant and grant filter is applied to it again.
    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isDeleted: true,
          storageNode: { teamId: "team-a" },
          OR: [{ storageNodeId: "node-1" }],
          id: { in: ["last-deleted-file"] },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(result.pagination).toEqual({ page: 25, pageSize: 50, totalItems: 1208, totalPages: 25 });
    // Each row says where it came from and when it was deleted.
    expect(result.entries).toEqual([
      { id: "last-deleted-file", name: "last-deleted-file", entryType: "FILE", deleteBatchId: "batch-1", deletedAt, storageNodeName: "本机存储" },
    ]);
  });
  it("lists a deleted folder once, with the number of items that went with it (S3-P2-1)", async () => {
    pageIds = ["old-photos", "note.txt"];
    const result = await getRecycleBinPage(session, { page: 1, pageSize: 50 });
    // A row is left out when a folder above it, visible to the same reader, went to the bin in the same batch.
    const count = text(statement("count(*) AS total"));
    expect(count).toContain('NOT (e."deleteBatchId" IS NOT NULL AND EXISTS');
    expect(count).toContain("generate_series(1, array_length(string_to_array(e.\"relativePath\", '/'), 1) - 1)");
    expect(count).toContain(`p."isDeleted" AND p."entryType" = 'DIRECTORY' AND p."deleteBatchId" = e."deleteBatchId"`);
    // The folder's contents are counted for the folders of this page only.
    const inside = statement("count(c.id) AS items");
    expect(inside.values).toEqual(["old-photos"]);
    expect(result.entries.map((entry) => [entry.id, (entry as { childCount?: number }).childCount])).toEqual([
      ["old-photos", 5000],
      ["note.txt", undefined],
    ]);
  });
  it("narrows the bin to one storage node and lists the nodes to choose from (S3-P2-1)", async () => {
    const result = await getRecycleBinPage(session, { page: 1, pageSize: 50, nodeId: "node-2" });
    for (const marker of ["count(*) AS total", "SELECT e.id FROM file_entries e"]) {
      expect(text(statement(marker))).toContain('AND e."storageNodeId" = ?');
      expect(statement(marker).values).toContain("node-2");
    }
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ storageNodeId: "node-2" }) }));
    // The choice of nodes is not narrowed by the node that is chosen.
    const nodes = statement('FROM "StorageNode" n WHERE n.id IN');
    expect(text(nodes)).not.toContain('AND e."storageNodeId" = ?');
    expect(result.nodes).toEqual([{ id: "node-1", name: "本机存储" }, { id: "node-2", name: "东京 VPS" }]);
    expect(result.nodeId).toBe("node-2");
  });
  it("clamps a deleted last page using the count from the same snapshot", async () => {
    total = 50;
    const result = await getRecycleBinPage(session, { page: 2, pageSize: 50 });
    expect(result.pagination.page).toBe(1);
    expect(statement("SELECT e.id FROM file_entries e").values.slice(-2)).toEqual([50, 0]);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "RepeatableRead",
    });
  });
  it("keeps the unfiltered listing for storage managers", async () => {
    mocks.hasPermission.mockReturnValue(true);
    await getRecycleBinPage(session, { page: 1, pageSize: 50 });
    const count = statement("count(*) AS total");
    expect(text(count)).toContain("AND TRUE");
    expect(count.values).not.toContain("node-1");
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { isDeleted: true, storageNode: { teamId: "team-a" }, id: { in: ["last-deleted-file"] } },
    }));
  });
  it("filters entries down to granted path prefixes for restricted viewers", async () => {
    mocks.grantFindMany.mockResolvedValue([
      { id: "g1", storageNodeId: "node-1", pathPrefix: "docs", canRead: true },
      { id: "g2", storageNodeId: "node-1", pathPrefix: "secret", canRead: false },
    ]);
    await getRecycleBinPage(session, { page: 1, pageSize: 50 });
    const count = statement("count(*) AS total");
    expect(text(count)).toContain('("storageNodeId" = ? AND ("relativePath" = ? OR starts_with("relativePath", ?)))');
    expect(count.values).toEqual(expect.arrayContaining(["node-1", "docs", "docs/"]));
    expect(count.values).not.toContain("secret");
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        isDeleted: true,
        storageNode: { teamId: "team-a" },
        OR: [
          {
            storageNodeId: "node-1",
            OR: [
              { relativePath: "docs" },
              { relativePath: { startsWith: "docs/" } },
            ],
          },
        ],
        id: { in: ["last-deleted-file"] },
      },
    }));
  });
  it("matches no rows when the user holds no readable nodes", async () => {
    mocks.grantFindMany.mockResolvedValue([]);
    total = 0;
    pageIds = [];
    const result = await getRecycleBinPage(session, { page: 1, pageSize: 50 });
    expect(text(statement("count(*) AS total"))).toContain("AND FALSE");
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(result.entries).toEqual([]);
  });
  it("normalizes invalid URL paging values", () => {
    expect(recycleBinQuerySchema.parse({ page: "-1", pageSize: "100000" })).toEqual({
      page: 1,
      pageSize: 50,
    });
    expect(recycleBinQuerySchema.parse({ page: "2", pageSize: "100" })).toEqual({
      page: 2,
      pageSize: 100,
    });
    // A node id from the URL: one value, of the shape of an id, or none at all.
    expect(recycleBinQuerySchema.parse({ nodeId: "clx123_node" }).nodeId).toBe("clx123_node");
    expect(recycleBinQuerySchema.parse({ nodeId: ["node-a", "node-b"] }).nodeId).toBe("node-a");
    expect(recycleBinQuerySchema.parse({ nodeId: "'; DROP TABLE" }).nodeId).toBeUndefined();
    expect(recycleBinQuerySchema.parse({ nodeId: "" }).nodeId).toBeUndefined();
  });
});

describe("emptying the recycle bin (S3-P2-1)", () => {
  it("hands out the deepest entries first and continues after what could not be deleted", async () => {
    const roots = await listRecycleBinRootsForPurge(session, { nodeId: "node-1", after: { depth: 4, id: "failed" }, take: 41 });
    const query = statement("SELECT e.id, e.name");
    const sql = text(query);
    // A folder cannot be purged while something deleted on its own lies under it: deepest first.
    expect(sql).toMatch(/ORDER BY \(length\(e\."relativePath"\) - length\(replace\(e\."relativePath", '\/', ''\)\)\) DESC, e\.id ASC LIMIT \?/);
    expect(sql).toContain('AND e."storageNodeId" = ?');
    expect(sql).toContain("< ? OR (");
    expect(query.values).toEqual(expect.arrayContaining(["team-a", "node-1", 4, "failed", 41]));
    // Only what the session may see, one row per deleted item, as on the page.
    expect(sql).toContain('NOT (e."deleteBatchId" IS NOT NULL AND EXISTS');
    expect(roots).toEqual([{ id: "deep", name: "deep.txt", deleteBatchId: "b", updatedAt: deletedAt, depth: 3 }]);
  });
});
