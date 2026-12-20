import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { noRecycledAncestorForNodes, noRecycledAncestorSql } from "./archive-access";
import { storageStagingPathRegex } from "@/lib/storage/staging-paths";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { serializeBigInt, type JsonInteger } from "@/lib/format/bigint-json";
import { readableStorageScopeSql, type ReadableStorageScope } from "./readable-scope";
import {
  ARCHIVE_MIME_TYPES,
  OFFICE_MIME_TYPES,
  CSV_MIME_TYPES,
  MARKDOWN_MIME_TYPES,
  EXTENDED_TEXT_MIME_TYPES,
  IMAGE_EXTENSIONS,
  AUDIO_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from "./mime-constants";

const documentMimes = [
  ...new Set([
    "application/pdf",
    ...ARCHIVE_MIME_TYPES,
    ...OFFICE_MIME_TYPES,
    ...CSV_MIME_TYPES,
    ...MARKDOWN_MIME_TYPES,
    ...EXTENDED_TEXT_MIME_TYPES,
  ]),
];
const mediaExtensionPattern = `[^/\\\\]\\.(${[...new Set([...IMAGE_EXTENSIONS, ...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS])].map((extension) => extension.slice(1)).join("|")})$`;

/** Aggregate the authorized index without hydrating file bodies or truncating totals. */
export async function getFileIndexStatistics(nodeIds: string[], readable?: ReadableStorageScope | null) {
  const empty = {
    totalEntries: 0,
    deletedEntries: 0,
    previewableEntries: 0,
    remoteDirectoryCount: 0,
  };
  if (!nodeIds.length) return empty;
  const [row] = await prisma.$queryRaw<
    Array<Record<keyof typeof empty, bigint>>
  >(Prisma.sql`
    WITH entries AS MATERIALIZED (
      SELECT "storageNodeId", "relativePath", "isDeleted", name, "mimeType",
        ("entryType" = 'DIRECTORY' OR "mimeType" = 'inode/directory') IS TRUE AS directory
      FROM file_entries e WHERE "storageNodeId" IN (${Prisma.join(nodeIds)}) AND ${readableStorageScopeSql(readable)}
          AND ("isDeleted" OR ${noRecycledAncestorSql}) AND "relativePath" !~ ${storageStagingPathRegex}
    ), directories AS (
      SELECT DISTINCT e."storageNodeId", array_to_string((string_to_array(e."relativePath", '/'))[1:d.depth], '/') AS path
      FROM entries e CROSS JOIN LATERAL generate_series(1,
        cardinality(string_to_array(e."relativePath", '/')) - CASE WHEN e.directory THEN 0 ELSE 1 END) d(depth)
      WHERE NOT e."isDeleted"
    ) SELECT count(*) FILTER (WHERE NOT "isDeleted") AS "totalEntries",
      count(*) FILTER (WHERE "isDeleted") AS "deletedEntries",
      count(*) FILTER (WHERE NOT "isDeleted" AND (
        "mimeType" IN (${Prisma.join(documentMimes)}) OR starts_with("mimeType", 'text/')
        OR lower(trim("mimeType")) ~ '^(image|audio|video)/'
        OR lower(trim(name)) ~ ${mediaExtensionPattern}
        OR lower(trim("relativePath")) ~ ${mediaExtensionPattern}
      )) AS "previewableEntries",
      (SELECT count(*) FROM directories) AS "remoteDirectoryCount" FROM entries
  `);
  return row
    ? {
        totalEntries: serializeBigInt(row.totalEntries),
        deletedEntries: serializeBigInt(row.deletedEntries),
        previewableEntries: serializeBigInt(row.previewableEntries),
        remoteDirectoryCount: serializeBigInt(row.remoteDirectoryCount),
      }
    : empty;
}

/**
 * The node-wide statistics for a listing page, at most once a minute per
 * (nodes, scope): every page turn ran the full-table lateral query.
 */
const STATISTICS_CACHE_MS = 60_000;
const STATISTICS_CACHE_MAX = 200;
const statisticsCache = new Map<string, { at: number; value: ReturnType<typeof getFileIndexStatistics> }>();

export function getFileIndexStatisticsCached(
  nodeIds: string[],
  readable?: Parameters<typeof getFileIndexStatistics>[1],
): ReturnType<typeof getFileIndexStatistics> {
  const key = `${[...nodeIds].sort().join(",")}|${JSON.stringify(readable ?? null)}`;
  const now = Date.now();
  const cached = statisticsCache.get(key);
  if (cached && now - cached.at < STATISTICS_CACHE_MS) return cached.value;
  const value = getFileIndexStatistics(nodeIds, readable);
  if (statisticsCache.size >= STATISTICS_CACHE_MAX) statisticsCache.delete(statisticsCache.keys().next().value!);
  statisticsCache.set(key, { at: now, value });
  value.catch(() => { statisticsCache.delete(key); });
  return value;
}

export async function queryFolderCounts(
  folders: Array<{ storageNodeId: string; relativePath: string }>,
  readable?: ReadableStorageScope | null,
) {
  return (await queryListingCounts(folders, readable)).counts;
}

/** Count visible entries in the same scan as the root badges, so the drive
 * total tracks writes even while the expensive media facets are cached. */
export async function queryListingCounts(
  folders: Array<{ storageNodeId: string; relativePath: string }>,
  readable?: ReadableStorageScope | null,
) {
  const counts = new Map<string, { fileCount: JsonInteger; folderCount: JsonInteger }>();
  let totalEntries = BigInt(0);
  const uniqueFolders = [...new Map(folders.map((folder) => [`${folder.storageNodeId}:${folder.relativePath}`, folder])).values()];
  const directoryExpr = Prisma.sql`("entryType" = 'DIRECTORY' OR "mimeType" = 'inode/directory') IS TRUE`;
  // fileCount: live files anywhere below the folder; folderCount: distinct
  // direct child directories (explicit rows or implied by deeper paths).
  // The folders of one listing share a parent: one pass over that parent's
  // subtree answers all of them. The old query expanded every entry of the
  // node into all of its ancestors on every page: O(entries × depth)
  // per request, seconds on a node with a few hundred thousand files.
  const rootNodes = new Set<string>();
  const groups = new Map<string, { storageNodeId: string; parent: string; children: Set<string> }>();
  for (const folder of uniqueFolders) {
    if (folder.relativePath === "") {
      rootNodes.add(folder.storageNodeId);
      continue;
    }
    const cut = folder.relativePath.lastIndexOf("/");
    const parent = cut >= 0 ? folder.relativePath.slice(0, cut) : "";
    const child = cut >= 0 ? folder.relativePath.slice(cut + 1) : folder.relativePath;
    const key = `${folder.storageNodeId}:${parent}`;
    const group = groups.get(key) ?? { storageNodeId: folder.storageNodeId, parent, children: new Set<string>() };
    group.children.add(child);
    groups.set(key, group);
  }
  if (rootNodes.size) {
    // The node root: every live entry is below it; its child directories are the first path segments.
    const rows = await prisma.$queryRaw<Array<{ storageNodeId: string; total: bigint; fileCount: bigint; folderCount: bigint }>>(Prisma.sql`
      SELECT e."storageNodeId", count(*) AS total, count(*) FILTER (WHERE NOT e.directory) AS "fileCount",
        count(DISTINCT e.child) FILTER (WHERE e.directory OR e.depth > 1) AS "folderCount"
      FROM (
        SELECT "storageNodeId", split_part("relativePath", '/', 1) AS child,
          cardinality(string_to_array("relativePath", '/')) AS depth,
          ${directoryExpr} AS directory
        FROM file_entries e
        WHERE "storageNodeId" IN (${Prisma.join([...rootNodes])}) AND NOT "isDeleted" AND "relativePath" <> ''
          AND ${readableStorageScopeSql(readable)}
          AND ${noRecycledAncestorForNodes([...rootNodes])} AND "relativePath" !~ ${storageStagingPathRegex}
      ) e GROUP BY e."storageNodeId"
    `);
    for (const row of rows) {
      totalEntries += row.total;
      counts.set(`${row.storageNodeId}:`, folderCounts(row));
    }
  }
  for (const group of groups.values()) {
    const depth = group.parent ? group.parent.split("/").length : 0;
    const rows = await prisma.$queryRaw<Array<{ child: string; fileCount: bigint; folderCount: bigint }>>(Prisma.sql`
      SELECT e.child,
        count(*) FILTER (WHERE NOT e.directory) AS "fileCount",
        count(DISTINCT e.grandchild) FILTER (WHERE e.directory OR e.depth > ${depth + 2}) AS "folderCount"
      FROM (
        SELECT split_part("relativePath", '/', ${depth + 1}) AS child,
          split_part("relativePath", '/', ${depth + 2}) AS grandchild,
          cardinality(string_to_array("relativePath", '/')) AS depth,
          ${directoryExpr} AS directory
        FROM file_entries e
        WHERE "storageNodeId" = ${group.storageNodeId} AND NOT "isDeleted" AND "relativePath" <> ''
          AND ${group.parent ? Prisma.sql`"relativePath" LIKE ${`${escapeLikeLiteral(group.parent)}/%`} ESCAPE '\\'` : Prisma.sql`TRUE`}
          AND cardinality(string_to_array("relativePath", '/')) > ${depth + 1}
          AND ${readableStorageScopeSql(readable)}
          AND ${noRecycledAncestorForNodes([group.storageNodeId])} AND "relativePath" !~ ${storageStagingPathRegex}
      ) e
      WHERE e.child IN (${Prisma.join([...group.children])})
      GROUP BY e.child
    `);
    for (const row of rows) {
      const relativePath = group.parent ? `${group.parent}/${row.child}` : row.child;
      counts.set(`${group.storageNodeId}:${relativePath}`, folderCounts(row));
    }
  }
  for (const folder of uniqueFolders) {
    const key = `${folder.storageNodeId}:${folder.relativePath}`;
    if (!counts.has(key)) counts.set(key, { fileCount: 0, folderCount: 0 });
  }
  return { counts, totalEntries: serializeBigInt(totalEntries) };
}

function folderCounts(row: { fileCount: bigint; folderCount: bigint }) {
  return { fileCount: serializeBigInt(row.fileCount), folderCount: serializeBigInt(row.folderCount) };
}
