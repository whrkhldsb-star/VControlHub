import { localRootIdentity, localPathVersion, removeLocalVersion } from "./local-identity";
import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { deleteRemoteFile, listRemoteDirectory } from "@/lib/ssh/client";
import { createAgentFileClient } from "./agent-file-client";
import { deleteBackingObject, isMissingBackingObjectError, resolveManagedLocalEntryPath, statBackingObject, type StorageNodeWithCredentials } from "./fs-backend";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { indexedAncestors, normalizeIndexedPath } from "./indexed-path";
import { isUnboundTombstone } from "./sync-reconcile";
import { expandStorageBasePath, isCaseInsensitiveStorageNode } from "./path-utils";
import { isWriteStageName } from "./staging-paths";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { resolveStorageRemotePath } from "./remote-containment";
import { createWebDavClient } from "./webdav-client";
import { getStorageDriverCapabilities } from "./drivers";

type RecycledMember = { relativePath: string; entryType: string; deletedAgentRoot: string | null; storageVersion: string | null };

/**
 * Let go of recycle-bin rows that hold nothing, on `relativePath` and the folders above it, so the path
 * can be written again. Returns how many were released.
 *
 * The old directory sync put a row in the recycle bin for every file it found missing. Such a
 * row has no object behind it: nothing can be restored from it, yet it refused an upload or a new folder
 * of that name as "held by the recycle bin". A row is released only when all of this holds:
 *
 *  - no delete bound it to a storage root (every LOCAL and Agent delete made in the hub does);
 *  - the object it names is not there now, checked on the storage itself;
 *  - it has no saved versions.
 *
 * A file really deleted in the hub still has its bytes in place, so its row is never released here and
 * keeps the path reserved, as before. Call it only for a write the caller already holds the path lock for.
 */
export async function releaseStaleTombstones(input: {
  storageNode: StorageNodeWithCredentials & { id: string };
  relativePath: string;
  caseInsensitive?: boolean;
  assertHeld?: () => void;
}): Promise<number> {
  const storageNodeId = input.storageNode.id;
  const mode = input.caseInsensitive ? { mode: "insensitive" as const } : {};
  const held = await prisma.fileEntry.findMany({
    where: {
      storageNodeId, isDeleted: true, deletedAgentRoot: null,
      relativePath: { in: indexedAncestors(normalizeIndexedPath(input.relativePath)), ...mode },
    },
    select: { id: true, relativePath: true, entryType: true, isDeleted: true, deletedAgentRoot: true, updatedAt: true },
  });
  if (held.length === 0) return 0;
  if (getStorageDriverCapabilities(input.storageNode.driver).transport === "filesystem") {
    // A storage root that is not there (a disk not mounted yet) makes every file look gone: release nothing.
    const root = await lstat(path.resolve(expandStorageBasePath(input.storageNode.basePath))).catch(() => null);
    if (!root?.isDirectory()) return 0;
  }
  let released = 0;
  // Outermost first: when a folder is gone, so is everything indexed below it.
  for (const row of held.sort((a, b) => a.relativePath.length - b.relativePath.length)) {
    if (!isUnboundTombstone(row)) continue;
    let backing: Awaited<ReturnType<typeof statBackingObject>>;
    try {
      backing = await statBackingObject({ storageNode: input.storageNode, relativePath: row.relativePath });
    } catch {
      // Unknown is not absent: leave the row where it is.
      continue;
    }
    if (backing !== null) continue;
    input.assertHeld?.();
    const dropped = await prisma.fileEntry.deleteMany({
      where: { id: row.id, storageNodeId, isDeleted: true, deletedAgentRoot: null, updatedAt: row.updatedAt, versions: { none: {} } },
    });
    if (!dropped.count) continue;
    released += dropped.count;
    if (row.entryType === "DIRECTORY") {
      // Live rows left under a folder that no longer exists would reappear in the folder made in its place;
      // the stale recycle-bin rows of what was inside it hold nothing either. Rows a hub delete bound stay.
      input.assertHeld?.();
      await prisma.fileEntry.deleteMany({
        where: {
          storageNodeId, versions: { none: {} },
          OR: [{ isDeleted: false }, { isDeleted: true, deletedAgentRoot: null }],
          relativePath: { startsWith: escapeLikeLiteral(`${row.relativePath}/`), ...mode },
        },
      });
    }
  }
  return released;
}

/** {@link releaseStaleTombstones} for a caller that has the node's id but not its connection. */
export async function releaseStaleTombstonesOnNode(storageNodeId: string, relativePath: string, caseInsensitive?: boolean, assertHeld?: () => void): Promise<number> {
  const storageNode = await prisma.storageNode.findUnique({
    where: { id: storageNodeId },
    select: {
      id: true, driver: true, basePath: true, webdavConfigEncrypted: true, teamId: true,
      host: true, port: true, username: true, hostKeySha256: true,
      server: { select: SSH_CONNECTION_SERVER_SELECT },
    },
  });
  if (!storageNode) return 0;
  return releaseStaleTombstones({
    storageNode, relativePath, assertHeld,
    caseInsensitive: caseInsensitive ?? isCaseInsensitiveStorageNode(storageNode),
  });
}

export async function deleteRecycledBackingObjects(node: StorageNodeWithCredentials, root: RecycledMember, children: RecycledMember[]) {
  // A descendant's path is always longer than its ancestors' paths.
  const batch = [...children, root].sort((a, b) => b.relativePath.length - a.relativePath.length);
  const paths = new Map(batch.map(member => [member.relativePath, member.entryType]));
  const capabilities = getStorageDriverCapabilities(node.driver);
  const agent = capabilities.rootIdentity === "paired-root";
  const local = capabilities.rootIdentity === "device-inode";
  const changed = () => new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
  const localRoot = local ? await localRootIdentity(node.basePath) : null;
  if (!local && ((agent && !node.id) || batch.some(member => (agent || member.deletedAgentRoot) && (!agent || !root.deletedAgentRoot ||
      member.deletedAgentRoot !== root.deletedAgentRoot || !member.storageVersion)))) {
    throw new ConflictError(t("backend.storage.recycledAgentChanged"));
  }
  if (!capabilities.emptyDirectoryDelete) {
    await createWebDavClient(node).deleteRecycledBatch(root.relativePath, batch);
    return;
  }
  const client = agent && node.id ? createAgentFileClient(node.id, undefined, root.deletedAgentRoot!) : null;
  const litter: (() => Promise<void>)[] = [];
  for (const member of batch) {
    const { relativePath } = member;
    try {
      if (local) {
        const version = await localPathVersion(node.basePath, relativePath);
        if (version !== null && (member.deletedAgentRoot !== localRoot || version !== member.storageVersion)) throw changed();
      }
      if (client) {
        const entry = await client.stat(relativePath);
        if (!entry) continue;
        if (entry.etag !== member.storageVersion || entry.isDirectory !== (member.entryType === "DIRECTORY")) {
          throw new ConflictError(t("backend.storage.recycledAgentChanged"));
        }
      }
      if (member.entryType !== "DIRECTORY") continue;
      let entries: { name: string; type: string }[];
      // Unlinking removes the name only: a link's target is never touched.
      let unlinkChild: ((name: string) => Promise<void>) | undefined;
      if (client) {
        entries = (await client.list(relativePath)).map(row => ({ name: row.name, type: row.isDirectory ? "DIRECTORY" : "FILE" }));
      } else if (local) {
        const target = await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath });
        entries = (await readdir(target.absolutePath, { withFileTypes: true })).map(row =>
          ({ name: row.name, type: row.isDirectory() ? "DIRECTORY" : row.isFile() ? "FILE" : "OTHER" }));
        unlinkChild = name => unlink(path.join(target.absolutePath, name));
      } else {
        const { credentials, remotePath } = await resolveStorageRemotePath(node, relativePath);
        entries = (await listRemoteDirectory({ ...credentials, remotePath, requireComplete: true })).map(row =>
          ({ name: row.name, type: row.type.toUpperCase() }));
        unlinkChild = name => deleteRemoteFile({ ...credentials, remotePath: path.posix.join(remotePath, name) });
      }
      for (const { name, type } of entries) {
        if (paths.get(`${relativePath}/${name}`) === type) continue;
        // The file manager shows neither a link (or another special file) nor bytes a writer of the platform left.
        const remove = type === "OTHER" || (type === "FILE" && isWriteStageName(name)) ? unlinkChild : undefined;
        if (!remove) throw new ConflictError(t("backend.storage.recycledDirectoryConflict"));
        litter.push(() => remove(name).catch(error => { if (!isMissingBackingObjectError(error)) throw error; }));
      }
    } catch (error) {
      if (!isMissingBackingObjectError(error)) throw error;
    }
  }
  for (const remove of litter) await remove();
  for (const member of batch) {
    if (local) {
      const version = await localPathVersion(node.basePath, member.relativePath);
      if (version === null) continue;
      if (member.deletedAgentRoot !== localRoot || version !== member.storageVersion) throw changed();
      await removeLocalVersion(node.basePath, member.relativePath, version, member.entryType === "DIRECTORY");
      continue;
    }
    const isDirectory = member.entryType === "DIRECTORY";
    // Removing the batch's own children changes a directory's Agent etag.
    // The Agent re-stats it and applies that version to a nonrecursive rmdir.
    await deleteBackingObject({
      storageNode: node, relativePath: member.relativePath, isDirectory, emptyOnly: isDirectory,
      expectedRoot: member.deletedAgentRoot ?? undefined, version: isDirectory ? undefined : member.storageVersion ?? undefined,
      tolerateMissing: true,
    });
  }
}
