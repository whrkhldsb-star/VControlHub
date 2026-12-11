import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { assertNotRecycled } from "./archive-access";
import { keptIndexOfEmptyRoot, REVIVED_TOMBSTONE_DATA, removeMissingIndexRows, reviveTombstoneWhere, shouldReviveTombstone, type ReconcileRow } from "./sync-reconcile";
import { isStorageStagingPath } from "./staging-paths";
import { lockStorageFileOverwrite } from "./file-overwrite-lock";
import { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { liveCustomerRowsWhere, teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { guessMimeType } from "@/lib/image-bed/constants";
import { listRemoteDirectory, type SftpListEntry } from "@/lib/ssh/client";
import { normalizeRemotePath } from "@/lib/storage/remote-path";
import { assertRemotePathContained } from "@/lib/storage/remote-containment";
import { MAX_STORAGE_PATH_BYTES } from "@/lib/storage/path-utils";
import { readDirectoryIndex } from "@/lib/storage/directory-index";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";
import { linkedSftpVersion } from "./linked-sftp-version";
import { getSftpSyncDirectoryTimeoutMs } from "@/lib/runtime-settings/service";
import { t } from "@/lib/i18n/service-translations";
import {
  computeDirectoryRelativePath,
  computeRelativePath,
  withDirectoryTimeout,
} from "@/lib/storage/sftp-walk-utils";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";

type SftpSyncNode = Prisma.StorageNodeGetPayload<{
  select: {
    id: true;
    name: true;
    driver: true;
    basePath: true;
    host: true;
    port: true;
    username: true;
    teamId: true;
    hostKeySha256: true;
    server: {
      select: {
        id: true;
        teamId: true;
        origin: true;
        agentTokenHash: true;
        host: true;
        port: true;
        username: true;
        connectionType: true;
        managementMode: true;
        operatingSystem: true;
        password: true;
        hostKeySha256: true;
        sshKey: { select: typeof SSH_KEY_CREDENTIAL_SELECT };
      };
    };
  };
}>;

export interface SftpSyncResult {
  synced: number;
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
}

type RemoteEntryPayload = {
  /** The remote entry's modification time (ms), when the listing gave one. */
  modifiedAtMs: number | null;
  storageVersion: string | null;
  relativePath: string;
  name: string;
  entryType: "DIRECTORY" | "FILE";
  mimeType: string | null;
  size: bigint | null;
};

/** Rows per index lookup / insert batch. Bounds both the IN list and the write. */
const SFTP_SYNC_BATCH_SIZE = 500;

function payloadData(payload: RemoteEntryPayload) {
  return {
    name: payload.name,
    entryType: payload.entryType,
    mimeType: payload.mimeType,
    size: payload.size,
    isDeleted: false as const,
  };
}

/** The update for a row whose listing changed. Another size is other content: the recorded checksum goes with it. */
type IndexedContent = { size: bigint | null; checksumSha256: string | null; storageVersion: string | null };
function contentChanged(existing: IndexedContent, payload: RemoteEntryPayload) {
  return existing.size !== payload.size || Boolean(existing.checksumSha256 && (!payload.storageVersion || existing.storageVersion !== payload.storageVersion));
}

function changedPayloadData(existing: IndexedContent, payload: RemoteEntryPayload) {
  return contentChanged(existing, payload) ? { ...payloadData(payload), checksumSha256: null, storageVersion: null } : payloadData(payload);
}

function isPayloadUnchanged(
  existing: IndexedContent & {
    name: string;
    entryType: string;
    mimeType: string | null;
    size: bigint | null;
  },
  payload: RemoteEntryPayload,
) {
  return (
    existing.name === payload.name &&
    existing.entryType === payload.entryType &&
    existing.mimeType === payload.mimeType &&
    !contentChanged(existing, payload)
  );
}

function describeError(error: unknown) {
  return error instanceof Error ? error.message : "Unknown error";
}

/**
 * Write a whole directory listing with a bounded number of queries.
 *
 * The previous per-entry upsert did one `findFirst` + one `update`/`create` per
 * remote entry — a 1 000-file directory cost 2 000+ round-trips, which is why
 * refreshing a large node stalled the request. This mirrors the WebDAV sync:
 * one indexed lookup per batch, `createMany` for new paths, and no write at all
 * for entries that have not changed.
 */
async function syncRemoteEntries(nodeId: string, allPayloads: RemoteEntryPayload[], listingStartedAt: Date, caseInsensitive: boolean, readLinkedVersion: (path: string) => Promise<string | null>) {
  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const counts = { created: 0, updated: 0, skipped: 0, errors: [] as string[] };

  async function reconcile(existing: IndexedContent & { id: string; updatedAt: Date; name: string; entryType: string; mimeType: string | null }, payload: RemoteEntryPayload) {
    if (existing.storageVersion?.startsWith("linked-sftp:") && existing.checksumSha256 &&
        existing.entryType === "FILE" && payload.entryType === "FILE" && existing.size === payload.size) {
      const version = await readLinkedVersion(payload.relativePath);
      if (version === existing.storageVersion) return; // Keep the logical name, MIME and generation timestamp.
      if (!version) throw new Error("Could not verify the linked file generation");
    }
    if (isPayloadUnchanged(existing, payload)) return;
    const updated = await prisma.fileEntry.updateMany({
      where: { id: existing.id, isDeleted: false, updatedAt: { equals: existing.updatedAt, lt: listingStartedAt } },
      data: changedPayloadData(existing, payload),
    });
    counts.updated += updated.count;
  }

  // A path the unique index cannot hold (2704 bytes per entry) failed the whole createMany batch it was in, every
  // run, taking the other new files of that batch with it. It is left out and reported on its own.
  const payloads = allPayloads.filter((payload) => Buffer.byteLength(payload.relativePath) <= MAX_STORAGE_PATH_BYTES);
  if (payloads.length < allPayloads.length) {
    counts.skipped += allPayloads.length - payloads.length;
    counts.errors.push(`${allPayloads.length - payloads.length} entries were not indexed: their path is longer than ${MAX_STORAGE_PATH_BYTES} bytes`);
  }

  for (let offset = 0; offset < payloads.length; offset += SFTP_SYNC_BATCH_SIZE) {
    const batch = payloads.slice(offset, offset + SFTP_SYNC_BATCH_SIZE);
    const paths = batch.map((payload) => payload.relativePath);

    let indexed: Awaited<ReturnType<typeof loadIndexedEntries>>;
    try {
      indexed = await loadIndexedEntries(nodeId, paths, caseInsensitive);
    } catch (error) {
      counts.errors.push(`Indexing ${paths.length} remote entries failed: ${describeError(error)}`);
      continue;
    }

    const missing: RemoteEntryPayload[] = [];
    for (const payload of batch) {
      const existing = indexed.get(keyOf(payload.relativePath));
      if (!existing) {
        missing.push(payload);
        continue;
      }
      // A deleted row is a user-visible recycle-bin tombstone. Inventory
      // refreshes must not silently restore it just because the backing object
      // still exists.
      if (existing.isDeleted) {
        // The exception: a row no delete bound to a root, for a remote object written after the row was. The
        // old sync left such rows for files removed outside the hub; the file that came back is not what the
        // row holds (S3-P1-2). A recycled file sits untouched, so it is always older than its row.
        if (shouldReviveTombstone(existing, payload.modifiedAtMs)) {
          try {
            const revived = await prisma.fileEntry.updateMany({
              where: reviveTombstoneWhere(existing),
              data: { ...payloadData(payload), ...REVIVED_TOMBSTONE_DATA },
            });
            counts.updated += revived.count;
            if (revived.count) continue;
          } catch (error) {
            counts.errors.push(`Saving ${payload.relativePath} failed: ${describeError(error)}`);
            continue;
          }
        }
        counts.skipped += 1;
        continue;
      }
      try {
        await reconcile(existing, payload);
      } catch (error) {
        counts.errors.push(`Saving ${payload.relativePath} failed: ${describeError(error)}`);
      }
    }

    if (missing.length === 0) continue;
    try {
      // skipDuplicates so a concurrent first-time insert on
      // @@unique([storageNodeId, relativePath]) cannot fail the batch.
      const created = await prisma.fileEntry.createMany({
        data: missing.map((payload) => ({
          storageNodeId: nodeId,
          relativePath: payload.relativePath,
          ...payloadData(payload),
        })),
        skipDuplicates: true,
      });
      counts.created += created.count;
      if (created.count === missing.length) continue;
      // Re-read conflicting inserts. Only a row older than this inventory can be reconciled.
      const raced = await loadIndexedEntries(nodeId, missing.map((payload) => payload.relativePath), caseInsensitive);
      for (const payload of missing) {
        const existing = raced.get(keyOf(payload.relativePath));
        if (existing && !existing.isDeleted) await reconcile(existing, payload);
      }
    } catch (error) {
      counts.errors.push(`Indexing ${missing.length} new entries failed: ${describeError(error)}`);
    }
  }

  return counts;
}

/** One query for the current index state of `paths` (tombstones included). */
async function loadIndexedEntries(nodeId: string, paths: string[], caseInsensitive = false) {
  const rows = await prisma.fileEntry.findMany({
    where: { storageNodeId: nodeId, relativePath: { in: paths, ...(caseInsensitive ? { mode: "insensitive" as const } : {}) } },
    select: {
      id: true,
      relativePath: true,
      updatedAt: true,
      isDeleted: true,
      name: true,
      entryType: true,
      mimeType: true,
      size: true, storageVersion: true, checksumSha256: true, deletedAgentRoot: true,
    },
    ...(caseInsensitive ? {} : { take: paths.length }),
  });
  const map = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const key = caseInsensitive ? row.relativePath.toLowerCase() : row.relativePath;
    const prev = map.get(key);
    // Preserve recycle-bin tombstones on legacy case-variant collisions so sync never resurrects deleted files.
    if (!prev || (!prev.isDeleted && row.isDeleted)) map.set(key, row);
  }
  return map;
}

/**
 * Forget the indexed direct children of `dirPath` the listing did not return.
 * A file removed on the remote (cron, logrotate, ssh) was never deleted in the
 * hub: its index row is removed, not sent to the recycle bin, where it sat as
 * an entry nothing could restore and kept the name from being used again
 * (S3-P1-2; same as the WebDAV sync). Only rows last written before the
 * listing started: a file uploaded or moved in while the directory (or,
 * recursively, its subtree) was being scanned is missing from the listing but
 * not gone. Same rule as the stale-inventory sweep.
 *
 * Only the directory's own children are read (as the local and WebDAV syncs
 * do): this used to page through every live row below the directory — the
 * whole node for its root — on each folder the file manager opened, to pick
 * the direct children out in memory (measured on a node with 200,000 entries:
 * 101 queries and 200,000 rows for a root with 20 children).
 *
 * `kept` is set, and nothing removed, when the node's root lists as empty while
 * its index has live entries: the remote directory is most likely not mounted
 * (FR2-P2-5, see keptIndexOfEmptyRoot).
 */
async function pruneStaleEntries(
  nodeId: string,
  basePath: string,
  dirPath: string,
  remoteRelativePaths: Set<string>,
  listingStartedAt: Date,
  caseInsensitive = false,
): Promise<{ deleted: number; kept: string | null }> {
  const relativeDir = computeDirectoryRelativePath(basePath, dirPath);
  if (relativeDir === null) return { deleted: 0, kept: null };

  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const normalizedRemote = caseInsensitive ? new Set([...remoteRelativePaths].map(keyOf)) : remoteRelativePaths;
  const prefix = relativeDir ? `${relativeDir}/` : "";
  const normalizedPrefix = keyOf(prefix);
  const stale: ReconcileRow[] = [];
  for await (const page of readDirectoryIndex(nodeId, relativeDir, prisma, caseInsensitive)) {
    for (const entry of page) {
      if (entry.isDeleted || !(entry.updatedAt < listingStartedAt)) continue;
      if (!keyOf(entry.relativePath).startsWith(normalizedPrefix)) continue;
      const remainder = entry.relativePath.slice(prefix.length);
      const isDirectChild = remainder.length > 0 && !remainder.includes("/");
      if (isDirectChild && !normalizedRemote.has(keyOf(entry.relativePath)))
        stale.push(entry);
    }
  }

  // With nothing listed, `stale` is every live entry the root had before the listing started: the rows (and
  // everything indexed below them) this prune would remove. One uploaded meanwhile is not among them.
  const kept = keptIndexOfEmptyRoot({ storageNodeId: nodeId, driver: "SFTP", directory: relativeDir, listed: normalizedRemote.size, liveIndexed: stale.length });
  if (kept) return { deleted: 0, kept };

  const { deleted } = await removeMissingIndexRows({ storageNodeId: nodeId, stale, listedAt: listingStartedAt, caseInsensitive });
  return { deleted, kept: null };
}

export async function syncSftpDirectoryEntries(input: {
  node: SftpSyncNode;
  remotePath?: string;
  recursive?: boolean;
  maxDepth?: number;
  directoryTimeoutMs?: number;
}): Promise<SftpSyncResult> {
  const { node, remotePath, recursive = false, maxDepth = 1 } = input;
  if (node.driver !== "SFTP") {
    throw new Error(t("backend.storage.notSftpNode"));
  }

  let credentials: ReturnType<typeof resolveStorageSshCredentials>;
  try {
    credentials = resolveStorageSshCredentials(node);
  } catch (error) {
    const msg = error instanceof Error ? error.message : t("backend.common.unknownError");
    return {
      synced: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [t("backend.storage.connectionCredentialsUnavailable", { error: msg })],
    };
  }

  const basePath = normalizeRemotePath(node.basePath);
  const normalizedStartPath = normalizeRemotePath(node.basePath, remotePath);
  try {
    // Listing below the start never follows links (they list as "other"), but
    // the start itself must not be reached through one.
    await assertRemotePathContained(credentials, node.basePath, normalizedStartPath);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    return { synced: 0, created: 0, updated: 0, deleted: 0, errors: [msg] };
  }
  const result: SftpSyncResult = {
    synced: 0,
    created: 0,
    updated: 0,
    deleted: 0,
    errors: [],
  };
  const directoryTimeoutMs =
    input.directoryTimeoutMs !== undefined
      ? Math.max(1, input.directoryTimeoutMs)
      : await getSftpSyncDirectoryTimeoutMs();

  async function syncDirectory(
    dirPath: string,
    currentDepth: number,
  ): Promise<void> {
    const directory = computeDirectoryRelativePath(basePath, dirPath);
    if (directory === null) return;
    const childDirectories: Array<{ path: string; depth: number }> = [];
    const release = await lockStorageFileOverwrite(node.id, directory);
    try {
      let entries: SftpListEntry[];
      const listingStartedAt = new Date();
      try {
        if (directory) await assertNotRecycled(node.id, directory, "read", node.driver, credentials.windowsOpenSsh);
        entries = await withDirectoryTimeout(
          listRemoteDirectory({
            ...credentials,
            remotePath: dirPath,
            // What is missing from this list loses its index row, so an Agent listing cut at 10,000 must fail.
            requireComplete: true,
          }),
          dirPath,
          directoryTimeoutMs,
          { stoppedVerb: "syncing" },
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unknown error";
        result.errors.push(`Scanning ${dirPath} failed: ${msg}`);
        return;
      }

      const remoteRelativePaths = new Set<string>();
      const payloads: RemoteEntryPayload[] = [];

      for (const entry of entries) {
        if (entry.type === "other" || isStorageStagingPath(credentials.windowsOpenSsh ? entry.name.toLowerCase() : entry.name)) continue;
        const relativePath = computeRelativePath(basePath, dirPath, entry.name);
        if (!relativePath) {
          result.errors.push(
            `Skipped entry outside basePath: ${dirPath}/${entry.name}`,
          );
          continue;
        }

        remoteRelativePaths.add(relativePath);
        result.synced += 1;
        payloads.push({
          relativePath,
          name: entry.name,
          entryType: entry.type === "directory" ? "DIRECTORY" : "FILE",
          mimeType:
            entry.type === "directory" ? "inode/directory" : guessMimeType(entry.name),
          size: entry.type === "directory" ? null : BigInt(entry.size),
          storageVersion: entry.type === "file" && entry.modifyTime ? String(entry.modifyTime) : null,
          modifiedAtMs: entry.modifyTime || null,
        });

        if (recursive && entry.type === "directory" && currentDepth < maxDepth) {
          childDirectories.push({
            path: `${dirPath.replace(/\/+$/, "")}/${entry.name}`,
            depth: currentDepth + 1,
          });
        }
      }

      const caseInsensitive = Boolean(credentials.windowsOpenSsh) || isCaseInsensitiveStorageNode(node);
      const synced = await syncRemoteEntries(node.id, payloads, listingStartedAt, caseInsensitive,
        path => linkedSftpVersion(node, path, credentials));
      result.created += synced.created;
      result.updated += synced.updated;
      result.errors.push(...synced.errors);

      const pruned = await pruneStaleEntries(
        node.id,
        basePath,
        dirPath,
        remoteRelativePaths,
        listingStartedAt,
        caseInsensitive,
      );
      result.deleted += pruned.deleted;
      if (pruned.kept) result.errors.push(pruned.kept);

    } catch (error) {
      result.errors.push(`Indexing ${dirPath} failed: ${describeError(error)}`);
      return;
    } finally { await release(); }
    for (const child of childDirectories) {
      await syncDirectory(child.path, child.depth);
    }

  }

  await syncDirectory(normalizedStartPath, 0);
  return result;
}

export async function getSftpSyncNode(
  nodeId: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null,
) {
  return prisma.storageNode.findFirst({
    where: {
      id: nodeId,
      ...(session ? { ...teamWhere(session), ...liveCustomerRowsWhere() } : {}),
    },
    select: {
      id: true,
      name: true,
      driver: true,
      basePath: true,
      host: true,
      port: true,
      username: true,
      hostKeySha256: true,
      teamId: true,
      server: {
        select: {
          id: true,
          teamId: true,
          // resolveStorageSshCredentials pins a customer-origin host and binds an Agent job to this token
          // hash: without them an Agent-only node's sync was refused as an offline Agent.
          origin: true,
          agentTokenHash: true,
          host: true,
          port: true,
          username: true,
          connectionType: true,
          managementMode: true,
          operatingSystem: true,
          password: true,
          hostKeySha256: true,
          sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
        },
      },
    },
  });
}
