import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { pathEquals, pathStartsWith, statBackingObject } from "@/lib/storage";
import { findEntry, normalizeWebDavRelativePath, type loadNode, type WebDavContext } from "./handler-internals";

export function destinationRelativePath(
  storageNodeId: string,
  destinationHeader: string | null,
  requestUrl: URL,
): string {
  if (!destinationHeader)
    throw new ValidationError(t("backend.webdav.destinationHeaderRequired"));
  // URL removes parent segments, including encoded dots, before exposing pathname.
  const rawPath = destinationHeader.trim().split(/[?#]/, 1)[0]!.replace(/[\t\r\n]/g, "");
  if (/(?:^|[\\/])(?:\.|%2e){2}(?=[\\/]|$)/i.test(rawPath)) {
    throw new ValidationError(t("backend.storagePath.dotSegments"));
  }
  let destUrl: URL;
  try {
    destUrl = new URL(destinationHeader, requestUrl.origin);
  } catch {
    throw new ValidationError(t("backend.webdav.invalidDestinationHeader"));
  }
  // Next/proxies can expose an internal origin here. Only the explicitly
  // configured public site is an additional trusted origin, never forwarded headers.
  let publicOrigin: string | undefined;
  const publicBaseUrl = config.app.baseUrl;
  if (publicBaseUrl) {
    try {
      const publicUrl = new URL(publicBaseUrl);
      if (["http:", "https:"].includes(publicUrl.protocol)) publicOrigin = publicUrl.origin;
    } catch { /* Invalid optional configuration must not broaden accepted origins. */ }
  }
  if (destUrl.origin !== requestUrl.origin && destUrl.origin !== publicOrigin) {
    throw new ValidationError(
      t("backend.webdav.destinationMustStayOnTheSameOrigin"),
    );
  }
  // Require a path boundary after the node id so nodeId "abc" cannot match
  // "/api/webdav/abc-evil/..." (prefix IDOR across storage nodes).
  const base = `/api/webdav/${encodeURIComponent(storageNodeId)}`;
  // Also accept unencoded id segment (route params are raw ids).
  const baseRaw = `/api/webdav/${storageNodeId}`;
  const pathName = destUrl.pathname;
  const matchesBase = (b: string) =>
    pathName === b || pathName === `${b}/` || pathName.startsWith(`${b}/`);
  if (!matchesBase(base) && !matchesBase(baseRaw)) {
    throw new ValidationError(
      t("backend.webdav.destinationMustStayOnTheSameStorageNode"),
    );
  }
  const rest = pathName.startsWith(`${base}/`)
    ? pathName.slice(`${base}/`.length)
    : pathName.startsWith(`${baseRaw}/`)
      ? pathName.slice(`${baseRaw}/`.length)
      : pathName === base ||
          pathName === `${base}/` ||
          pathName === baseRaw ||
          pathName === `${baseRaw}/`
        ? ""
        : null;
  if (rest === null)
    throw new ValidationError(t("backend.webdav.invalidDestinationPath"));
  return normalizeWebDavRelativePath(rest);
}

/** A stale file row must not let an overwrite move a whole directory as a single file. */
export async function assertIndexedKind(
  node: Awaited<ReturnType<typeof loadNode>>,
  relativePath: string,
  entryType: string,
) {
  const physical = await statBackingObject({ storageNode: node, relativePath });
  if (physical && physical.isDirectory !== (entryType === "DIRECTORY")) {
    throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
  }
}

/** MOVE and COPY must also respect Overwrite: F when only the backing object exists. */
export async function inspectDestination(
  ctx: WebDavContext,
  request: Request,
  node: Awaited<ReturnType<typeof loadNode>>,
  destPath: string,
  caseInsensitive: boolean,
) {
  const existingDest = await findEntry(ctx.storageNodeId, destPath, caseInsensitive);
  const overwrite =
    (request.headers.get("overwrite") ?? "T").toUpperCase() !== "F";
  const unindexed = existingDest ? null : await statBackingObject({ storageNode: node, relativePath: destPath });
  if (!overwrite && (existingDest || unindexed)) {
    // RFC 4918 §9.8.5 / §9.9.4: 412, not 409 — clients read 409 as
    // "an ancestor collection is missing".
    throw new BusinessError(
      t("backend.webdav.destinationExistsAndOverwriteIsF"),
      undefined,
      412,
    );
  }
  if (existingDest) await assertIndexedKind(node, destPath, existingDest.entryType);
  return { existingDest, unindexed, overwrite };
}

/**
 * Recycle-bin rows at `relativePath` (and below it). A file-manager delete is
 * index-only — the bytes of a recycled file stay at its path until purged — so
 * any WebDAV write there would silently destroy them, and the row still holds
 * the unique (storageNodeId, relativePath) slot.
 */
export async function recycledRowsAt(storageNodeId: string, relativePath: string, caseInsensitive = false) {
  return prisma.fileEntry.findMany({
    where: {
      storageNodeId,
      isDeleted: true,
      ...rowsAtOrBelow(relativePath, caseInsensitive),
    },
    select: { id: true, relativePath: true, entryType: true },
    take: 10_001,
  });
}

/** 409 when a recycled file still has bytes where the write would land. */
export async function assertRecycledBytesSafe(
  node: Awaited<ReturnType<typeof loadNode>>,
  rows: Array<{ relativePath: string; entryType: string }>,
) {
  if (rows.length > 10_000) {
    throw new ConflictError(t("backend.webdav.destinationHeldByRecycleBin", { path: `/${rows[0]!.relativePath}` }));
  }
  for (const row of rows) {
    if (row.entryType !== "FILE") continue;
    if (await statBackingObject({ storageNode: node, relativePath: row.relativePath })) {
      throw new ConflictError(t("backend.webdav.destinationHeldByRecycleBin", { path: `/${row.relativePath}` }));
    }
  }
}

/** Index rows at `relativePath` and below it. */
function rowsAtOrBelow(relativePath: string, caseInsensitive = false) {
  return { OR: [{ relativePath: pathEquals(relativePath, caseInsensitive) }, { relativePath: pathStartsWith(`${relativePath}/`, caseInsensitive) }] };
}

/**
 * Entries at or below `relativePath` that have version blobs, listed before
 * their rows are dropped: the blobs are removed once the drop has committed.
 */
export async function versionOwnersAt(storageNodeId: string, relativePath: string, except?: string, caseInsensitive = false): Promise<string[]> {
  const rows = await prisma.fileVersion.findMany({
    where: { fileEntry: { storageNodeId, ...rowsAtOrBelow(relativePath, caseInsensitive), ...(except ? { id: { not: except } } : {}) } },
    select: { fileEntryId: true },
    distinct: ["fileEntryId"],
  });
  return rows.map((row) => row.fileEntryId);
}

/**
 * Drop every index row at `relativePath` or below it: what a DELETE removes,
 * or what an overwrite replaces (recycle-bin rows whose bytes are already gone
 * included), in one statement. Overwritten rows used to be soft-deleted under
 * a tombstone prefix: in the recycle bin they could never be restored (their
 * bytes were gone), their history was unreachable (a deleted entry lists no
 * versions), and their version blobs stayed on disk. `except` keeps the row of
 * a file replaced in place.
 */
export async function dropRowsAt(
  tx: Pick<typeof prisma, "fileEntry">,
  storageNodeId: string,
  relativePath: string,
  except?: string,
  caseInsensitive = false,
) {
  await tx.fileEntry.deleteMany({
    where: { storageNodeId, ...rowsAtOrBelow(relativePath, caseInsensitive), ...(except ? { id: { not: except } } : {}) },
  });
}

/**
 * Revoke the live shares of what was at `relativePath` or below it, so that
 * none serves whatever is later put there. A share of an enclosing folder
 * stays: unlike a recycle-bin delete, the bytes are gone, not hidden.
 */
export async function revokeSharesAt(
  tx: Pick<typeof prisma, "shareLink">,
  storageNodeId: string,
  relativePath: string,
  caseInsensitive = false,
) {
  await tx.shareLink.updateMany({
    where: {
      storageNodeId,
      revokedAt: null,
      OR: [{ path: pathEquals(relativePath, caseInsensitive) }, { path: pathStartsWith(`${relativePath}/`, caseInsensitive) }],
    },
    data: { revokedAt: new Date() },
  });
}
