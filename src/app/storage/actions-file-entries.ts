"use server";
import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";

import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { auditUserAction } from "@/lib/audit/service";
import { requirePermission } from "@/lib/auth/authorization";
import { storagePermissionDenied } from "./actions-helpers";
import { teamWhere } from "@/lib/auth/team-scope";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { prisma } from "@/lib/db";
import { serverT, withServerActionLocale } from "@/lib/i18n/server-locale";
import { restoreFileEntry } from "@/lib/storage/service";
import { deleteRecycledBackingObjects } from "@/lib/storage/recycled-backing";
import { listRecycleBinRootsForPurge, outsideDeleteBatchWhere } from "@/lib/files/recycle-bin";
import { purgeFileEntryVersionDirectories } from "@/lib/storage/file-versions";
import { lockStorageFileOverwrite } from "@/lib/storage/file-overwrite-lock";
import { lockStorageOperation } from "@/lib/storage/operation-lock";
import { apiCopy } from "@/lib/i18n/api-copy";

import type { EmptyRecycleBinState, StorageActionState, StorageDeleteActionState } from "./actions-helpers";
import { getErrorMessage } from "@/lib/http/error-message";
import { executeDeleteFile, findAffectedShareIds } from "@/lib/files/delete-operation";
import { STORAGE_SSH_SERVER_SELECT } from "@/lib/storage/ssh-credentials";

export async function deleteFileEntryAction(_prev: StorageDeleteActionState | null, formData: FormData): Promise<StorageDeleteActionState> {
  return withServerActionLocale(() => deleteFileEntryActionImpl(_prev, formData));
}

async function deleteFileEntryActionImpl(_prev: StorageDeleteActionState | null, formData: FormData): Promise<StorageDeleteActionState> {
  const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
  return "error" in session ? session : executeDeleteFile(session, formData);
}

export async function restoreFileEntryAction(
  _prev: StorageActionState | null,
  formData: FormData,
): Promise<StorageActionState> {
  return withServerActionLocale(() => restoreFileEntryActionImpl(_prev, formData));
}

async function restoreFileEntryActionImpl(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
  if ("error" in session) return session;

  const t = await serverT();
  try {
    const fileEntryId = String(formData.get("fileEntryId") ?? "").trim();

    if (!fileEntryId) {
      return { error: t("storagePage.action.missingFileEntryParam") } satisfies StorageActionState;
    }

    const deleteBatchId = String(formData.get("deleteBatchId") ?? "") || null;
    const deletedAt = new Date(String(formData.get("deletedAt") ?? ""));
    if (!deleteBatchId && !Number.isFinite(deletedAt.getTime())) return { error: apiCopy("apiCopy.files.op.changed") };
    const seen = { deleteBatchId, ...(!deleteBatchId && { updatedAt: deletedAt }) };
    const entry = await prisma.fileEntry.findFirst({
      where: {
        id: fileEntryId, isDeleted: true, ...seen,
        storageNode: {
          ...teamWhere(session),
        },
      },
      select: {
        id: true,
        name: true,
        entryType: true,
        relativePath: true,
        storageNodeId: true,
        deleteBatchId: true,
      },
    });

    if (!entry) {
      return { error: t("storagePage.action.fileEntryNotFound") } satisfies StorageActionState;
    }

    const restoreAccess = await assertStorageAccess({
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: entry.relativePath,
      operation: "delete",
    });
    if (!restoreAccess.allowed) {
      return { error: storageAccessDeniedCopy(restoreAccess.reason) } satisfies StorageActionState;
    }

    // Serialize against move/copy/delete/rename on the same node: restore
    // flips index rows back to live while those operations may be rewriting
    // the same prefixes.
    const release = await lockStorageOperation(entry.storageNodeId, entry.relativePath);
    if (!release) {
      return { error: apiCopy("apiCopy.files.op.busy") } satisfies StorageActionState;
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

    return { success: t("storagePage.action.fileRestored", { name: entry.name }) } satisfies StorageActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.fileRestoreFailed")),
    } satisfies StorageActionState;
  }
}

export async function permanentDeleteFileEntryAction(
  _prev: StorageActionState | null,
  formData: FormData,
): Promise<StorageActionState> {
  return withServerActionLocale(() => permanentDeleteFileEntryActionImpl(_prev, formData));
}

async function permanentDeleteFileEntryActionImpl(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
  if ("error" in session) return session;

  const t = await serverT();
  const fileEntryId = String(formData.get("fileEntryId") ?? "").trim();
  if (!fileEntryId) {
    return { error: t("storagePage.action.missingFileEntryParam") } satisfies StorageActionState;
  }
  const deleteBatchId = String(formData.get("deleteBatchId") ?? "") || null;
  const deletedAt = new Date(String(formData.get("deletedAt") ?? ""));
  return purgeRecycledEntry(session, t, { fileEntryId, deleteBatchId, deletedAt });
}

type ActionSession = Awaited<ReturnType<typeof requirePermission>>;
type ActionT = Awaited<ReturnType<typeof serverT>>;

/** Permanently delete one recycle-bin entry (a folder with everything deleted along with it). */
async function purgeRecycledEntry(
  session: ActionSession,
  t: ActionT,
  { fileEntryId, deleteBatchId, deletedAt }: { fileEntryId: string; deleteBatchId: string | null; deletedAt: Date },
): Promise<StorageActionState> {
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
      return { error: apiCopy("apiCopy.files.op.busy") } satisfies StorageActionState;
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
              server: { select: STORAGE_SSH_SERVER_SELECT },
            },
          },
        },
      });

      if (!entry) {
        return { error: t("storagePage.action.fileEntryNotFound") } satisfies StorageActionState;
      }

      const permDeleteAccess = await assertStorageAccess({
        session,
        storageNodeId: entry.storageNodeId,
        relativePath: entry.relativePath,
        operation: "delete",
      });
      if (!permDeleteAccess.allowed) {
        return { error: storageAccessDeniedCopy(permDeleteAccess.reason) } satisfies StorageActionState;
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

      return { success: t("storagePage.action.filePermanentlyDeleted", { name: entry.name }) } satisfies StorageActionState;
    } finally {
      try { await releasePath?.(); } finally { await permRelease(); }
    }
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.filePermanentlyDeleteFailed")),
    } satisfies StorageActionState;
  }
}

/** Roots purged per call: the page calls again until nothing is left, and shows the count in between. */
const EMPTY_RECYCLE_BIN_ROUND = 40;
const EMPTY_RECYCLE_BIN_ROUND_MS = 20_000;

/**
 * Empty the recycle bin, optionally of one storage node (S3-P2-1). One call
 * purges a bounded round, deepest entries first, and returns where the next
 * call continues: what could not be deleted is passed over and reported, not
 * retried forever.
 */
export async function emptyRecycleBinAction(
  _prev: EmptyRecycleBinState | null,
  formData: FormData,
): Promise<EmptyRecycleBinState> {
  return withServerActionLocale(() => emptyRecycleBinActionImpl(formData));
}

async function emptyRecycleBinActionImpl(formData: FormData): Promise<EmptyRecycleBinState> {
  const session = await requirePermission("storage:delete").catch(storagePermissionDenied);
  if ("error" in session) return { ...session, deleted: 0, failed: 0, failures: [], cursor: null };
  const t = await serverT();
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
