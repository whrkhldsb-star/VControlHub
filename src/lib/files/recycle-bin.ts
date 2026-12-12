import { serializeBigInt } from "@/lib/format/bigint-json";
import { pageCount } from "@/lib/http/pagination";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { rawTeamScope, storageNodeTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { getReadableStorageScope, readableStorageScopeSql, readableStorageScopeWhere, type ReadableStorageScope } from "@/lib/storage/readable-scope";

/** Direct deletes own no tombstones. A purge owns only the rows in its batch. */
export function outsideDeleteBatchWhere(storageNodeId: string, relativePath: string, deleteBatchId?: string, caseInsensitive = false) {
  return {
    storageNodeId,
    relativePath: { startsWith: escapeLikeLiteral(`${relativePath}/`), ...(caseInsensitive ? { mode: "insensitive" as const } : {}) },
    ...(deleteBatchId
      ? { OR: [{ isDeleted: false }, { deleteBatchId: null }, { deleteBatchId: { not: deleteBatchId } }] }
      : { isDeleted: true }),
  };
}

const optionalNodeId = z.preprocess(
  (value) => (Array.isArray(value) ? value[0] : value),
  z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).optional().catch(undefined),
);

export const recycleBinQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).catch(1),
  pageSize: z.coerce.number().int().min(1).max(200).catch(50),
  /** Narrows the bin to one storage node. */
  nodeId: optionalNodeId,
});

export type RecycleBinQuery = z.infer<typeof recycleBinQuerySchema>;

/**
 * A folder goes to the bin with everything inside it as one delete batch. The
 * rows inside are restored and purged with the folder and cannot be restored
 * on their own, so the bin lists the folder once: a row is left out
 * when a folder above it went to the bin in the same batch. The ancestor is
 * looked up by its exact path, one indexed probe per level, and has to be
 * visible to the same reader, so a reader narrowed to `docs/sub` still sees
 * that row when `docs` was deleted.
 */
function nestedInDeletedFolderSql(scope: ReadableStorageScope | null) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM generate_series(1, array_length(string_to_array(e."relativePath", '/'), 1) - 1) AS depth
    JOIN file_entries p ON p."storageNodeId" = e."storageNodeId"
      AND p."relativePath" = array_to_string((string_to_array(e."relativePath", '/'))[1:depth], '/')
    WHERE p."isDeleted" AND p."entryType" = 'DIRECTORY' AND p."deleteBatchId" = e."deleteBatchId"
      AND ${readableStorageScopeSql(scope)}
  )`;
}

/** The recycle-bin rows a session may see, one per deleted item (`e` is the row). */
function recycleBinRootsSql(session: TeamSession, scope: ReadableStorageScope | null, nodeId?: string) {
  return Prisma.sql`e."isDeleted"
    AND e."storageNodeId" IN (SELECT n.id FROM "StorageNode" n WHERE ${rawTeamScope(session, Prisma.sql`n."teamId"`)})
    AND ${readableStorageScopeSql(scope)}
    ${nodeId ? Prisma.sql`AND e."storageNodeId" = ${nodeId}` : Prisma.empty}
    AND NOT (e."deleteBatchId" IS NOT NULL AND ${nestedInDeletedFolderSql(scope)})`;
}

function recycleBinWhere(session: TeamSession, scope: ReadableStorageScope | null, nodeId?: string) {
  return {
    isDeleted: true,
    storageNode: storageNodeTeamWhere(session),
    ...(nodeId ? { storageNodeId: nodeId } : {}),
    ...(scope === null ? {} : readableStorageScopeWhere(scope)),
  };
}

export async function getRecycleBinPage(session: TeamSession, query: RecycleBinQuery) {
  const scope = await getReadableStorageScope(session);
  const roots = recycleBinRootsSql(session, scope, query.nodeId);

  // Count and page share a snapshot so deleting the last row cannot strand a page.
  return prisma.$transaction(
    async (tx) => {
      const totals = await tx.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
        SELECT count(*) AS total FROM file_entries e WHERE ${roots}`);
      const totalItems = serializeBigInt(totals[0]?.total ?? 0);
      const totalPages = pageCount(totalItems, query.pageSize);
      const page = Math.min(query.page, Number(totalPages));
      const pageIds = (await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT e.id FROM file_entries e WHERE ${roots}
        ORDER BY e."updatedAt" DESC, e.id ASC
        LIMIT ${query.pageSize} OFFSET ${(page - 1) * query.pageSize}`)).map((row) => row.id);
      const rows = pageIds.length ? await tx.fileEntry.findMany({
        // The page is chosen in SQL; the tenant and grant filter is applied again here.
        where: { ...recycleBinWhere(session, scope, query.nodeId), id: { in: pageIds } },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          entryType: true,
          mimeType: true,
          relativePath: true,
          size: true,
          storageNodeId: true,
          // Restoring a folder brings back only what was deleted with it.
          deleteBatchId: true,
          // A recycled entry is not edited, so its last change is when it was deleted.
          updatedAt: true,
          storageNode: { select: { name: true } },
        },
      }) : [];
      const folders = rows.filter((row) => row.entryType === "DIRECTORY" && row.deleteBatchId).map((row) => row.id);
      const inside = folders.length ? await tx.$queryRaw<Array<{ id: string; items: bigint }>>(Prisma.sql`
        SELECT r.id, count(c.id) AS items FROM file_entries r
        JOIN file_entries c ON c."storageNodeId" = r."storageNodeId" AND c."deleteBatchId" = r."deleteBatchId"
          AND c."isDeleted" AND c.id <> r.id AND starts_with(c."relativePath", r."relativePath" || '/')
        WHERE r.id IN (${Prisma.join(folders)})
        GROUP BY r.id`) : [];
      const childCounts = new Map(inside.map((row) => [row.id, serializeBigInt(row.items)]));
      // Only nodes that hold something in the bin are worth filtering by.
      const nodeRows = await tx.$queryRaw<Array<{ id: string; name: string }>>(Prisma.sql`
        SELECT n.id, n.name FROM "StorageNode" n
        WHERE n.id IN (SELECT DISTINCT e."storageNodeId" FROM file_entries e WHERE ${recycleBinRootsSql(session, scope)})
        ORDER BY n.name ASC, n.id ASC`);
      const entries = rows.map(({ updatedAt, storageNode, ...entry }) => ({
        ...entry,
        size: serializeBigInt(entry.size),
        deletedAt: updatedAt,
        storageNodeName: storageNode.name,
        ...(childCounts.has(entry.id) ? { childCount: childCounts.get(entry.id) } : {}),
      }));
      return {
        entries,
        nodes: nodeRows,
        nodeId: query.nodeId ?? null,
        pagination: { page, pageSize: query.pageSize, totalItems, totalPages },
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export type RecycleBinRoot = { id: string; name: string; deleteBatchId: string | null; updatedAt: Date; depth: number };

/**
 * The next roots to purge when the bin is emptied, deepest first: a folder
 * cannot be purged while something deleted on its own still lies under it.
 * `after` continues past what an earlier round could not delete.
 */
export async function listRecycleBinRootsForPurge(
  session: TeamSession,
  options: { nodeId?: string; after?: { depth: number; id: string } | null; take: number },
): Promise<RecycleBinRoot[]> {
  const scope = await getReadableStorageScope(session);
  const depth = Prisma.sql`(length(e."relativePath") - length(replace(e."relativePath", '/', '')))`;
  const after = options.after
    ? Prisma.sql`AND (${depth} < ${options.after.depth} OR (${depth} = ${options.after.depth} AND e.id > ${options.after.id}))`
    : Prisma.empty;
  const rows = await prisma.$queryRaw<RecycleBinRoot[]>(Prisma.sql`
    SELECT e.id, e.name, e."deleteBatchId", e."updatedAt", ${depth}::int AS depth FROM file_entries e
    WHERE ${recycleBinRootsSql(session, scope, options.nodeId)} ${after}
    ORDER BY ${depth} DESC, e.id ASC
    LIMIT ${options.take}`);
  return rows.map((row) => ({ ...row, depth: Number(row.depth) }));
}
