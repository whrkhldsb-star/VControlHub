import { escapeLikeLiteral as escapeLikePrefix } from "@/lib/db/like-pattern";
import { createHash } from "node:crypto";

import type { SessionPayload } from "@/lib/auth/session";
import { storageNodeTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import {
  BusinessError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { storageStagingPathRegex } from "@/lib/storage/staging-paths";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { isStorageDriverName } from "@/lib/storage/drivers/capabilities";
import {
  createManagedFolder,
} from "@/lib/storage/fs-backend";
import {
  type StorageFileNode,
  storageFileNodeSelect,
} from "@/lib/storage/file-content";
import {
  isCaseInsensitiveStorageNode,
  normalizeStorageRelativePath,
} from "@/lib/storage/path-utils";
import { createFileEntry } from "@/lib/storage/service-entries";
import type { PropFindItem } from "./xml";

export type WebDavContext = {
  session: SessionPayload;
  storageNodeId: string;
  relativePath: string;
  requestUrl: URL;
  rangeHeader?: string | null;
  ifRange?: string | null;
};

export type WebDavFileEntryItem = {
  id?: string | null;
  name: string;
  relativePath: string;
  entryType: string;
  size?: bigint | number | null;
  mimeType?: string | null;
  updatedAt?: Date | null;
};

function encodeHrefPath(segments: string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}

export function buildWebDavHref(
  storageNodeId: string,
  relativePath: string,
  isCollection: boolean,
): string {
  const base = `/api/webdav/${encodeURIComponent(storageNodeId)}`;
  const cleaned = relativePath.replace(/^\/+|\/+$/g, "");
  if (!cleaned) return `${base}/`;
  const href = `${base}/${encodeHrefPath(cleaned.split("/"))}`;
  return isCollection ? `${href}/` : href;
}

/**
 * `raw` is a path as the client sent it (a Destination header: still percent-encoded, so each segment is decoded
 * here) or, with `alreadyDecoded`, the segments of a Next.js catch-all route, which Next has decoded once already:
 * decoding those again turned a file called `report%201.pdf` into `report 1.pdf` (a PUT then overwrote that other
 * file) and `a%252Fb` into a folder `a` holding `b`.
 */
export function normalizeWebDavRelativePath(
  raw: string | string[] | undefined,
  options: { alreadyDecoded?: boolean } = {},
): string {
  const joined = Array.isArray(raw) ? raw.join("/") : (raw ?? "");
  const decoded = options.alreadyDecoded
    ? joined
    : joined
        .split("/")
        .map((part) => {
          try {
            return decodeURIComponent(part);
          } catch {
            return part;
          }
        })
        .join("/");
  if (!decoded || decoded === "/") return "";
  const normalized = normalizeStorageRelativePath(decoded);
  if (!normalized.ok) throw new ValidationError(normalized.reason);
  return normalized.path;
}

export function supportsWebDavDriver(driver: string) {
  return isStorageDriverName(driver);
}

export async function loadNode(
  storageNodeId: string,
  session: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
): Promise<StorageFileNode & { name: string }> {
  // Quarantine unassigned (teamId null) nodes to team:manage — a storage node
  // is a security root, so WebDAV mounting must not reach another tenant's
  // legacy node by id even before requireAccess runs.
  const node = await prisma.storageNode.findFirst({
    where: { id: storageNodeId, ...storageNodeTeamWhere(session) },
    select: { ...storageFileNodeSelect, name: true },
  });
  if (!node || !supportsWebDavDriver(node.driver)) {
    throw new NotFoundError(
      t("backend.webdav.storageNodeNotFoundOrNotWebdavCapable"),
    );
  }
  return node as StorageFileNode & { name: string };
}

export async function requireAccess(
  session: SessionPayload,
  storageNodeId: string,
  relativePath: string,
  operation: "read" | "write" | "delete",
  writeBytes?: number | bigint,
  capacity?: { measureMove?: Parameters<typeof assertStorageAccess>[0]["measureMove"]; largestFileBytes?: number | bigint; movedFrom?: string },
) {
  const decision = await assertStorageAccess({
    session,
    storageNodeId,
    relativePath: relativePath || "",
    operation,
    writeBytes,
    ...capacity,
  });
  if (!decision.allowed) {
    throw new BusinessError(
      storageAccessDeniedCopy(decision.reason),
    );
  }
  return decision;
}

export function parentRelativePath(relativePath: string): string {
  if (!relativePath) return "";
  const index = relativePath.lastIndexOf("/");
  return index <= 0 ? "" : relativePath.slice(0, index);
}

export function entryName(relativePath: string): string {
  if (!relativePath) return "";
  const index = relativePath.lastIndexOf("/");
  return index < 0 ? relativePath : relativePath.slice(index + 1);
}

export async function findEntry(storageNodeId: string, relativePath: string, caseInsensitive = false) {
  if (!relativePath) return null;
  return prisma.fileEntry.findFirst({
    where: {
      storageNodeId,
      relativePath: caseInsensitive ? { equals: escapeLikePrefix(relativePath), mode: "insensitive" as const } : relativePath,
      isDeleted: false,
    },
  });
}

export function weakEtag(input: {
  id?: string | null;
  size?: bigint | number | null;
  updatedAt?: Date | null;
}): string | null {
  if (!input.id && input.size == null && !input.updatedAt) return null;
  const basis = `${input.id ?? ""}:${input.size?.toString() ?? ""}:${input.updatedAt?.getTime() ?? ""}`;
  const hash = createHash("sha1").update(basis).digest("hex").slice(0, 16);
  return `W/"${hash}"`;
}

export function toPropFindItem(
  storageNodeId: string,
  entry: WebDavFileEntryItem,
): PropFindItem {
  const isCollection = entry.entryType === "DIRECTORY";
  return {
    href: buildWebDavHref(storageNodeId, entry.relativePath, isCollection),
    displayName: entry.name,
    isCollection,
    contentLength: entry.size == null ? null : Number(entry.size),
    contentType: entry.mimeType,
    lastModified: entry.updatedAt,
    etag: isCollection ? weakEtag(entry) : undefined,
  };
}

/** Most children a single PROPFIND response will enumerate. */
export const MAX_PROPFIND_CHILDREN = 5000;

/** Escape the LIKE metacharacters in a literal path prefix. */
export { escapeLikePrefix };

type DirectChildRow = {
  id: string;
  name: string;
  relativePath: string;
  entryType: string;
  size: bigint | null;
  mimeType: string | null;
  updatedAt: Date | null;
};

/**
 * Direct children of `parentPath` ("" = the storage node root).
 *
 * The depth test has to run in the database. A `relativePath LIKE 'parent/%'`
 * query matches the WHOLE subtree, so the previous `take: 5000` + JS
 * "is this a direct child?" filter silently dropped direct children as soon as a
 * directory had more than 5000 descendants — the client got a short listing with
 * no error, and a sync client reads a vanished entry as a remote deletion.
 *
 * `parentId` cannot be used instead: WebDAV's own `createFileEntry` calls never
 * populate it and MOVE never rewrites it, so the path is the only source of
 * truth (which is what DELETE/MOVE already assume).
 *
 * Returns `truncated: true` rather than a quietly shortened list when a single
 * directory holds more than `limit` direct children.
 */
export async function listDirectChildren(
  storageNodeId: string,
  parentPath: string,
  limit: number = MAX_PROPFIND_CHILDREN,
  caseInsensitive = false,
): Promise<{ rows: DirectChildRow[]; truncated: boolean }> {
  const prefix = parentPath ? `${parentPath}/` : "";
  const matchPrefix = caseInsensitive ? prefix.toLowerCase() : prefix;
  // length(text) supplies an integer substring offset and counts Unicode like
  // PostgreSQL, avoiding both its regex overload and JavaScript UTF-16 offsets.
  const rows = caseInsensitive
    ? await prisma.$queryRaw<DirectChildRow[]>`
      SELECT id, name, "relativePath", "entryType"::text AS "entryType",
             size, "mimeType", "updatedAt"
      FROM file_entries
      WHERE "storageNodeId" = ${storageNodeId}
        AND "isDeleted" = false
        AND lower("relativePath") LIKE ${`${escapeLikePrefix(matchPrefix)}%`} ESCAPE '\\'
        AND length(lower("relativePath")) > length(${matchPrefix}::text)
        AND position('/' in substring(lower("relativePath") from (length(${matchPrefix}::text) + 1))) = 0
        AND lower("relativePath") !~ ${storageStagingPathRegex}
      ORDER BY "entryType" ASC, name ASC, id ASC
      LIMIT ${limit + 1}
    `
    : await prisma.$queryRaw<DirectChildRow[]>`
      SELECT id, name, "relativePath", "entryType"::text AS "entryType",
             size, "mimeType", "updatedAt"
      FROM file_entries
      WHERE "storageNodeId" = ${storageNodeId}
        AND "isDeleted" = false
        AND "relativePath" LIKE ${`${escapeLikePrefix(prefix)}%`} ESCAPE '\\'
        AND length("relativePath") > length(${prefix}::text)
        AND position('/' in substring("relativePath" from (length(${prefix}::text) + 1))) = 0
        AND "relativePath" !~ ${storageStagingPathRegex}
      ORDER BY "entryType" ASC, name ASC, id ASC
      LIMIT ${limit + 1}
    `;
  if (rows.length > limit) return { rows: rows.slice(0, limit), truncated: true };
  return { rows, truncated: false };
}

export async function ensureDirectoryIndexAndBacking(input: {
  session: SessionPayload;
  node: StorageFileNode & { name?: string };
  storageNodeId: string;
  relativePath: string;
}) {
  if (!input.relativePath) return;
  const caseInsensitive = isCaseInsensitiveStorageNode(input.node);
  const segments = input.relativePath.split("/").filter(Boolean);
  let built = "";
  for (const segment of segments) {
    built = built ? `${built}/${segment}` : segment;
    await assertNotRecycled(input.storageNodeId, built, "write", input.node.driver, caseInsensitive);
    const existing = await findEntry(input.storageNodeId, built, caseInsensitive);
    if (existing) {
      if (existing.entryType !== "DIRECTORY") {
        throw new ConflictError(
          t("backend.webdav.pathComponentIsAFile", { path: built }),
        );
      }
      continue;
    }
    await requireAccess(input.session, input.storageNodeId, built, "write");
    const directory = await createManagedFolder({
      storageNode: input.node,
      relativePath: built,
      allowExisting: true,
    });
    try {
      await createFileEntry({
        storageNodeId: input.storageNodeId,
        name: segment,
        entryType: "DIRECTORY",
        relativePath: built,
      });
    } catch (error) {
      if (directory.removeIfEmpty) {
        // Another request may already have indexed this directory.
        const indexed = await prisma.fileEntry.findFirst({
          where: {
            storageNodeId: input.storageNodeId,
            relativePath: caseInsensitive ? { equals: escapeLikePrefix(built), mode: "insensitive" as const } : built,
          },
          select: { id: true },
        }).catch(() => true);
        if (!indexed) await directory.removeIfEmpty().catch(() => undefined);
      }
      throw error;
    }
  }
}
