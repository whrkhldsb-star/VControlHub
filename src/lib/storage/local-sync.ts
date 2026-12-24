import { assertNotRecycled } from "./archive-access";
import { storageDirectoryListing } from "./drivers/capabilities";
import { lockStorageFileOverwrite } from "./file-overwrite-lock";
import { localObjectVersion } from "./local-identity";
import { isStorageStagingPath, isWriteStageName } from "./staging-paths";
import { lstat, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { readDirectoryIndex, type DirectoryIndexEntry } from "./directory-index";
import { keptIndexOfEmptyRoot, REVIVED_TOMBSTONE_DATA, removeEmptyTombstones, removeMissingIndexRows, reviveTombstoneWhere, shouldReviveTombstone } from "./sync-reconcile";
import { guessMimeType } from "@/lib/storage/mime-inference";
import {
  expandStorageBasePath,
  hasCaseInsensitiveLocalPaths,
  joinStoragePath,
  normalizeStorageTargetDirectory,
  resolveStoragePathWithinBase,
} from "@/lib/storage/path-utils";

type LocalSyncNode = Prisma.StorageNodeGetPayload<{
  select: {
    id: true;
    name: true;
    driver: true;
    basePath: true;
  };
}>;

const WRITE_BATCH_SIZE = 500;

export interface LocalSyncResult {
  synced: number;
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
}

async function upsertLocalEntry(input: {
  nodeId: string;
  name: string;
  relativePath: string;
  entryType: "DIRECTORY" | "FILE";
  size: bigint | null;
  storageVersion: string | null;
  /** When the object on disk was last written or put in place (ms); null when it could not be read. */
  writtenAtMs: number | null;
}, existing: DirectoryIndexEntry) {
  const data = {
    name: input.name,
    entryType: input.entryType,
    mimeType:
      input.entryType === "FILE"
        ? guessMimeType(input.name)
        : "inode/directory",
    size: input.size,
  };
  if (existing.isDeleted) {
    // A recycle-bin row stays deleted while the object it holds is still there. The one exception is a row
    // no delete bound to this root, for an object written after the row was: the old sync left such rows
    // behind for files removed outside the hub, and they hid the file when it came back.
    if (!shouldReviveTombstone(existing, input.writtenAtMs)) return 0;
    const revived = await prisma.fileEntry.updateMany({
      where: reviveTombstoneWhere(existing),
      data: { ...data, ...REVIVED_TOMBSTONE_DATA },
    });
    return revived.count;
  }
  // A linked upload's basename is a storage key, not its display name. An unchanged object needs no
  // metadata rewrite: updatedAt and the checksum are also the cleanup association with the image row.
  if (existing.storageVersion?.startsWith("linked-local:") && existing.storageVersion === input.storageVersion &&
      existing.entryType === "FILE" && data.entryType === "FILE" && existing.size === data.size && existing.checksumSha256) return 0;
  const contentChanged = existing.size !== data.size || Boolean(existing.checksumSha256 && (!input.storageVersion || input.storageVersion !== existing.storageVersion));
  if (!contentChanged && existing.name === data.name && existing.entryType === data.entryType &&
      existing.mimeType === data.mimeType && existing.size === data.size) return 0;
  const updated = await prisma.fileEntry.updateMany({
    where: { id: existing.id, isDeleted: false, updatedAt: existing.updatedAt },
    // Another size is other content: a checksum recorded for the old bytes no longer describes the file.
    data: contentChanged ? { ...data, checksumSha256: null, storageVersion: null } : data,
  });
  return updated.count;
}

/** A stage that is still being filled is written to all the time. */
const ABANDONED_STAGE_MS = 24 * 60 * 60_000;

/**
 * Bytes on their way to a name lie beside it under a stage name until they are published. A writer that ended without
 * cleaning up (a restart, a job on its last attempt) leaves them there, where nobody sees them: they only fill the disk.
 * A copy can carry its source's old mtime, so the newest of the file's times says when it was last touched.
 */
async function removeAbandonedStage(file: string) {
  const info = await lstat(file).catch(() => null);
  if (info?.isFile() && Date.now() - Math.max(info.mtimeMs, info.ctimeMs, info.birthtimeMs) > ABANDONED_STAGE_MS) {
    await rm(file, { force: true }).catch(() => undefined);
  }
}

/**
 * Forget the live rows of entries the disk no longer has. A file removed outside the hub was never
 * deleted in it: its row is removed, not sent to the recycle bin.
 */
async function pruneStaleEntries(
  nodeId: string,
  indexedEntries: DirectoryIndexEntry[],
  diskRelativePaths: Set<string>,
  listedAt: Date,
  caseInsensitive = false,
) {
  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const stale = indexedEntries.filter((entry) => !entry.isDeleted && !diskRelativePaths.has(keyOf(entry.relativePath)));
  const { deleted } = await removeMissingIndexRows({ storageNodeId: nodeId, stale, listedAt, caseInsensitive });
  // Recycle-bin rows of this folder whose object is not on disk hold nothing: the leftovers of the old sync.
  // A file deleted in the hub is bound to this root and still on disk, so it is never among them.
  await removeEmptyTombstones({
    storageNodeId: nodeId, caseInsensitive,
    empty: indexedEntries.filter((entry) => entry.isDeleted && !diskRelativePaths.has(keyOf(entry.relativePath))),
  });
  return deleted;
}

export async function syncLocalDirectoryEntries(input: {
  /** The name is not used: callers that only know where the node's files are (a share's folder) pass none. */
  node: Pick<LocalSyncNode, "id" | "driver" | "basePath"> & { name?: string };
  relativePath?: string;
}): Promise<LocalSyncResult> {
  const result: LocalSyncResult = {
    synced: 0,
    created: 0,
    updated: 0,
    deleted: 0,
    errors: [],
  };

  if (storageDirectoryListing(input.node.driver) !== "filesystem") {
    throw new Error("Storage node is not a LOCAL node");
  }

  const normalizedDir = normalizeStorageTargetDirectory(input.relativePath);
  if (!normalizedDir.ok) {
    result.errors.push(normalizedDir.reason);
    return result;
  }

  const release = await lockStorageFileOverwrite(input.node.id, normalizedDir.path);
  try {
    if (normalizedDir.path) await assertNotRecycled(input.node.id, normalizedDir.path, "read", input.node.driver);
    return await inventory(input.node, normalizedDir.path, result);
  } finally { await release(); }
}

async function inventory(node: Pick<LocalSyncNode, "id" | "driver" | "basePath">, directory: string, result: LocalSyncResult) {
  const directoryPath = directory
    ? resolveStoragePathWithinBase(node.basePath, directory)
    : { ok: true as const, path: path.resolve(expandStorageBasePath(node.basePath)) };
  if (!directoryPath.ok) {
    result.errors.push(directoryPath.reason);
    return result;
  }

  // Capture prune candidates before scanning disk: uploads created during the
  // scan must never be deleted by an older directory inventory.
  const caseInsensitive = hasCaseInsensitiveLocalPaths(node.driver);
  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const listedAt = new Date();
  const indexed = new Map<string, DirectoryIndexEntry>();
  const indexedEntries: DirectoryIndexEntry[] = [];
  for await (const page of readDirectoryIndex(node.id, directory, prisma, caseInsensitive)) {
    for (const entry of page) {
      indexedEntries.push(entry);
      const key = keyOf(entry.relativePath);
      const prev = indexed.get(key);
      // compat(remove by 2027-06-30): of case-variant duplicates an index kept before 2026-11-23, keep the tombstone so sync never resurrects a deleted file.
      if (!prev || (!prev.isDeleted && entry.isDeleted)) indexed.set(key, entry);
    }
  }

  let entries;
  try {
    entries = await readdir(directoryPath.path, { withFileTypes: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    result.errors.push(`Scanning ${directoryPath.path} failed: ${message}`);
    return result;
  }

  const diskRelativePaths = new Set<string>();
  const missing: Prisma.FileEntryCreateManyInput[] = [];
  for (const entry of entries) {
    if (entry.isFile() && isWriteStageName(entry.name)) await removeAbandonedStage(path.join(directoryPath.path, entry.name));
    // Symlinks and special files are intentionally not exposed by the file manager.
    if ((!entry.isDirectory() && !entry.isFile()) || isStorageStagingPath(keyOf(`${directory}/${entry.name}`))) continue;
    const relativePath = joinStoragePath(directory, entry.name);
    if (
      !relativePath.ok ||
      path.posix.basename(relativePath.path) !== entry.name
    ) {
      const reason = relativePath.ok
        ? "Name changes during path normalization"
        : relativePath.reason;
      result.errors.push(`Skipped unsupported entry ${entry.name}: ${reason}`);
      continue;
    }

    const absolutePath = resolveStoragePathWithinBase(
      node.basePath,
      relativePath.path,
    );
    if (!absolutePath.ok) {
      result.errors.push(`Skipped unsafe entry ${relativePath.path}`);
      continue;
    }

    let size: bigint | null = null;
    let storageVersion: string | null = null;
    let writtenAtMs: number | null = null;
    const existing = indexed.get(keyOf(relativePath.path));
    if (entry.isFile()) {
      try {
        const fileStat = existing?.storageVersion?.startsWith("linked-local:")
          ? await stat(absolutePath.path, { bigint: true }) : await stat(absolutePath.path);
        if (!fileStat.isFile()) continue;
        size = BigInt(fileStat.size);
        storageVersion = "mtimeNs" in fileStat ? `linked-local:${localObjectVersion(fileStat)}` : String(fileStat.mtimeMs);
        // ctime moves when a file is created, renamed into place or restored, even with an old mtime kept.
        writtenAtMs = Math.max(Number(fileStat.mtimeMs), Number(fileStat.ctimeMs));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        result.errors.push(`Reading ${relativePath.path} failed: ${message}`);
        continue;
      }
    }

    diskRelativePaths.add(keyOf(relativePath.path));
    result.synced += 1;
    try {
      const data = {
        nodeId: node.id,
        name: entry.name,
        relativePath: relativePath.path,
        entryType: entry.isDirectory() ? "DIRECTORY" as const : "FILE" as const,
        size, storageVersion,
      };
      if (existing) {
        // Only a folder held by a recycle-bin row needs its own stat; live folders carry no version.
        if (existing.isDeleted && writtenAtMs === null && entry.isDirectory()) {
          const directoryStat = await stat(absolutePath.path).catch(() => null);
          if (directoryStat?.isDirectory()) writtenAtMs = Math.max(directoryStat.mtimeMs, directoryStat.ctimeMs);
        }
        result.updated += await upsertLocalEntry({ ...data, writtenAtMs }, existing);
      } else {
        missing.push({
          storageNodeId: node.id, relativePath: data.relativePath, name: data.name,
          entryType: data.entryType, size: data.size,
          mimeType: data.entryType === "DIRECTORY" ? "inode/directory" : guessMimeType(data.name),
          isDeleted: false,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      result.errors.push(`Saving ${relativePath.path} failed: ${message}`);
    }
  }

  for (let offset = 0; offset < missing.length; offset += WRITE_BATCH_SIZE) {
    try {
      // Concurrent inserts or tombstones win; a later refresh reconciles live metadata.
      const created = await prisma.fileEntry.createMany({ data: missing.slice(offset, offset + WRITE_BATCH_SIZE), skipDuplicates: true });
      result.created += created.count;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      result.errors.push(`Saving directory entries failed: ${message}`);
    }
  }

  // Only prune from a complete inventory. A permission/stat/name error must not
  // make an existing, still-present entry look deleted.
  if (result.errors.length === 0) {
    // Nor from a root that shows nothing while the index has files in it: that is what a disk that is not
    // mounted looks like, and pruning from it wiped the node's whole index.
    const kept = keptIndexOfEmptyRoot({
      storageNodeId: node.id, driver: node.driver, directory,
      listed: diskRelativePaths.size,
      liveIndexed: indexedEntries.filter((entry) => !entry.isDeleted).length,
    });
    if (kept) {
      result.errors.push(kept);
      return result;
    }
    result.deleted = await pruneStaleEntries(
      node.id,
      indexedEntries,
      diskRelativePaths,
      listedAt,
      caseInsensitive,
    );
  }
  return result;
}

export async function getLocalSyncNode(
  nodeId: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null,
) {
  return prisma.storageNode.findFirst({
    where: { id: nodeId, ...(session ? teamWhere(session) : {}) },
    select: {
      id: true,
      name: true,
      driver: true,
      basePath: true,
    },
  });
}
