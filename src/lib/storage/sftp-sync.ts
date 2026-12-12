import { isCaseInsensitiveStorageNode, MAX_STORAGE_PATH_BYTES } from "@/lib/storage/path-utils";
import { storageDirectoryListing } from "./drivers/capabilities";
import { assertNotRecycled } from "./archive-access";
import { keptIndexOfEmptyRoot, REVIVED_TOMBSTONE_DATA, removeMissingIndexRows, reviveTombstoneWhere, shouldReviveTombstone, type ReconcileRow } from "./sync-reconcile";
import { isStorageStagingPath } from "./staging-paths";
import { lockStorageFileOverwrite } from "./file-overwrite-lock";
import { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { liveCustomerRowsWhere, teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { guessMimeType } from "@/lib/storage/mime-inference";
import { listRemoteDirectory, type SftpListEntry } from "@/lib/ssh/client";
import { normalizeRemotePath } from "@/lib/storage/remote-path";
import { assertRemotePathContained } from "@/lib/storage/remote-containment";
import { readDirectoryIndex } from "@/lib/storage/directory-index";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";
import { comparableLinkedSftpVersion, isSftpChildName, legacyLinkedSftpVersion, probeLinkedSftpVersions } from "./linked-sftp-version";
import { getSftpSyncDirectoryTimeoutMs } from "@/lib/settings/runtime";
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
  partial?: boolean;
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
type DirectoryRead = <T>(operation: Promise<T>) => Promise<T>;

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
async function syncRemoteEntries(nodeId: string, allPayloads: RemoteEntryPayload[], listingStartedAt: Date, caseInsensitive: boolean,
  probe: (names: string[], legacy: boolean) => ReturnType<typeof probeLinkedSftpVersions>, checkDeadline: () => void, read: DirectoryRead, counts: SftpSyncResult) {
  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);

  type Indexed = Awaited<ReturnType<typeof loadIndexedEntries>>;
  type Versions = Awaited<ReturnType<typeof probe>>;
  const linked = (existing: IndexedContent & { entryType: string }, payload: RemoteEntryPayload) =>
    !!existing.storageVersion?.startsWith("linked-sftp:") && !!existing.checksumSha256 &&
    existing.entryType === "FILE" && payload.entryType === "FILE" && existing.size === payload.size;
  async function probePage(index: Indexed, page: RemoteEntryPayload[]) {
    const names: string[] = [];
    let legacy = false;
    for (const payload of page) {
      const row = index.get(keyOf(payload.relativePath));
      if (row && !row.isDeleted && linked(row, payload)) {
        names.push(payload.name);
        legacy ||= legacyLinkedSftpVersion(row.storageVersion!);
      }
    }
    checkDeadline();
    const versions: Versions = names.length ? await read(probe(names, legacy)) : new Map();
    checkDeadline();
    return versions;
  }

  async function reconcile(existing: IndexedContent & { id: string; updatedAt: Date; name: string; entryType: string; mimeType: string | null }, payload: RemoteEntryPayload, versions: Versions) {
    checkDeadline();
    if (linked(existing, payload)) {
      const proof = versions.get(payload.name);
      const version = comparableLinkedSftpVersion(proof, existing.storageVersion);
      if (!version || (version !== existing.storageVersion && (legacyLinkedSftpVersion(existing.storageVersion!) || !proof?.birthKnown))) {
        // A reboot invalidates v1; a mount can also stop reporting birth times. Neither
        // proves that a different file took this name: leave the logical metadata intact.
        throw new Error(t("backend.sftp.operationFailed"));
      }
      if (version === existing.storageVersion) {
        // A positively verified v1 row can survive its next reboot. Keep the timestamp
        // binding the row to the original upload, along with its logical name and MIME.
        if (proof?.current && version !== proof.current) await prisma.fileEntry.updateMany({
          where: { id: existing.id, isDeleted: false, updatedAt: { equals: existing.updatedAt, lt: listingStartedAt }, storageVersion: version },
          data: { storageVersion: proof.current, updatedAt: existing.updatedAt },
        });
        return;
      }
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
    counts.errors.push(`${allPayloads.length - payloads.length} entries were not indexed: their path is longer than ${MAX_STORAGE_PATH_BYTES} bytes`);
  }

  for (let offset = 0; offset < payloads.length; offset += SFTP_SYNC_BATCH_SIZE) {
    checkDeadline();
    const batch = payloads.slice(offset, offset + SFTP_SYNC_BATCH_SIZE);
    const paths = batch.map((payload) => payload.relativePath);

    let indexed: Awaited<ReturnType<typeof loadIndexedEntries>>;
    try {
      indexed = await read(loadIndexedEntries(nodeId, paths, caseInsensitive));
    } catch (error) {
      counts.errors.push(`Indexing ${paths.length} remote entries failed: ${describeError(error)}`);
      continue;
    }

    const versions = await probePage(indexed, batch);
    const missing: RemoteEntryPayload[] = [];
    for (const payload of batch) {
      checkDeadline();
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
        // row holds. A recycled file sits untouched, so it is always older than its row.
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
        continue;
      }
      try {
        await reconcile(existing, payload, versions);
      } catch (error) {
        counts.errors.push(`Saving ${payload.relativePath} failed: ${describeError(error)}`);
      }
    }

    checkDeadline();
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
      const raced = await read(loadIndexedEntries(nodeId, missing.map((payload) => payload.relativePath), caseInsensitive));
      const racedVersions = await probePage(raced, missing);
      for (const payload of missing) {
        const existing = raced.get(keyOf(payload.relativePath));
        if (existing && !existing.isDeleted) await reconcile(existing, payload, racedVersions);
      }
    } catch (error) {
      counts.errors.push(`Indexing ${missing.length} new entries failed: ${describeError(error)}`);
    }
  }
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
 * (same as the WebDAV sync). Only rows last written before the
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
 * (see keptIndexOfEmptyRoot).
 */
async function pruneStaleEntries(
  node: Pick<SftpSyncNode, "id" | "driver">,
  basePath: string,
  dirPath: string,
  remoteRelativePaths: Set<string>,
  listingStartedAt: Date,
  caseInsensitive = false,
  checkDeadline: () => void,
  read: DirectoryRead,
): Promise<{ deleted: number; kept: string | null }> {
  const relativeDir = computeDirectoryRelativePath(basePath, dirPath);
  if (relativeDir === null) return { deleted: 0, kept: null };

  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const normalizedRemote = caseInsensitive ? new Set([...remoteRelativePaths].map(keyOf)) : remoteRelativePaths;
  const prefix = relativeDir ? `${relativeDir}/` : "";
  const normalizedPrefix = keyOf(prefix);
  const stale: ReconcileRow[] = [];
  const pages = readDirectoryIndex(node.id, relativeDir, prisma, caseInsensitive);
  for (;;) {
    checkDeadline();
    const { value: page, done } = await read(pages.next());
    if (done) break;
    checkDeadline();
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
  const kept = keptIndexOfEmptyRoot({ storageNodeId: node.id, driver: node.driver, directory: relativeDir, listed: normalizedRemote.size, liveIndexed: stale.length });
  if (kept) return { deleted: 0, kept };

  checkDeadline();
  const { deleted } = await removeMissingIndexRows({ storageNodeId: node.id, stale, listedAt: listingStartedAt, caseInsensitive, checkDeadline });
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
  if (storageDirectoryListing(node.driver) !== "sftp") throw new Error(t("backend.storage.notSftpNode"));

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
    const end = Date.now() + directoryTimeoutMs;
    const controller = new AbortController();
    const expired = new Error(`Scanning ${dirPath} exceeded ${Math.ceil(directoryTimeoutMs / 1000)} seconds; stopped syncing this directory`);
    const checkDeadline = () => { if (Date.now() >= end) controller.abort(expired); controller.signal.throwIfAborted(); };
    const timer = setTimeout(() => controller.abort(expired), directoryTimeoutMs);
    // Only race read-only I/O. Never release the overwrite lock with a detached DB writer.
    const read = <T>(operation: Promise<T>) => withDirectoryTimeout(operation, dirPath, Math.max(1, end - Date.now()), { stoppedVerb: "syncing" });
    try {
      let entries: SftpListEntry[];
      let physicalDir: string;
      const listingStartedAt = new Date();
      try {
        if (directory) await read(assertNotRecycled(node.id, directory, "read", node.driver, credentials.windowsOpenSsh));
        physicalDir = await read(assertRemotePathContained({ ...credentials, signal: controller.signal }, node.basePath, dirPath));
        checkDeadline();
        entries = await read(
          listRemoteDirectory({
            ...credentials, signal: controller.signal,
            remotePath: physicalDir,
            // What is missing from this list loses its index row, so an Agent listing cut at 10,000 must fail.
            requireComplete: true,
          }),
        );
      } catch (error) {
        result.partial = true;
        const msg = error instanceof Error ? error.message : "Unknown error";
        result.errors.push(`Scanning ${dirPath} failed: ${msg}`);
        return;
      }

      const remoteRelativePaths = new Set<string>();
      const payloads: RemoteEntryPayload[] = [];

      for (const entry of entries) {
        checkDeadline();
        if (!isSftpChildName(entry.name)) throw new Error(t("backend.storagePath.illegalChars"));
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
      const before = result.errors.length;
      await syncRemoteEntries(node.id, payloads, listingStartedAt, caseInsensitive,
        (names, legacy) => probeLinkedSftpVersions(credentials, physicalDir, names, legacy, controller.signal), checkDeadline, read, result);
      if (result.errors.length > before) result.partial = true;
      checkDeadline();

      const pruned = await pruneStaleEntries(
        node,
        basePath,
        dirPath,
        remoteRelativePaths,
        listingStartedAt,
        caseInsensitive,
        checkDeadline,
        read,
      );
      result.deleted += pruned.deleted;
      checkDeadline();
      if (pruned.kept) result.errors.push(pruned.kept);

    } catch (error) {
      result.partial = true;
      result.errors.push(`Indexing ${dirPath} failed: ${describeError(error)}`);
      return;
    } finally { clearTimeout(timer); controller.abort(); await release(); }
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
