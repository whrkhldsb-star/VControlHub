import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import type { Readable } from "node:stream";
import path from "node:path";
import { isStorageStagingPath } from "./staging-paths";
import { indexedAncestors, normalizeIndexedPath } from "./indexed-path";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { hasCaseInsensitiveLocalPaths, isCaseInsensitiveStorageNode } from "./path-utils";
import { findStorageDriverCapabilities, sshBoundDrivers, storageDriverNames } from "./drivers/capabilities";

/** A relative path in the form the file index stores: no leading, trailing or doubled slashes, no "." segments. */
/**
 * The recycle bin's part of `relativePath`: whether the path itself, or a folder above it, is in the bin
 * (`onPath`), and the binned entries below it (`below`). Soft delete only changes the index; the bytes stay on
 * disk, so every operation that reads the disk for the user has to ask.
 */
export async function recycledAround(storageNodeId: string, rawRelativePath: string, driver?: string): Promise<{ onPath: boolean; below: string[] }> {
  // The index stores normalized paths, while the disk and tar accept "photos/" or "dir//a.zip": compared raw,
  // those spellings matched no bin entry and brought deleted files back through compress, extract and preview.
  const relativePath = normalizeIndexedPath(rawRelativePath);
  const ancestors = indexedAncestors(relativePath);
  const insensitive = hasCaseInsensitiveLocalPaths(driver);
  const mode = insensitive ? { mode: "insensitive" as const } : {};
  const key = (path: string) => insensitive ? path.toLowerCase() : path;
  const deleted = await prisma.fileEntry.findMany({
    where: {
      storageNodeId,
      isDeleted: true,
      OR: [
        { relativePath: { in: ancestors, ...mode } },
        { relativePath: { startsWith: escapeLikeLiteral(`${relativePath}/`), ...mode } },
      ],
    },
    select: { relativePath: true },
    take: 10001,
  });
  if (deleted.length > 10000) throw new ValidationError(apiCopy("apiCopy.files.op.entries"));
  return {
    onPath: deleted.some((entry) => ancestors.some(ancestor => key(ancestor) === key(entry.relativePath))),
    below: deleted.filter((entry) => key(entry.relativePath).startsWith(key(relativePath) + "/")).map((entry) => entry.relativePath),
  };
}

/** Uncorrelated tombstone sets can be hashed once. Only whole slash-delimited prefixes are looked up;
 * %, _, empty segments and sibling names are literal. The outer file/effective media path is aliased e. */
export function noRecycledAncestorForNodes(nodeIds?: string[]) {
  const nodes = nodeIds?.length ? Prisma.sql`AND bin."storageNodeId" IN (${Prisma.join(nodeIds)})` : Prisma.empty;
  const localDrivers = storageDriverNames.filter(hasCaseInsensitiveLocalPaths);
  const folded = Prisma.sql`e."storageNodeId" IN (SELECT n.id FROM "StorageNode" n LEFT JOIN servers s ON s.id = n."serverId" WHERE
    ${localDrivers.length ? Prisma.sql`n.driver::text IN (${Prisma.join(localDrivers)}) OR` : Prisma.empty}
    (n.driver::text IN (${Prisma.join(sshBoundDrivers)}) AND (s."operatingSystem" = 'WINDOWS' OR n."basePath" ~ ${String.raw`^/?[A-Za-z]:(/|\\|$)`})))`;
  // IS TRUE keeps IN as a hashable uncorrelated subplan. Pulling it up as a semi-join instead
  // can rescan a node's entire recycle bin for each file in a multi-node folder count.
  return Prisma.sql`NOT (CASE WHEN ${folded} THEN EXISTS (
    SELECT 1 FROM (SELECT string_to_array(lower(e."relativePath"), '/') AS parts) p,
      LATERAL generate_series(1, greatest(1, cardinality(p.parts))) depth
    WHERE ((e."storageNodeId", array_to_string(p.parts[1:depth], '/')) IN
      (SELECT bin."storageNodeId", lower(bin."relativePath") FROM file_entries bin WHERE bin."isDeleted" ${nodes})) IS TRUE
  ) ELSE EXISTS (
    SELECT 1 FROM (SELECT string_to_array(e."relativePath", '/') AS parts) p,
      LATERAL generate_series(1, cardinality(p.parts) - 1) depth
    WHERE ((e."storageNodeId", array_to_string(p.parts[1:depth], '/')) IN
      (SELECT bin."storageNodeId", bin."relativePath" FROM file_entries bin WHERE bin."isDeleted" ${nodes})) IS TRUE
  ) END)`;
}

export const noRecycledAncestorSql = noRecycledAncestorForNodes();

/** Never create another index row for an existing Windows filename or ambiguous parent. */
export async function assertCanonicalWritePath(nodeId: string, relativePath: string, driver: string, caseInsensitive?: boolean) {
  if (!(caseInsensitive ?? hasCaseInsensitiveLocalPaths(driver))) return;
  const ancestors = indexedAncestors(relativePath);
  const rows = await prisma.fileEntry.findMany({
    where: { storageNodeId: nodeId, relativePath: { in: ancestors, mode: "insensitive" } },
    select: { relativePath: true },
  });
  if (rows.some(row => !ancestors.includes(row.relativePath))) {
    throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
  }
}

async function resolveCaseInsensitiveRecycle(
  storageNodeId: string,
  driver?: string,
  windowsOpenSsh?: boolean,
): Promise<boolean> {
  if (windowsOpenSsh !== undefined) {
    if (windowsOpenSsh) return true;
    if (driver !== undefined) return hasCaseInsensitiveLocalPaths(driver);
  } else if (driver !== undefined && findStorageDriverCapabilities(driver)?.serverBinding !== "ssh") {
    return hasCaseInsensitiveLocalPaths(driver);
  }
  const storageNodeModel = prisma.storageNode as
    | {
        findUnique?: typeof prisma.storageNode.findUnique;
        findFirst?: typeof prisma.storageNode.findFirst;
      }
    | undefined;
  const node = storageNodeModel?.findUnique
    ? await storageNodeModel.findUnique({
        where: { id: storageNodeId },
        select: {
          driver: true,
          basePath: true,
          server: { select: { operatingSystem: true } },
        },
      })
    : storageNodeModel?.findFirst
      ? await storageNodeModel.findFirst({
          where: { id: storageNodeId },
          select: {
            driver: true,
            basePath: true,
            server: { select: { operatingSystem: true } },
          },
        })
      : undefined;
  if (node === undefined) {
    return Boolean(windowsOpenSsh) || hasCaseInsensitiveLocalPaths(driver);
  }
  if (!node) {
    return true;
  }
  const effectiveDriver = driver ?? node.driver;
  if (windowsOpenSsh === false) return hasCaseInsensitiveLocalPaths(effectiveDriver);
  return isCaseInsensitiveStorageNode({ ...node, driver: effectiveDriver });
}

/**
 * Let go of recycle-bin rows on `relativePath` (and the folders above it) that hold nothing — the rows the
 * old LOCAL / SFTP directory sync left for files removed outside the hub. True when at least one
 * was released, so the caller reads the index again. A file deleted in the hub keeps its bytes and its row.
 *
 * Never throws: when the storage cannot be asked, the row stays and the caller refuses the write as before.
 */
export async function releaseStaleRecycleHold(storageNodeId: string, relativePath: string, caseInsensitive?: boolean, assertHeld?: () => void): Promise<boolean> {
  try {
    // Loaded on demand: only this path needs the SFTP, WebDAV and file Agent clients recycled-backing brings in.
    const { releaseStaleTombstonesOnNode } = await import("./recycled-backing");
    return (await releaseStaleTombstonesOnNode(storageNodeId, relativePath, caseInsensitive, assertHeld)) > 0;
  } catch {
    assertHeld?.();
    return false;
  }
}

/**
 * Move a recycled object out of the way of a new one at exactly `relativePath`. Never throws for the object: when
 * it cannot step aside, it keeps the path and the caller refuses the write as before. Lock loss still throws.
 */
async function stepAsideForCreate(storageNodeId: string, relativePath: string, caseInsensitive: boolean, assertHeld?: () => void) {
  try {
    // Loaded on demand, like recycled-backing: it brings in the SFTP, WebDAV and file Agent clients.
    const { parkRecycledOccupant } = await import("./recycled-parking");
    return await parkRecycledOccupant(storageNodeId, relativePath, caseInsensitive, assertHeld);
  } catch (error) {
    assertHeld?.();
    createLogger("storage:recycle").warn("A recycled object could not step aside for a new one", { storageNodeId, relativePath, error });
    return false;
  }
}

/**
 * A recycled path or folder above it hides a read target and reserves a write destination.
 *
 * `create`: the caller holds the path lock of a write that puts a new object at exactly `relativePath` (an
 * upload, a new file or folder, the target of a rename, move, copy, extraction or download). A recycled object at
 * exactly that path then steps aside to a hidden name beside it and stays in the bin (`recycled-parking.ts`).
 * A recycled folder above the path still refuses: its subtree lock is held shared by this write and by others
 * in it, so it cannot be taken exclusively here. `write` (an existing object changes) never moves anything.
 */
export async function assertNotRecycled(
  storageNodeId: string, relativePath: string, operation: "read" | "write" | "create" = "read", driver?: string,
  windowsOpenSsh?: boolean, assertHeld?: () => void,
): Promise<void> {
  const caseInsensitive = await resolveCaseInsensitiveRecycle(storageNodeId, driver, windowsOpenSsh);
  const normalized = normalizeIndexedPath(relativePath);
  const key = (value: string) => caseInsensitive ? value.toLowerCase() : value;
  if (isStorageStagingPath(key(normalized))) {
    throw new NotFoundError(apiCopy("apiCopy.files.op.missing"));
  }
  const where = {
    storageNodeId, isDeleted: true,
    relativePath: {
      in: indexedAncestors(normalized),
      ...(caseInsensitive ? { mode: "insensitive" as const } : {}),
    },
  };
  const findHeld = () => prisma.fileEntry.findFirst({ where, select: { id: true } });
  let held = await findHeld();
  if (!held) return;
  if (operation === "read") throw new NotFoundError(apiCopy("apiCopy.files.op.missing"));
  // A write is only refused by a row that still holds something: a stale one left by an old directory sync
  // for a file that was already gone is released here, for every upload, create, move and copy alike.
  if (await releaseStaleRecycleHold(storageNodeId, normalized, caseInsensitive, assertHeld) && !(held = await findHeld())) return;
  if (operation === "create") {
    // The rows found are the path and folders above it, so the first in path order is the outermost: the one
    // the recycle bin lists, where the upload panel opens it. Only an object at exactly the path steps aside.
    const outermost = () => prisma.fileEntry.findFirst({ where, select: { id: true, relativePath: true }, orderBy: { relativePath: "asc" } });
    let outer = await outermost();
    if (outer && key(outer.relativePath) === key(normalized) &&
        await stepAsideForCreate(storageNodeId, normalized, caseInsensitive, assertHeld)) outer = await outermost();
    if (!outer) return;
    held = outer;
  }
  throw new ConflictError(t("backend.webdav.destinationHeldByRecycleBin", { path: `/${relativePath}` }), { recycleBinEntryId: held.id });
}

/**
 * Open a folder archive without the recycle bin's contents. Both public shares
 * and authenticated downloads must use this gate. Exclusions are literal
 * archive member paths; a deleted directory excludes its subtree.
 *
 * The deletion list is one consistent read taken before tar starts. The node's
 * file-operation lock is not held while the archive streams: it was, which
 * made every delete, move, restore and other folder download on the node fail
 * as busy for as long as one download ran, and pinned one of the few
 * advisory-lock connections per download. A tree changed under a running tar
 * makes tar exit non-zero, which fails the download (archive-stream) rather
 * than handing over a wrong archive; a file deleted after the list was read
 * may still be in it, as it would be in a download started a moment earlier.
 */
export async function openManagedArchive(input: {
  storageNodeId: string;
  relativePath: string;
  caseInsensitive?: boolean;
  signal: AbortSignal;
  open: (
    excluded: string[],
  ) => NodeJS.ReadableStream | Promise<NodeJS.ReadableStream>;
}): Promise<NodeJS.ReadableStream> {
  input.signal.throwIfAborted();
  const relativePath = normalizeIndexedPath(input.relativePath);
  const pathKey = (value: string) => input.caseInsensitive ? value.toLowerCase() : value;
  if (isStorageStagingPath(pathKey(relativePath))) throw new NotFoundError(apiCopy("apiCopy.files.op.missing"));
  const parts = relativePath.split("/");
  const ancestors = indexedAncestors(relativePath);
  const mode = input.caseInsensitive ? { mode: "insensitive" as const } : {};
  const deleted = await prisma.fileEntry.findMany({
    where: {
      storageNodeId: input.storageNodeId,
      isDeleted: true,
      OR: [
        { relativePath: { in: ancestors, ...mode } },
        { relativePath: { startsWith: escapeLikeLiteral(`${relativePath}/`), ...mode } },
      ],
    },
    select: { relativePath: true },
    take: 10001,
  });
  if (deleted.length > 10000)
    throw new ValidationError(apiCopy("apiCopy.files.op.entries"));
  const ancestorKeys = new Set(ancestors.map(pathKey));
  if (deleted.some((entry) => ancestorKeys.has(pathKey(entry.relativePath))))
    throw new NotFoundError(apiCopy("apiCopy.files.op.missing"));
  const name = path.posix.basename(relativePath);
  const excluded = deleted.map((entry) => {
    const child = entry.relativePath.split("/");
    if (child.length <= parts.length || pathKey(child.slice(0, parts.length).join("/")) !== pathKey(relativePath))
      throw new ValidationError(apiCopy("apiCopy.files.op.invalid"));
    return [name, ...child.slice(parts.length)].join("/");
  });
  input.signal.throwIfAborted();
  const stream = (await input.open(excluded)) as Readable;
  const abort = () => {
    stream.destroy();
  };
  const finish = () => input.signal.removeEventListener("abort", abort);
  stream.once("end", finish);
  stream.once("error", finish);
  stream.once("close", finish);
  input.signal.addEventListener("abort", abort, { once: true });
  if (input.signal.aborted) abort();
  return stream;
}
