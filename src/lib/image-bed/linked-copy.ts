import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { lockStorageFileOverwrite } from "@/lib/storage/file-overwrite-lock";
import { storageFileNodeSelect, streamStorageFile, writeStorageFileFromLocalPath, type StorageFileNode } from "@/lib/storage/file-content";
import { matchTargetMode } from "@/lib/storage/local-permissions";
import { localPathVersion, removeLocalVersion } from "@/lib/storage/local-identity";
import { resolveStorageRemotePath } from "@/lib/storage/remote-containment";
import { execRemoteCommand } from "@/lib/ssh/client";
import { sftpDeadline } from "@/lib/ssh/sftp-operations";
import { shellQuote } from "@/lib/shell-quote";
import { deleteBackingObject, moveBackingObject, renameBackingObject, resolveManagedLocalEntryPath, statBackingObject } from "@/lib/storage/fs-backend";

type LinkedImage = { id: string; teamId: string | null; createdAt: Date; sizeBytes: number; checksum: string | null; storageKey: string; storageNodeId: string | null; relativePath: string | null };

/** SFTP attributes alone cannot distinguish two same-byte files created within one second. */
async function linkedVersion(node: StorageFileNode, relativePath: string) {
  if (node.driver === "LOCAL") {
    const version = await localPathVersion(node.basePath, relativePath);
    return version ? `linked-local:${version}` : null;
  }
  const { credentials, remotePath } = await resolveStorageRemotePath(node, relativePath);
  if (credentials.windowsOpenSsh) return null;
  // Some servers offer only the SFTP subsystem. An unmeasurable object can still be published,
  // but its generation is unknown and cleanup must report that rather than unlink its successor.
  const result = await execRemoteCommand({ ...credentials, timeout: 10_000, command:
    `export LC_ALL=C TZ=UTC; cat /proc/sys/kernel/random/boot_id && stat --printf='%d:%i:%w:%s:%y' -- ${shellQuote(remotePath)}` }).catch(() => null);
  if (result?.exitCode !== 0 || !/^[\da-f-]{36}\n\d+:\d+:\d{4}-/i.test(result.stdout)) return null;
  return `linked-sftp:${createHash("sha256").update(result.stdout).digest("hex")}`;
}

/** Measure the private upload, never a later occupant of its public name. */
export async function publishLinkedCopy(node: StorageFileNode, relativePath: string, originalPath: string) {
  const stage = path.posix.join(path.posix.dirname(relativePath), `.vch-upload-${randomUUID()}.tmp`);
  let staged = false;
  try {
    if (node.driver === "LOCAL") {
      const { absolutePath } = await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath: stage });
      const destination = await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath });
      await mkdir(path.dirname(absolutePath), { recursive: true });
      // The independently served image-bed original must keep its own bytes and inode.
      await copyFile(originalPath, absolutePath, constants.COPYFILE_EXCL);
      staged = true;
      await matchTargetMode(absolutePath, destination.absolutePath);
    } else {
      await writeStorageFileFromLocalPath(node, stage, originalPath, { expectedVersion: null });
      staged = true;
    }
    const version = await linkedVersion(node, stage);
    await moveBackingObject({ storageNode: node, oldRelativePath: stage, newRelativePath: relativePath });
    return version;
  } catch (error) {
    if (staged) await deleteBackingObject({ storageNode: node, relativePath: stage, isDirectory: false, tolerateMissing: true });
    throw error;
  }
}

export async function rollbackLinkedCopy(node: StorageFileNode, relativePath: string, version: string | null) {
  if (node.driver === "LOCAL" && version?.startsWith("linked-local:")) {
    await removeLocalVersion(node.basePath, relativePath, version.slice("linked-local:".length));
  } else if (node.driver === "SFTP" && version && await linkedVersion(node, relativePath) === version) {
    const held = path.posix.join(path.posix.dirname(relativePath), `.vch-backup-${randomUUID()}`);
    await moveBackingObject({ storageNode: node, oldRelativePath: relativePath, newRelativePath: held });
    if (await linkedVersion(node, held) === version) {
      await deleteBackingObject({ storageNode: node, relativePath: held, isDirectory: false, tolerateMissing: false });
    } else {
      await moveBackingObject({ storageNode: node, oldRelativePath: held, newRelativePath: relativePath });
      throw new Error("The linked upload changed during rollback");
    }
  } else {
    throw new Error("Could not establish the linked upload generation during rollback");
  }
}

/**
 * True when the image's storage path is the copy an upload wrote there itself: that copy is named by the storage
 * key. An image published from storage points at the user's own file, under its own name, which is not the image
 * bed's to delete.
 */
export function isOwnedLinkedCopy<T extends Pick<LinkedImage, "storageKey" | "storageNodeId" | "relativePath">>(
  image: T,
): image is T & { storageNodeId: string; relativePath: string } {
  return Boolean(
    image.storageNodeId &&
    image.relativePath &&
    path.posix.basename(image.relativePath) === image.storageKey,
  );
}

async function isImageCopy(storageNode: StorageFileNode, relativePath: string, image: LinkedImage) {
  const staged = await statBackingObject({ storageNode, relativePath });
  if (!staged || staged.isDirectory || staged.size !== image.sizeBytes) return false;
  const source = await streamStorageFile(storageNode, relativePath);
  // ssh2 sends a final CLOSE request after EOF. Disconnecting at EOF leaves its callback with no reply.
  const remoteStream = storageNode.driver === "SFTP" && source.stream instanceof Readable ? source.stream : null;
  const closed = remoteStream ? once(remoteStream, "close") : null;
  void closed?.catch(() => {}); // A read error can arrive before the iterator finishes.
  try {
    if (source.size !== image.sizeBytes) return false;
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of source.stream) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > image.sizeBytes) return false;
      hash.update(chunk);
    }
    return bytes === image.sizeBytes && hash.digest("hex") === image.checksum;
  } finally {
    try {
      remoteStream?.destroy();
      if (closed) await sftpDeadline(() => closed);
    } finally { source.close(); }
  }
}

/** Remove the proven generation while holding the public path's overwrite lock. */
async function removeLockedCopy(
  storageNode: StorageFileNode,
  image: LinkedImage & { storageNodeId: string; relativePath: string },
  session: SessionPayload,
) {
  const target = { storageNodeId: image.storageNodeId, relativePath: image.relativePath };
  const access = await assertStorageAccess({ ...target, session, operation: "delete" });
  if (!access.allowed || !image.checksum) return false;

  // Legacy images do not carry this association. Editing an associated row also invalidates it.
  const identity = {
    ...target, id: image.id, updatedAt: image.createdAt, isDeleted: false,
    entryType: "FILE" as const, size: BigInt(image.sizeBytes), checksumSha256: image.checksum,
  };
  const entry = await prisma.fileEntry.findFirst({ where: identity, select: { storageVersion: true } });
  if (!entry) return false;
  await assertNotRecycled(image.storageNodeId, image.relativePath, "read", storageNode.driver);

  const original = await statBackingObject({ storageNode, relativePath: image.relativePath });
  if (original && (original.isDirectory || original.size !== image.sizeBytes)) return false;
  const version = entry.storageVersion;
  if (original && (!version?.startsWith(storageNode.driver === "LOCAL" ? "linked-local:" : "linked-sftp:") ||
      await linkedVersion(storageNode, image.relativePath) !== version)) return false;
  let stagedPath: string | undefined;
  if (original) {
    const candidate = path.posix.join(path.posix.dirname(image.relativePath), `.vch-backup-${randomUUID()}`);
    await renameBackingObject({ storageNode, oldRelativePath: image.relativePath, newRelativePath: candidate });
    stagedPath = candidate;
  }

  let discardStage = false;
  try {
    // An external writer can replace the public name even under our advisory lock.
    // Verify the object we actually moved and only ever unlink that private name.
    if (stagedPath && (await linkedVersion(storageNode, stagedPath) !== version ||
        !await isImageCopy(storageNode, stagedPath, image))) return false;
    if (await statBackingObject({ storageNode, relativePath: image.relativePath })) {
      discardStage = true;
      return false;
    }
    const deleted = await prisma.fileEntry.deleteMany({ where: { ...identity, storageVersion: entry.storageVersion } });
    const claimed = deleted.count > 0;
    if (claimed) await prisma.mediaItem.deleteMany({ where: { ...target, fileEntryId: image.id } });
    discardStage = claimed;
    return claimed;
  } finally {
    if (stagedPath) {
      try {
        if (discardStage) {
          await deleteBackingObject({ storageNode, relativePath: stagedPath, isDirectory: false, tolerateMissing: true });
        } else {
          // A concurrent creator at the public name wins. Keep the staged object for recovery.
          await moveBackingObject({ storageNode, oldRelativePath: stagedPath, newRelativePath: image.relativePath });
        }
      } catch (error) {
        logError("image-bed:linked-copy-staging", error, { ...target, stagedPath });
        throw error;
      }
    }
  }
}

/** A copy that cannot be cleaned up is reported after the image has already been deleted. */
export async function removeOwnedLinkedCopies(
  images: LinkedImage[],
  session: SessionPayload,
): Promise<{ removed: string[]; failed: string[] }> {
  const owned = images.filter(isOwnedLinkedCopy);
  const removed: string[] = [];
  const failed: string[] = [];
  if (owned.length === 0) return { removed, failed };

  // Acquire overwrite locks in canonical (storageNodeId, relativePath) order before reading
  // StorageNode so updateStorageNode (which locks storage-editable -> StorageNode) cannot deadlock.
  const sorted = [...owned].sort((a, b) =>
    a.storageNodeId.localeCompare(b.storageNodeId) ||
    a.relativePath.localeCompare(b.relativePath) ||
    a.id.localeCompare(b.id),
  );

  for (const image of sorted) {
    let unlock: (() => Promise<void>) | undefined;
    try {
      unlock = await lockStorageFileOverwrite(image.storageNodeId, image.relativePath);
      const storageNode = await loadNode(image.storageNodeId, session);
      if (storageNode && storageNode.teamId === image.teamId && (storageNode.driver === "LOCAL" || storageNode.driver === "SFTP") &&
          await removeLockedCopy(storageNode, image, session)) removed.push(image.id);
      else failed.push(image.id);
    } catch (error) {
      logError("image-bed:linked-copy-delete", error);
      failed.push(image.id);
    } finally {
      await unlock?.();
    }
  }
  return { removed, failed };
}

function loadNode(id: string, session: SessionPayload) {
  return prisma.storageNode.findFirst({ where: { id, ...teamWhere(session) }, select: storageFileNodeSelect });
}
