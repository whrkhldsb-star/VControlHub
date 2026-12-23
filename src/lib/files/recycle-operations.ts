import {
  assertStorageAccess,
  deleteRecycledBackingObjects,
  findAffectedShareIds,
  isCaseInsensitiveStorageNode,
  lockStorageFileOverwrite,
  lockStorageOperation,
  outsideDeleteBatchWhere,
  purgeFileEntryVersionDirectories,
  recycledDisplayPaths,
  restoreFileEntry,
  returnParkedEntry,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { auditUserAction } from "@/lib/auth/audit-log";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { listRecycleBinRootsForPurge } from "@/lib/files/recycle-bin";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getErrorMessage } from "@/lib/http/error-message";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import type { SessionPayload } from "@/lib/auth/session";
import type { TFn } from "@/lib/i18n/core";

export async function restoreRecycledEntry(session: SessionPayload, formData: FormData, t: TFn) {
  try {
    const fileEntryId = String(formData.get("fileEntryId") ?? "").trim();

    if (!fileEntryId) {
      return { error: t("storagePage.action.missingFileEntryParam") };
    }

    const deleteBatchId = String(formData.get("deleteBatchId") ?? "") || null;
    const deletedAt = new Date(String(formData.get("deletedAt") ?? ""));
    if (!deleteBatchId && !Number.isFinite(deletedAt.getTime())) return { error: apiCopy("apiCopy.files.op.changed") };
    const seen = { deleteBatchId, ...(!deleteBatchId && { updatedAt: deletedAt }) };
    const found = await prisma.fileEntry.findFirst({
      where: {
        id: fileEntryId, isDeleted: true, ...seen,
        storageNode: {
          ...teamWhere(session),
        },
      },
      select: {
        id: true,
        entryType: true,
        relativePath: true,
        storageNodeId: true,
        deleteBatchId: true,
        storageNode: { select: { driver: true, basePath: true, server: { select: { operatingSystem: true } } } },
      },
    });

    if (!found) {
      return { error: t("storagePage.action.fileEntryNotFound") };
    }
    // Where the person saw it in the bin, also for an object that stepped aside for a new one of its name.
    const [shownPath] = await recycledDisplayPaths([found]);
    const name = shownPath!.slice(shownPath!.lastIndexOf("/") + 1);
    let entry = { ...found, name };

    const restoreAccess = await assertStorageAccess({
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: shownPath,
      operation: "delete",
    });
    if (!restoreAccess.allowed) {
      return { error: storageAccessDeniedCopy(restoreAccess.reason) };
    }
    // Such an object first goes back to its own name, or beside it when that is taken by now, as an ordinary
    // recycle-bin entry; the restore below then works as for any other.
    const returned = await returnParkedEntry({
      storageNodeId: entry.storageNodeId, fileEntryId, caseInsensitive: isCaseInsensitiveStorageNode(found.storageNode),
    });
    if (returned) entry = { ...entry, relativePath: returned.relativePath, name: returned.name };

    // Serialize against move/copy/delete/rename on the same node: restore
    // flips index rows back to live while those operations may be rewriting
    // the same prefixes.
    const release = await lockStorageOperation(entry.storageNodeId, entry.relativePath);
    if (!release) {
      return { error: apiCopy("apiCopy.files.op.busy") };
    }
    try {
      await restoreFileEntry({ fileEntryId }, session, seen);

      // The service validates capacity and revives a directory batch atomically.
    } finally {
      void release();
    }

    await auditUserAction(
      session.userId,
      "storage.file_restore",
      { entryId: entry.id, entryName: entry.name, relativePath: entry.relativePath },
      undefined,
      session.currentTeamId,
    );

    return {
      success: returned?.renamed
        ? t("storagePage.action.fileRestoredBeside", { name, newName: returned.name })
        : t("storagePage.action.fileRestored", { name: entry.name }),
      restored: { storageNodeId: entry.storageNodeId, relativePath: entry.relativePath },
      // The name it came back under, when its own was taken: a restore of several says which.
      renamedTo: returned?.renamed ? returned.name : undefined,
    };
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.fileRestoreFailed")),
    };
  }
}

export async function permanentlyDeleteEntry(session: SessionPayload, formData: FormData, t: TFn) {
  const fileEntryId = String(formData.get("fileEntryId") ?? "").trim();
  if (!fileEntryId) {
    return { error: t("storagePage.action.missingFileEntryParam") };
  }
  const deleteBatchId = String(formData.get("deleteBatchId") ?? "") || null;
  const deletedAt = new Date(String(formData.get("deletedAt") ?? ""));
  return purgeRecycledEntry(session, t, { fileEntryId, deleteBatchId, deletedAt });
}

/** Permanently delete one recycle-bin entry (a folder with everything deleted along with it). */
async function purgeRecycledEntry(
  session: SessionPayload,
  t: TFn,
  { fileEntryId, deleteBatchId, deletedAt }: { fileEntryId: string; deleteBatchId: string | null; deletedAt: Date },
): Promise<{ success?: string; error?: string }> {
  try {
    if (!deleteBatchId && !Number.isFinite(deletedAt.getTime())) return { error: apiCopy("apiCopy.files.op.changed") };
    const identity = { id: fileEntryId, isDeleted: true, deleteBatchId, ...(!deleteBatchId && { updatedAt: deletedAt }) };
    const where = { ...identity, storageNode: teamWhere(session) };
    const target = await prisma.fileEntry.findFirst({ where, select: { storageNodeId: true, relativePath: true } });
    if (!target) return { error: apiCopy("apiCopy.files.op.changed") };
    // Serialize against move/copy/delete/rename/restore of the same subtree:
    // permanent delete removes backing bytes AND index rows; interleaving
    // with a tree rewrite would corrupt the other operation's assumptions.
    const permRelease = await lockStorageOperation(target.storageNodeId, target.relativePath);
    if (!permRelease) {
      return { error: apiCopy("apiCopy.files.op.busy") };
    }
    let releasePath: (() => Promise<void>) | undefined;
    try {
      releasePath = await lockStorageFileOverwrite(target.storageNodeId, target.relativePath);
      const entry = await prisma.fileEntry.findFirst({
        where: { ...where, storageNodeId: target.storageNodeId },
        select: {
          id: true,
          name: true,
          entryType: true,
          relativePath: true,
          storageNodeId: true,
          deletedAgentRoot: true,
          storageVersion: true,
          storageNode: {
            select: {
              id: true,
              driver: true,
              basePath: true,
              // The WebDAV backend reads its connection from here: without it a
              // permanent delete on a WebDAV node failed before any request.
              webdavConfigEncrypted: true,
              host: true,
              port: true,
              username: true,
              teamId: true,
              hostKeySha256: true,
              server: { select: SSH_CONNECTION_SERVER_SELECT },
            },
          },
        },
      });

      if (!entry) {
        return { error: t("storagePage.action.fileEntryNotFound") };
      }
      // Stepped aside for a new object, or brought back, while the locks were being taken: they hold the old path.
      if (entry.relativePath !== target.relativePath) return { error: apiCopy("apiCopy.files.op.changed") };

      const permDeleteAccess = await assertStorageAccess({
        session,
        storageNodeId: entry.storageNodeId,
        relativePath: entry.relativePath,
        operation: "delete",
      });
      if (!permDeleteAccess.allowed) {
        return { error: storageAccessDeniedCopy(permDeleteAccess.reason) };
      }

      const isDirectory = entry.entryType === "DIRECTORY";
      const caseInsensitive = isCaseInsensitiveStorageNode(entry.storageNode);
      if (isDirectory) {
        const outside = await prisma.fileEntry.count({
          where: deleteBatchId ? outsideDeleteBatchWhere(entry.storageNodeId, entry.relativePath, deleteBatchId, caseInsensitive)
            : { storageNodeId: entry.storageNodeId, relativePath: { startsWith: escapeLikeLiteral(entry.relativePath + "/"), ...(caseInsensitive ? { mode: "insensitive" as const } : {}) } },
        });
        if (outside > 0) {
          return { error: t("storagePage.action.liveEntriesUnderRecycledDirectory", { count: outside }) };
        }
      }
      const children = isDirectory && deleteBatchId ? await prisma.fileEntry.findMany({
        where: {
          storageNodeId: entry.storageNodeId, isDeleted: true, deleteBatchId,
          relativePath: { startsWith: escapeLikeLiteral(`${entry.relativePath}/`), ...(caseInsensitive ? { mode: "insensitive" as const } : {}) },
        },
        select: { id: true, relativePath: true, entryType: true, deletedAgentRoot: true, storageVersion: true },
      }) : [];
      const affectedShareIds = await findAffectedShareIds({
        storageNodeId: entry.storageNodeId, relativePath: entry.relativePath, isDirectory, caseInsensitive,
      });
      await deleteRecycledBackingObjects(entry.storageNode, entry, children);
      await prisma.$transaction([
        prisma.fileEntry.deleteMany({
          where: { id: { in: children.map(row => row.id) }, storageNodeId: entry.storageNodeId, isDeleted: true, deleteBatchId },
        }),
        prisma.fileEntry.delete({ where: identity }),
        prisma.shareLink.updateMany({ where: { id: { in: affectedShareIds }, revokedAt: null }, data: { revokedAt: new Date() } }),
      ]);
      await purgeFileEntryVersionDirectories(entry.storageNodeId, [entry.id, ...children.map(row => row.id)]);

      await auditUserAction(
        session.userId,
        "storage.file_permanent_delete",
        { entryId: entry.id, entryName: entry.name, relativePath: entry.relativePath },
        "WARNING",
        session.currentTeamId,
      );

      return { success: t("storagePage.action.filePermanentlyDeleted", { name: entry.name }) };
    } finally {
      try { await releasePath?.(); } finally { await permRelease(); }
    }
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.filePermanentlyDeleteFailed")),
    };
  }
}

/** Roots purged per call: the page calls again until nothing is left, and shows the count in between. */
const EMPTY_RECYCLE_BIN_ROUND = 40;
const EMPTY_RECYCLE_BIN_ROUND_MS = 20_000;

/**
 * Empty the recycle bin, optionally of one storage node. One call
 * purges a bounded round, deepest entries first, and returns where the next
 * call continues: what could not be deleted is passed over and reported, not
 * retried forever.
 */
export async function emptyRecycleBin(session: SessionPayload, formData: FormData, t: TFn) {
  const idle = { deleted: 0, failed: 0, failures: [], cursor: null };
  try {
    const nodeId = String(formData.get("storageNodeId") ?? "").trim();
    if (nodeId && !/^[A-Za-z0-9_-]{1,64}$/.test(nodeId)) {
      return { ...idle, error: t("storagePage.action.nodeNotFound") };
    }
    const position = /^(\d{1,4}):([A-Za-z0-9_-]{1,64})$/.exec(String(formData.get("cursor") ?? ""));
    let last = position ? { depth: Number(position[1]), id: position[2]! } : null;
    const roots = await listRecycleBinRootsForPurge(session, {
      nodeId: nodeId || undefined,
      after: last,
      take: EMPTY_RECYCLE_BIN_ROUND + 1,
    });
    const deadline = Date.now() + EMPTY_RECYCLE_BIN_ROUND_MS;
    const failures: string[] = [];
    let deleted = 0;
    let handled = 0;
    for (const root of roots.slice(0, EMPTY_RECYCLE_BIN_ROUND)) {
      if (handled > 0 && Date.now() > deadline) break;
      const result = await purgeRecycledEntry(session, t, { fileEntryId: root.id, deleteBatchId: root.deleteBatchId, deletedAt: root.updatedAt });
      handled++;
      last = { depth: root.depth, id: root.id };
      if (result.error) failures.push(`${root.name}: ${result.error}`);
      else deleted++;
    }
    const more = handled < roots.length;
    return {
      deleted,
      failed: failures.length,
      failures: failures.slice(0, 20),
      cursor: more && last ? `${last.depth}:${last.id}` : null,
    };
  } catch (error) {
    return { ...idle, error: getErrorMessage(error, t("storagePage.action.filePermanentlyDeleteFailed")) };
  }
}
