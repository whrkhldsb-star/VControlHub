import path from "node:path";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { createAgentFileClient } from "./agent-file-client";
import { getStorageDriver } from "./drivers";
import type { StorageDriver, StorageNodeWithCredentials } from "./drivers/types";
import { indexedAncestors } from "./indexed-path";
import { localPathVersion, localRootIdentity } from "./local-identity";
import { lockStorageMove } from "./mutation-lock";
import { pathEquals, pathStartsWith } from "./path-filter";
import { RECYCLED_PARKING_PREFIX } from "./staging-paths";

/**
 * A recycled object steps aside when somebody needs its place.
 *
 * A delete leaves the bytes where they were, so a recycled path used to refuse every new file or folder of that
 * name until the old one was purged. Now a write that creates exactly that path, holding its path lock, moves the
 * recycled object to a hidden name beside it, `<parent>/.vcontrolhub-recycled-<row id>`, inside the same storage
 * root. Its rows follow by prefix, still in the bin; the root row keeps the name it had in `recycledFromName`.
 * The hidden name is a staging name, so listings, sync, search, WebDAV and archives skip it.
 *
 * Bytes move before rows. The rows are rewritten in a transaction that is still open when the driver renames, so a
 * refused rename leaves both as they were. If the process ends after the rename but before the commit, the row
 * still names the old path while the bytes lie under the hidden name made from that row's id: the next write to
 * the path finds them there and only records the move.
 */

const logger = createLogger("storage:recycled-parking");
const SUBTREE_LIMIT = 10_000;

const parkingNodeSelect = {
  id: true, driver: true, basePath: true, webdavConfigEncrypted: true, teamId: true,
  host: true, port: true, username: true, hostKeySha256: true,
  server: { select: SSH_CONNECTION_SERVER_SELECT },
} as const;
type ParkingNode = StorageNodeWithCredentials & { id: string };

export const recycledRootSelect = {
  id: true, name: true, relativePath: true, entryType: true, deletedAgentRoot: true, storageVersion: true, recycledFromName: true,
} as const;
export type RecycledRoot = Prisma.FileEntryGetPayload<{ select: typeof recycledRootSelect }>;

/** The hidden name beside `relativePath` that the recycled object of row `rowId` steps aside to. */
export function parkedPathOf(relativePath: string, rowId: string) {
  return relativePath.slice(0, relativePath.lastIndexOf("/") + 1) + RECYCLED_PARKING_PREFIX + rowId;
}

function parkedRowId(segment: string) {
  return segment.startsWith(RECYCLED_PARKING_PREFIX) ? segment.slice(RECYCLED_PARKING_PREFIX.length) : null;
}

/**
 * Where the person last saw each recycled path: every hidden segment is shown under the name the object had
 * before it stepped aside. Other paths come back as they are.
 */
export async function recycledDisplayPaths(rows: ReadonlyArray<{ storageNodeId: string; relativePath: string }>) {
  const ids = new Set(rows.flatMap(row => row.relativePath.split("/").map(parkedRowId).filter((id): id is string => id !== null)));
  const named = ids.size ? await prisma.fileEntry.findMany({
    where: { id: { in: [...ids] }, recycledFromName: { not: null } },
    select: { id: true, storageNodeId: true, recycledFromName: true },
  }) : [];
  const names = new Map(named.map(row => [`${row.storageNodeId}:${row.id}`, row.recycledFromName!]));
  return rows.map(row => row.relativePath.split("/").map(segment => {
    const id = parkedRowId(segment);
    return (id && names.get(`${row.storageNodeId}:${id}`)) ?? segment;
  }).join("/"));
}

const changed = () => new ConflictError(t("backend.storage.recycleBatchChanged"));

async function loadParkingNode(storageNodeId: string): Promise<ParkingNode | null> {
  return prisma.storageNode.findUnique({ where: { id: storageNodeId }, select: parkingNodeSelect });
}

const agentClient = (node: ParkingNode, root: RecycledRoot) => createAgentFileClient(node.id, undefined, root.deletedAgentRoot ?? undefined);

/**
 * Proves that the object at `at` is the one the row was recycled with, as far as the driver can tell: the LOCAL
 * version survives a rename; the Agent version is checked where the delete saw it (`withVersion`); SFTP and
 * WebDAV only know the kind of object, which is all their purge checks too.
 */
async function checkRecycledObject(node: ParkingNode, driver: StorageDriver, root: RecycledRoot, at: string, withVersion: boolean) {
  const { rootIdentity } = driver.capabilities;
  if (rootIdentity === "device-inode") {
    if (!root.storageVersion || root.deletedAgentRoot !== await localRootIdentity(node.basePath)) throw changed();
    if (await localPathVersion(node.basePath, at) !== root.storageVersion) throw changed();
    return;
  }
  if (rootIdentity === "paired-root") {
    const entry = await agentClient(node, root).stat(at);
    if (!entry || entry.isDirectory !== (root.entryType === "DIRECTORY") || (withVersion && (!root.storageVersion || entry.etag !== root.storageVersion))) {
      throw new ConflictError(t("backend.storage.recycledAgentChanged"));
    }
    return;
  }
  const physical = await driver.stat(at);
  if (!physical || physical.isDirectory !== (root.entryType === "DIRECTORY")) throw changed();
}

/** The Agent's version names the inode change time, which a rename sets: read it again where the object now lies. */
async function agentVersionAfterMove(node: ParkingNode, driver: StorageDriver, root: RecycledRoot, to: string) {
  if (driver.capabilities.rootIdentity !== "paired-root") return null;
  const entry = await agentClient(node, root).stat(to);
  if (!entry?.etag || entry.isDirectory !== (root.entryType === "DIRECTORY")) throw changed();
  return entry.etag;
}

type Relocation = {
  node: ParkingNode;
  root: RecycledRoot;
  to: string;
  caseInsensitive: boolean;
  /** `move`: the bytes are at the row's path; `recorded`: an earlier attempt already moved them; `absent`: gone. */
  bytes: "move" | "recorded" | "absent";
  /** The root row afterwards: its name, and the name it had before it stepped aside (null once it is back). */
  name: string;
  recycledFromName: string | null;
  assertHeld?: () => void;
};

/** Move a recycled object and every row below it from the row's path to `to`; the rows stay in the bin. */
async function relocateRecycledTree(input: Relocation) {
  const { node, root, to, assertHeld } = input;
  const from = root.relativePath;
  const below = root.entryType === "DIRECTORY" ? await prisma.fileEntry.findMany({
    where: { storageNodeId: node.id, relativePath: pathStartsWith(`${from}/`, input.caseInsensitive) },
    select: { id: true, isDeleted: true },
    take: SUBTREE_LIMIT + 1,
  }) : [];
  // A row still in use cannot be carried into a hidden folder, nor can a tree too large for one transaction.
  if (below.length > SUBTREE_LIMIT || below.some(row => !row.isDeleted)) throw changed();
  const driver = getStorageDriver({ ...node, expectedRoot: root.deletedAgentRoot ?? undefined });
  if (input.bytes === "move") {
    await checkRecycledObject(node, driver, root, from, true);
    if (await driver.stat(to)) throw changed();
  } else if (input.bytes === "recorded") {
    // The rename already set a new Agent version; only its own hidden name says it is this row's object.
    await checkRecycledObject(node, driver, root, to, false);
  } else if (driver.capabilities.rootIdentity === "device-inode" && root.deletedAgentRoot && root.deletedAgentRoot !== await localRootIdentity(node.basePath)) {
    // Found at neither name, but under another root (a disk that is not mounted): that says nothing about the object.
    throw changed();
  }
  const ids = [root.id, ...below.map(row => row.id)];
  let moved = false;
  let recorded = false;
  try {
    await prisma.$transaction(async tx => {
      assertHeld?.();
      // Counted by PostgreSQL in code points, as the WebDAV move does: an emoji is two UTF-16 units in JavaScript.
      // updatedAt stays: the bin shows it as the time of the delete, and restore and purge compare it. A row that
      // another writer moved meanwhile no longer starts with `from` and fails the count.
      const current = input.caseInsensitive
        ? Prisma.sql`(lower("relativePath") = lower(${from}) OR starts_with(lower("relativePath"), lower(${from}) || '/'))`
        : Prisma.sql`("relativePath" = ${from} OR starts_with("relativePath", ${from} || '/'))`;
      const count = await tx.$executeRaw`
        UPDATE file_entries SET "relativePath" = ${to} || substring("relativePath" from length(${from}::text) + 1)
        WHERE "storageNodeId" = ${node.id} AND "isDeleted" AND id IN (${Prisma.join(ids)}) AND ${current}`;
      if (count !== ids.length) throw changed();
      await tx.$executeRaw`
        UPDATE file_entries SET "name" = ${input.name}, "recycledFromName" = ${input.recycledFromName}
        WHERE id = ${root.id} AND "isDeleted"`;
      if (input.bytes === "move") {
        assertHeld?.();
        await driver.move(from, to);
        moved = true;
      }
      if (input.bytes !== "absent") {
        const version = await agentVersionAfterMove(node, driver, root, to);
        if (version) await tx.$executeRaw`UPDATE file_entries SET "storageVersion" = ${version} WHERE id = ${root.id}`;
        else await checkRecycledObject(node, driver, root, to, false);
      }
      assertHeld?.();
      recorded = true;
    }, { timeout: 60_000 });
  } catch (error) {
    // Only a failure before the commit is known to have kept the rows where they were: then the bytes go back too.
    // A failed commit may have stored the move after all, and the hidden name lets the next attempt finish it.
    if (moved && !recorded) {
      await driver.move(to, from).catch(rollbackError =>
        logger.error("Could not put a recycled object back after its rows stayed", { nodeId: node.id, from, to, error, rollbackError }));
    }
    throw error;
  }
}

/**
 * Make room for a new object at `relativePath` when a recycled one holds exactly that path. Call it only while
 * holding the path lock of a write that creates `relativePath`, after checking that no folder above it is in the
 * bin. True when something stepped aside.
 */
export async function parkRecycledOccupant(
  storageNodeId: string, relativePath: string, caseInsensitive: boolean, assertHeld?: () => void,
): Promise<boolean> {
  const occupants = await prisma.fileEntry.findMany({
    where: { storageNodeId, isDeleted: true, relativePath: pathEquals(relativePath, caseInsensitive) },
    select: recycledRootSelect,
    take: 2,
  });
  // Two spellings of one name on a case-insensitive node: nothing tells whose bytes are on the disk.
  if (occupants.length !== 1) return false;
  const root = occupants[0]!;
  const node = await loadParkingNode(storageNodeId);
  if (!node) return false;
  const driver = getStorageDriver({ ...node, expectedRoot: root.deletedAgentRoot ?? undefined });
  const to = parkedPathOf(root.relativePath, root.id);
  const [here, there] = [await driver.stat(root.relativePath), await driver.stat(to)];
  // Something is at both names: that needs a person, not a guess.
  if (here && there) return false;
  assertHeld?.();
  await relocateRecycledTree({
    node, root, to, caseInsensitive, assertHeld,
    bytes: here ? "move" : there ? "recorded" : "absent",
    name: root.name, recycledFromName: path.posix.basename(root.relativePath),
  });
  return true;
}

/** The candidate names beside a taken one: "report (2).txt", "report (3).txt", …; a folder keeps no extension. */
export function recycledCandidateName(name: string, attempt: number, directory: boolean) {
  if (attempt <= 1) return name;
  const ext = directory ? "" : path.posix.extname(name);
  return `${ext ? name.slice(0, -ext.length) : name} (${attempt})${ext}`;
}

export type ParkedReturn = { relativePath: string; name: string; renamed: boolean };

/** Whether a recycled object may come back at `target`: nothing indexed or on the storage there, and its folder live. */
async function placeFor(node: ParkingNode, driver: StorageDriver, target: string, caseInsensitive: boolean) {
  const mode = caseInsensitive ? { mode: "insensitive" as const } : {};
  const parent = path.posix.dirname(target) === "." ? "" : path.posix.dirname(target);
  if (parent) {
    const above = indexedAncestors(parent);
    if (await prisma.fileEntry.findFirst({ where: { storageNodeId: node.id, isDeleted: true, relativePath: { in: above, ...mode } }, select: { id: true } })) {
      return "no-parent" as const;
    }
    if (!(await driver.stat(parent))?.isDirectory) return "no-parent" as const;
  }
  if (await prisma.fileEntry.findFirst({ where: { storageNodeId: node.id, relativePath: pathEquals(target, caseInsensitive) }, select: { id: true } })) {
    return "taken" as const;
  }
  return await driver.stat(target) ? "taken" as const : "free" as const;
}

/**
 * Bring a recycled object that stepped aside back to where the person last saw it, or beside it under a free name
 * when that place is taken by now. It comes back as an ordinary recycle-bin entry, which the caller then restores
 * as before. Null when the entry never stepped aside.
 */
export async function returnParkedEntry(input: {
  storageNodeId: string; fileEntryId: string; caseInsensitive: boolean; waitMs?: number;
}): Promise<ParkedReturn | null> {
  const where = { id: input.fileEntryId, storageNodeId: input.storageNodeId, isDeleted: true };
  const first = await prisma.fileEntry.findFirst({ where, select: recycledRootSelect });
  if (!first || !first.relativePath.split("/").some(segment => parkedRowId(segment) !== null)) return null;
  const node = await loadParkingNode(input.storageNodeId);
  if (!node) return null;
  const [display] = await recycledDisplayPaths([{ storageNodeId: input.storageNodeId, relativePath: first.relativePath }]);
  const parent = path.posix.dirname(display!) === "." ? "" : path.posix.dirname(display!);
  const name = path.posix.basename(display!);
  // Below a folder that stepped aside it belongs to that folder, wherever a new folder of the same name stands now.
  if (path.posix.dirname(first.relativePath).split("/").some(segment => parkedRowId(segment) !== null)) {
    throw new ConflictError(t("backend.storage.recycledParentGone", { path: `/${parent}` }));
  }
  for (let attempt = 1; attempt <= 100; attempt++) {
    const candidateName = recycledCandidateName(name, attempt, first.entryType === "DIRECTORY");
    const target = parent ? `${parent}/${candidateName}` : candidateName;
    const lock = await lockStorageMove(input.storageNodeId, first.relativePath, target, {
      withQuota: false, withOperationLock: true, operationWaitMs: input.waitMs,
    });
    try {
      const root = await prisma.fileEntry.findFirst({ where, select: recycledRootSelect });
      // Moved, restored or purged by somebody else while the locks were being taken.
      if (!root || root.relativePath !== first.relativePath) throw changed();
      const driver = getStorageDriver({ ...node, expectedRoot: root.deletedAgentRoot ?? undefined });
      let place = await placeFor(node, driver, target, input.caseInsensitive);
      // Checked first: an object below a recycled folder belongs to that folder's batch and must not be moved out of it.
      if (place === "no-parent") throw new ConflictError(t("backend.storage.recycledParentGone", { path: `/${parent}` }));
      // Another recycled object at that name steps aside for this one, as it would for a new upload.
      if (place === "taken" && await prisma.fileEntry.findFirst({ where: { storageNodeId: node.id, isDeleted: true, relativePath: pathEquals(target, input.caseInsensitive) }, select: { id: true } })) {
        await parkRecycledOccupant(node.id, target, input.caseInsensitive, lock.assertHeld).catch((error: unknown) => {
          lock.assertHeld();
          logger.warn("A recycled object could not step aside for a restore", { nodeId: node.id, target, error });
        });
        place = await placeFor(node, driver, target, input.caseInsensitive);
      }
      if (place === "taken") continue;
      if (!(await driver.stat(root.relativePath))) throw new ConflictError(t("backend.storage.remoteFileMissing"));
      await relocateRecycledTree({
        node, root, to: target, caseInsensitive: input.caseInsensitive, assertHeld: lock.assertHeld,
        bytes: "move", name: candidateName, recycledFromName: null,
      });
      return { relativePath: target, name: candidateName, renamed: attempt > 1 };
    } finally {
      await lock.release();
    }
  }
  throw new ConflictError(t("backend.storage.recycledNoFreeName", { name }));
}
