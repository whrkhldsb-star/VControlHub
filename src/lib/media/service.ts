import { serializeEntrySize } from "@/lib/storage/serialize-bigint";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { visibleMediaQuery, type MediaListFilters } from "./library-query";
import { activeCustomerTeamWhere, rawActiveCustomerScope, seesAllCustomers, teamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { getReadableStorageScope, readableStoragePath, readableStorageScopeSql, type ReadableStorageScope } from "@/lib/storage/readable-scope";
import { isStorageStagingPath } from "@/lib/storage/staging-paths";
import { NotFoundError } from "@/lib/errors";
import { classifyMediaKind } from "@/lib/storage/mime-constants";
import { t } from "@/lib/i18n/service-translations";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import { assertNotRecycled, noRecycledAncestorSql } from "@/lib/storage/archive-access";
import { normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import { indexStorageNodes, type RecursiveIndexLimits, type RecursiveIndexResult } from "@/lib/storage/recursive-index";

export function classifyMedia(
  mimeType?: string | null,
  nameOrPath?: string | null,
) {
  return classifyMediaKind({
    mimeType,
    name: nameOrPath,
    relativePath: nameOrPath,
  });
}

function extensionOf(nameOrPath?: string | null) {
  const basename =
    (nameOrPath ?? "").trim().toLowerCase().split(/[\\/]/).at(-1) ?? "";
  const index = basename.lastIndexOf(".");
  return index > 0 ? basename.slice(index) : "";
}

function inferMediaMimeType(entry: {
  mimeType?: string | null;
  name?: string | null;
  relativePath?: string | null;
  mediaType: "image" | "video" | "audio";
}) {
  const mime = entry.mimeType?.trim().toLowerCase();
  if (mime && mime !== "application/octet-stream") return mime;

  const extension = extensionOf(entry.name) || extensionOf(entry.relativePath);
  const byExtension: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".avi": "video/x-msvideo",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
  };
  return byExtension[extension] ?? `${entry.mediaType}/*`;
}

const mediaItemSelect = {
  id: true,
  fileEntryId: true,
  name: true,
  mediaType: true,
  relativePath: true,
  size: true,
  favorite: true,
  tags: true,
  mimeType: true,
  createdAt: true,
  updatedAt: true,
  storageNode: {
    select: {
      id: true,
      name: true,
      driver: true,
      server: {
        select: { name: true },
      },
    },
  },
} as const;

const mediaStreamItemSelect = {
  ...mediaItemSelect,
  storageNode: {
    select: {
      id: true,
      name: true,
      basePath: true,
      driver: true,
      directAccessMode: true,
      publicBaseUrl: true,
      serverId: true,
      teamId: true,
      hostKeySha256: true,
      webdavConfigEncrypted: true,
      // The node's own endpoint overrides and the server's OS decide the
      // target and transport (resolveStorageSshCredentials), as for file
      // operations (sftp-node.ts): without them playback used the server's
      // host/user and, on Windows, its RDP port.
      host: true,
      port: true,
      username: true,
      server: {
        select: {
          id: true,
          name: true,
          teamId: true,
          // Customer-host pinning and the Agent job binding (see resolveStorageSshCredentials):
          // without them a customer host was dialled unpinned and Agent-only playback was refused.
          origin: true,
          agentTokenHash: true,
          host: true,
          port: true,
          username: true,
          connectionType: true,
          managementMode: true,
          operatingSystem: true,
          password: true,
          // Without the pin the streaming routes' enforceHostKeyPin would fail
          // every connection — resolveStorageSshCredentials can only forward
          // what this select returns.
          hostKeySha256: true,
          sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
        },
      },
    },
  },
} as const;

export { listMediaItems, listMediaPage, listMediaTags, countMediaItems, listMediaTypeCounts, getMediaNeighbors, MEDIA_PAGE_SIZE, MEDIA_MAX_PAGE_SIZE } from "./library-query";

/** Filters of the media list a detail page was opened from. */
export function mediaListFiltersFromHref(href: string): Omit<MediaListFilters, "session"> {
  const params = new URL(href, "http://media.local").searchParams;
  const type = params.get("type");
  return {
    mediaType: type === "image" || type === "video" || type === "audio" ? type : undefined,
    q: params.get("q")?.trim() || undefined,
    favorite: params.get("favorite") === "1" ? true : undefined,
    tag: params.get("tag")?.trim() || undefined,
  };
}

/** With credentials: the node as its SFTP connection is resolved from (mediaStreamItemSelect). */
export async function getMediaItem(
  id: string,
  session: TeamSession | null | undefined,
  options: { includeCredentials: true },
): Promise<Prisma.MediaItemGetPayload<{ select: typeof mediaStreamItemSelect }> & { fileRevision?: string } | null>;
export async function getMediaItem(
  id: string,
  session?: TeamSession | null,
  options?: { includeCredentials?: false },
): Promise<Prisma.MediaItemGetPayload<{ select: typeof mediaItemSelect }> | null>;
export async function getMediaItem(
  id: string,
  session?: TeamSession | null,
  options?: { includeCredentials?: boolean },
) {
  const nodeScope = session ? (seesAllCustomers(session) ? activeCustomerTeamWhere(session) : teamWhere(session)) : undefined;
  const item = await prisma.mediaItem.findFirst({
    where: { id, ...(nodeScope && { storageNode: nodeScope }) },
    select: options?.includeCredentials
      ? mediaStreamItemSelect
      : mediaItemSelect,
  });
  const resolved = item && await resolveAgainstFileEntry(item, options?.includeCredentials === true);
  if (!resolved?.storageNode) return null;
  const path = normalizeStorageRelativePath(resolved.relativePath);
  if (!path.ok) return null;
  if (session && !readableStoragePath(await getReadableStorageScope(session), resolved.storageNode.id, path.path)) return null;
  try {
    await assertNotRecycled(resolved.storageNode.id, path.path, "read", resolved.storageNode.driver);
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
  return resolved;
}

/**
 * The library is re-indexed only by a scan, so a row can describe a file
 * deleted, recycled, renamed or moved since then: it played (or showed the
 * thumbnail of) a recycle-bin file, and 404ed after a rename. Opening an item
 * now follows its file entry: none (deleted for good) drops the row, a
 * recycled one is hidden, and a new name or path is used and stored.
 */
async function resolveAgainstFileEntry<T extends { id: string; fileEntryId: string | null; name: string; relativePath: string; storageNode: { id: string } | null }>(item: T, includeRevision: boolean): Promise<(T & { fileRevision?: string }) | null> {
  const select = { name: true, relativePath: true, size: true, mimeType: true, storageNodeId: true, isDeleted: true, updatedAt: true, checksumSha256: true, storageVersion: true } as const;
  if (!item.storageNode) return null;
  const where = item.fileEntryId ? { id: item.fileEntryId } : {
    storageNodeId_relativePath: { storageNodeId: item.storageNode.id, relativePath: item.relativePath },
  };
  const entry = await prisma.fileEntry.findUnique({ where, select });
  if (!entry) {
    if (!item.fileEntryId) return item;
    await prisma.mediaItem.deleteMany({ where: { id: item.id } }).catch(() => undefined);
    return null;
  }
  if (entry.isDeleted || entry.storageNodeId !== item.storageNode?.id) return null;
  const fields = { ...(entry.size != null && { size: entry.size }), ...(entry.mimeType != null && { mimeType: entry.mimeType }) };
  const revision = includeRevision ? { fileRevision: [entry.updatedAt.toISOString(), entry.checksumSha256, entry.storageVersion].join(":") } : {};
  if (entry.relativePath === item.relativePath && entry.name === item.name) return { ...item, ...fields, ...revision };
  await prisma.mediaItem.updateMany({
    where: { id: item.id },
    data: { relativePath: entry.relativePath, name: entry.name },
  }).catch(() => undefined);
  return { ...item, ...fields, relativePath: entry.relativePath, name: entry.name, ...revision };
}

/** Deterministic page ordering shared by the scan loops below. */
const SCAN_ORDER_BY = [{ updatedAt: "asc" }, { id: "asc" }] as const;

/** The folder indexing a media scan does first: bounded, so a large library answers in about a minute. */
export const MEDIA_SCAN_INDEX_LIMITS: RecursiveIndexLimits = { maxDirectories: 2_000, maxDepth: 16, maxDurationMs: 60_000 };

export type MediaScanIndexing = RecursiveIndexResult & { nodes: number };

/**
 * Index the folders of every storage node the scan covers, subfolders included. The scan reads
 * the file index, and the index only held folders somebody had opened in the file manager: media in a
 * subfolder nobody had clicked was never found. Bounded; the result says when part of a library was left out.
 */
export async function indexMediaSourceFolders(
  session?: TeamSession | null,
  limits: Partial<RecursiveIndexLimits> = MEDIA_SCAN_INDEX_LIMITS,
): Promise<MediaScanIndexing> {
  const nodeScope = session ? activeCustomerTeamWhere(session) : {};
  const readable = session ? await getReadableStorageScope(session) : null;
  const page = (after?: string) => prisma.storageNode.findMany({
    where: { ...nodeScope, ...(after ? { id: { gt: after } } : {}) },
    select: { id: true, driver: true },
    orderBy: { id: "asc" },
    take: 500,
  });
  // The node list is already the scan's own scope; what the session may read on each is `readable`.
  return indexStorageNodes({ nodes: await page(), nextNodes: page, session, readable, limits });
}

/** What a scan did, for the summary under the scan button. */
export type MediaScanResult = {
  /** Media-like file entries the caller may read. */
  scanned: number;
  /** Entries indexed as media: created + updated + unchanged. */
  upserted: number;
  /** Media rows of entries that are gone or no longer media. */
  removed: number;
  created: number;
  updated: number;
  unchanged: number;
  byType: { image: number; video: number; audio: number };
  durationMs: number;
  indexing?: MediaScanIndexing;
};

/** Updates sent per transaction; inserts go as one statement per page. */
const MEDIA_UPDATE_BATCH = 100;

export type MediaScanCursor = { phase: "entries" | "deleted" | "orphans" | "done"; after?: string };
export const emptyMediaScanResult = (): MediaScanResult => ({ scanned: 0, upserted: 0, removed: 0,
  created: 0, updated: 0, unchanged: 0, byType: { image: 0, video: 0, audio: 0 }, durationMs: 0 });

export async function scanMediaFromFileEntries(
  userId?: string,
  session?: TeamSession | null,
  options: { indexFolders?: boolean; indexLimits?: Partial<RecursiveIndexLimits> } = {},
): Promise<MediaScanResult> {
  const startedAt = Date.now();
  const indexing = options.indexFolders ? await indexMediaSourceFolders(session, options.indexLimits) : undefined;
  const readable = session ? await getReadableStorageScope(session) : null;
  const result = emptyMediaScanResult();
  let cursor: MediaScanCursor = { phase: "entries" };
  while (cursor.phase !== "done") cursor = await scanMediaPage({ userId, session, readable, cursor, result });
  result.durationMs = Date.now() - startedAt;
  return indexing ? { ...result, indexing } : result;
}

/** A durable worker supplies a transaction and commits its cursor and counters with these writes.
 * Use an immutable id boundary there: the row a previous attempt ended on may since have vanished. */
export async function scanMediaPage(input: {
  userId?: string; session?: TeamSession | null; readable: ReadableStorageScope | null; target?: { id: string; teamId: string | null } | null;
  cursor: MediaScanCursor; result: MediaScanResult; tx?: Prisma.TransactionClient;
}): Promise<MediaScanCursor> {
  const { userId, session, readable, cursor: { phase, after }, result, tx } = input;
  const db = tx ?? prisma;
  const take = tx ? MEDIA_UPDATE_BATCH : 1000;
  const scopedNode = { ...(session && { storageNode: { ...activeCustomerTeamWhere(session), ...(input.target && { teamId: input.target.teamId }) } }),
    ...(input.target && { storageNodeId: input.target.id }) };
  const boundary = tx && after ? { id: { gt: after } } : {};
  const paging = { take, orderBy: tx ? [{ id: "asc" as const }] : [...SCAN_ORDER_BY],
    ...(!tx && after ? { cursor: { id: after }, skip: 1 } : {}) };
  const next = (page: { id: string }[], nextPhase: MediaScanCursor["phase"]): MediaScanCursor =>
    page.length === take ? { phase, after: page[page.length - 1]!.id } : { phase: nextPhase };
  const fetchScanPage = () => db.fileEntry.findMany({
      where: {
        entryType: "FILE",
        isDeleted: false,
        ...scopedNode,
        ...boundary,
        OR: [
          { mimeType: { startsWith: "image/" } },
          { mimeType: { startsWith: "video/" } },
          { mimeType: { startsWith: "audio/" } },
          { name: { endsWith: ".jpg", mode: "insensitive" } },
          { name: { endsWith: ".jpeg", mode: "insensitive" } },
          { name: { endsWith: ".png", mode: "insensitive" } },
          { name: { endsWith: ".gif", mode: "insensitive" } },
          { name: { endsWith: ".webp", mode: "insensitive" } },
          { name: { endsWith: ".avif", mode: "insensitive" } },
          { name: { endsWith: ".mp4", mode: "insensitive" } },
          { name: { endsWith: ".m4v", mode: "insensitive" } },
          { name: { endsWith: ".webm", mode: "insensitive" } },
          { name: { endsWith: ".mkv", mode: "insensitive" } },
          { name: { endsWith: ".mov", mode: "insensitive" } },
          { name: { endsWith: ".avi", mode: "insensitive" } },
          { name: { endsWith: ".mp3", mode: "insensitive" } },
          { name: { endsWith: ".m4a", mode: "insensitive" } },
          { name: { endsWith: ".aac", mode: "insensitive" } },
          { name: { endsWith: ".flac", mode: "insensitive" } },
          { name: { endsWith: ".wav", mode: "insensitive" } },
          { name: { endsWith: ".ogg", mode: "insensitive" } },
          { name: { endsWith: ".opus", mode: "insensitive" } },
        ],
      },
      ...paging,
    });
  if (phase === "entries") {
    const page = await fetchScanPage();
    const readablePage = page.filter((entry) => !isStorageStagingPath(entry.relativePath) && readableStoragePath(readable, entry.storageNodeId, entry.relativePath));
    result.scanned += readablePage.length;
    await indexPage(readablePage);
    return next(page, readable === null ? "deleted" : "done");
  }
  const removeStale = async (ids: string[]) => {
    if (ids.length) result.removed += (await db.mediaItem.deleteMany({ where: { ...scopedNode, fileEntryId: { in: ids } } })).count;
  };
  if (readable !== null || phase === "done") return { phase: "done" };
  if (phase === "deleted") {
    const page = await db.fileEntry.findMany({ where: { OR: [{ isDeleted: true }, { entryType: { not: "FILE" } }], ...scopedNode, ...boundary },
      ...paging, select: { id: true } });
    await removeStale(page.map(entry => entry.id));
    return next(page, "orphans");
  }
  // A rescan hard-deletes the index row of a file that is gone (WebDAV/SFTP
  // sync), and MediaItem.fileEntryId has no foreign key, so nothing above can
  // find that media: it lingered, and the file reappearing added a duplicate.
  // Media whose FileEntry no longer exists, or no longer is media, is stale
  // too; media without a FileEntry source is left alone.
  const page = await db.mediaItem.findMany({ where: { fileEntryId: { not: null }, ...scopedNode, ...(after && { id: { gt: after } }) },
    orderBy: { id: "asc" }, take, select: { id: true, fileEntryId: true } });
  const referenced = page.map(item => item.fileEntryId!);
  if (referenced.length) {
    const live = new Set((await db.fileEntry.findMany({ where: { ...scopedNode, id: { in: referenced } }, select: { id: true, name: true, relativePath: true, mimeType: true } }))
      .filter(entry => classifyMedia(entry.mimeType, entry.name || entry.relativePath)).map(entry => entry.id));
    await removeStale(referenced.filter(id => !live.has(id)));
  }
  return next(page, "done");

  /**
   * One page of entries in a few statements: their media rows are read at once, new ones are inserted
   * in one statement, and only rows whose fields changed are written. The scan used to upsert every entry on
   * its own — a thousand round trips for a page that usually changed nothing.
   */
  async function indexPage(entries: Awaited<ReturnType<typeof fetchScanPage>>) {
    const media = entries.flatMap((entry) => {
      const mediaType = classifyMedia(entry.mimeType, entry.name || entry.relativePath);
      if (!mediaType) return [];
      const fields = {
        name: entry.name,
        relativePath: entry.relativePath,
        mimeType: inferMediaMimeType({ mimeType: entry.mimeType, name: entry.name, relativePath: entry.relativePath, mediaType }),
        mediaType,
        size: entry.size ?? null,
        storageNodeId: entry.storageNodeId,
      };
      return [{ fileEntryId: entry.id, revision: entry.updatedAt, fields }];
    });
    if (media.length === 0) return;
    const existing = await db.mediaItem.findMany({
      where: { fileEntryId: { in: media.map((item) => item.fileEntryId) } },
      select: { id: true, fileEntryId: true, name: true, relativePath: true, mimeType: true, mediaType: true, size: true, storageNodeId: true },
    });
    const byEntry = new Map(existing.map((row) => [row.fileEntryId, row]));
    const inserts: typeof media = [];
    const changes: Array<{ id: string; fields: (typeof media)[number]["fields"] }> = [];
    for (const item of media) {
      const row = byEntry.get(item.fileEntryId);
      if (!row) {
        inserts.push(item);
      } else if (
        row.name !== item.fields.name || row.relativePath !== item.fields.relativePath || row.mimeType !== item.fields.mimeType
        || row.mediaType !== item.fields.mediaType || row.storageNodeId !== item.fields.storageNodeId
        || String(row.size ?? "") !== String(item.fields.size ?? "")
      ) {
        changes.push({ id: row.id, fields: item.fields });
      } else {
        result.unchanged += 1;
        result.byType[item.fields.mediaType] += 1;
      }
    }
    // fileEntryId has no FK. Re-read and lock the live, readable file in the insert itself;
    // an inventory delete or move that won since the page read contributes no media or count.
    if (inserts.length) {
      const candidates = inserts.map(({ fileEntryId, revision, fields: f }) => Prisma.sql`(${fileEntryId}, ${f.storageNodeId}, ${f.relativePath}, ${revision}::timestamp, ${f.mediaType}, ${f.mimeType})`);
      const created = await db.$queryRaw<{ mediaType: keyof MediaScanResult["byType"] }[]>(Prisma.sql`INSERT INTO media_items
        (id, "fileEntryId", "storageNodeId", name, "relativePath", "mimeType", "mediaType", size, tags, "createdBy", "updatedAt")
        SELECT gen_random_uuid()::text, e.id, e."storageNodeId", e.name, e."relativePath", c.mime, c.kind, e.size, ARRAY[]::text[], ${userId ?? null}, CURRENT_TIMESTAMP
        FROM file_entries e JOIN (VALUES ${Prisma.join(candidates)}) c(id, node, path, revision, kind, mime)
          ON (e.id, e."storageNodeId", e."relativePath", e."updatedAt") = (c.id, c.node, c.path, c.revision)
        JOIN "StorageNode" n ON n.id = e."storageNodeId"
        WHERE e."entryType" = 'FILE' AND NOT e."isDeleted" AND ${readableStorageScopeSql(readable)} AND ${noRecycledAncestorSql}
          ${session ? Prisma.sql`AND ${rawActiveCustomerScope(session, Prisma.sql`n."teamId"`)}` : Prisma.empty}
          ${input.target ? Prisma.sql`AND n.id = ${input.target.id} AND n."teamId" IS NOT DISTINCT FROM ${input.target.teamId}` : Prisma.empty}
        FOR SHARE OF e, n ON CONFLICT ("fileEntryId") DO NOTHING RETURNING "mediaType"`);
      result.created += created.length;
      for (const row of created) result.byType[row.mediaType] += 1;
    }
    for (let start = 0; start < changes.length; start += MEDIA_UPDATE_BATCH) {
      const batch = changes.slice(start, start + MEDIA_UPDATE_BATCH);
      const writes = batch.map(change => db.mediaItem.updateMany({ where: { id: change.id }, data: change.fields }));
      const results = tx ? await Promise.all(writes) : await prisma.$transaction(writes);
      results.forEach(({ count }, i) => {
        result.updated += count;
        result.byType[batch[i]!.fields.mediaType] += count;
      });
    }
    result.upserted = result.created + result.updated + result.unchanged;
  }

}

export async function updateMediaTags(input: {
  id: string;
  tags?: string[];
  favorite?: boolean;
  session?: TeamSession | null;
}) {
  const changes = [
    ...(input.tags !== undefined ? [Prisma.sql`tags = ${input.tags}::text[]`] : []),
    ...(input.favorite !== undefined ? [Prisma.sql`favorite = ${input.favorite}`] : []),
  ];
  if (changes.length) {
    const visible = await visibleMediaQuery({ session: input.session }, input.id);
    const count = await prisma.$executeRaw(Prisma.sql`UPDATE media_items SET ${Prisma.join(changes)},
      "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id IN (SELECT id FROM (${visible}) eligible)`);
    if (!count) throw new NotFoundError(t("backend.media.mediaItemNotFound"));
  }
  const item = await getMediaItem(input.id, input.session);
  if (!item) throw new NotFoundError(t("backend.media.mediaItemNotFound"));
  return serializeEntrySize(item);
}
