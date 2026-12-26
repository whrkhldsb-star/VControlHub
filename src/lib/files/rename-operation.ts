import {
  assertNotRecycled,
  assertStorageAccess,
  isCaseInsensitiveStorageNode,
  lockStorageWriteAccess,
  moveMeasurement,
  moveSharePaths,
  normalizeStorageEntryName,
  pathEquals,
  releaseStorageQuotaGuard,
  renameBackingObject,
  statBackingObject,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { assertSubtreeFits, rewriteIndexedSubtree } from "./indexed-subtree";
import { guessMimeType } from "@/lib/storage/client";
import { auditUserAction } from "@/lib/auth/audit-log";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { AppError, ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getErrorMessage } from "@/lib/http/error-message";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import type { SessionPayload } from "@/lib/auth/session";
import type { TFn } from "@/lib/i18n/core";

async function resolveRenameSource(session: SessionPayload, fileEntryId: string, normalizedNewName: string, t: TFn) {
  const entry = await prisma.fileEntry.findFirst({
    where: {
      id: fileEntryId,
      isDeleted: false,
      storageNode: activeCustomerTeamWhere(session),
    },
    select: {
      id: true,
      name: true,
      entryType: true,
      updatedAt: true,
      size: true,
      relativePath: true,
      storageNodeId: true,
      storageNode: {
        select: {
          id: true,
          driver: true,
          basePath: true,
          // The WebDAV backend reads its connection from the node row.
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
    throw new NotFoundError(t("storagePage.action.fileEntryNotFound"));
  }

  const lastSlashIndex = entry.relativePath.lastIndexOf("/");
  const newRelativePath =
    lastSlashIndex >= 0
      ? entry.relativePath.substring(0, lastSlashIndex + 1) + normalizedNewName
      : normalizedNewName;

  // Grant-level path ACL (activeCustomerTeamWhere alone is insufficient for restricted prefixes).
  // Require write on BOTH source and destination — same model as moveFileAction /
  // sftp-ops rename — so a grant on one prefix cannot rename out of another.
  const sourceRead = await assertStorageAccess({ session, storageNodeId: entry.storageNodeId, relativePath: entry.relativePath, operation: "read" });
  if (!sourceRead.allowed) throw new ForbiddenError(storageAccessDeniedCopy(sourceRead.reason));
  const sourceAccess = await assertStorageAccess({
    session,
    storageNodeId: entry.storageNodeId,
    relativePath: entry.relativePath,
    operation: "write",
  });
  if (!sourceAccess.allowed) {
    throw new ForbiddenError(storageAccessDeniedCopy(sourceAccess.reason));
  }
  return { entry, newRelativePath };
}

export async function renameFileEntry(session: SessionPayload, input: { fileEntryId: string; newName: string }, t: TFn) {
  try {
    const fileEntryId = input.fileEntryId.trim();
    const newName = input.newName.trim();

    if (!fileEntryId) {
      return { error: t("storagePage.action.missingFileEntryParam") };
    }

    const nameResult = normalizeStorageEntryName(newName);
    if (!nameResult.ok) {
      return {
        error: nameResult.reason || t("storagePage.action.invalidEntryName"),
      };
    }
    const normalizedNewName = nameResult.path;

    const { entry, newRelativePath } = await resolveRenameSource(session, fileEntryId, normalizedNewName, t);

    // Serialize quota admission, operation lock, and path overwrite locks on
    // ONE connection so a rename never deadlocks on separate lock pools.
    let destinationAccess: Awaited<ReturnType<typeof lockStorageWriteAccess>>;
    try {
      destinationAccess = await lockStorageWriteAccess({
        session,
        storageNodeId: entry.storageNodeId,
        relativePath: newRelativePath,
        sourcePath: entry.relativePath,
        withOperationLock: true,
        operation: "write", writeBytes: entry.size, movedFrom: entry.relativePath,
        measureMove: moveMeasurement(entry.storageNode, entry),
      });
    } catch (error) {
      if (error instanceof AdvisoryLockBusyError) {
        return { error: apiCopy("apiCopy.files.op.busy") };
      }
      throw error;
    }
    if (!destinationAccess.allowed) {
      throw new ForbiddenError(storageAccessDeniedCopy(destinationAccess.reason));
    }

    try {
      const sourceIdentity = {
        id: fileEntryId, storageNodeId: entry.storageNodeId,
        relativePath: entry.relativePath, isDeleted: false, updatedAt: entry.updatedAt,
      };
      const sourceStillIndexed = () => prisma.fileEntry.findUnique({ where: sourceIdentity, select: { id: true } });
      if (!await sourceStillIndexed()) return { error: apiCopy("apiCopy.files.op.changed") };

      // Include soft-deleted (recycle-bin) rows: the physical rename overwrites
      // the target bytes, but a soft-deleted occupant's file is still on disk.
      // Filtering to isDeleted:false would let rename destroy a recycled file's
      // bytes and then hit the @@unique constraint (which spans soft-deleted
      // rows) on the DB update, silently emptying the recycle-bin entry.
      const caseInsensitive = isCaseInsensitiveStorageNode(entry.storageNode);
      // A file or folder of the new name in the recycle bin steps aside; one in a recycled folder above it refuses.
      await assertNotRecycled(entry.storageNodeId, newRelativePath, "create", entry.storageNode.driver, caseInsensitive, destinationAccess.assertHeld);
      const findOccupant = () => prisma.fileEntry.findFirst({
        where: {
          storageNodeId: entry.storageNodeId,
          relativePath: pathEquals(newRelativePath, caseInsensitive),
          id: { not: fileEntryId },
        },
        select: { id: true, isDeleted: true },
      });
      const occupant = await findOccupant();

      if (occupant) {
        return {
          error: occupant.isDeleted
            ? t("storagePage.action.pathInRecycleBin", { path: newRelativePath })
            : t("storagePage.action.pathAlreadyExists", { path: newRelativePath }),
        };
      }

      const subtree = { storageNodeId: entry.storageNodeId, oldPath: entry.relativePath, newPath: newRelativePath, caseInsensitive };
      if (entry.entryType === "DIRECTORY") await assertSubtreeFits(subtree);

      // Guard against an un-indexed physical file at the destination (e.g. an
      // in-flight upload or an SSH-written file not yet scanned). The DB check
      // above cannot see it, and the raw rename would silently replace its
      // bytes. Mirrors executeMoveFile's physical occupancy check.
      const isCaseOnlyRename = caseInsensitive && newRelativePath.toLowerCase() === entry.relativePath.toLowerCase();
      if (!isCaseOnlyRename && await statBackingObject({ storageNode: entry.storageNode, relativePath: newRelativePath })) {
        return {
          error: t("storagePage.action.pathAlreadyExists", { path: newRelativePath }),
        };
      }

      await destinationAccess.verifyMove?.();
      await renameBackingObject({
        storageNode: entry.storageNode,
        oldRelativePath: entry.relativePath,
        newRelativePath,
        noReplace: true,
      });

      try {
        // Wrap the child-row rewrites and the root update in a single
        // transaction. Without it, a mid-loop failure (connection blip/timeout)
        // leaves some descendants pointing at the new prefix and the rest at the
        // old one while the physical tree is rolled back below — a permanent
        // index/disk mismatch. This mirrors moveFileAction's atomic DB update.
        await prisma.$transaction(async (tx) => {
          // Recycle-bin rows move too: their bytes moved with the folder.
          if (entry.entryType === "DIRECTORY") await rewriteIndexedSubtree(tx, subtree);

          // A changed extension changes the type the previews and icons go by.
          const extensionOf = (name: string) => { const i = name.lastIndexOf("."); return i > 0 ? name.slice(i + 1).toLowerCase() : ""; };
          const retype = entry.entryType === "FILE" && extensionOf(entry.name) !== extensionOf(normalizedNewName);
          await tx.fileEntry.update({
            where: { ...sourceIdentity, storageNode: activeCustomerTeamWhere(session) },
            data: { name: normalizedNewName, relativePath: newRelativePath, ...(retype ? { mimeType: guessMimeType(normalizedNewName) } : {}) },
          });
          // Shares follow the renamed entry, as they follow a move.
          await moveSharePaths(tx, {
            storageNodeId: entry.storageNodeId,
            oldPath: entry.relativePath,
            newPath: newRelativePath,
            isDirectory: entry.entryType === "DIRECTORY",
            caseInsensitive,
          });
        }, { timeout: 60_000 });
      } catch (databaseError) {
        // Physical rename already succeeded — roll back so disk and index stay aligned.
        try {
          if (!await sourceStillIndexed() ||
              await statBackingObject({ storageNode: entry.storageNode, relativePath: entry.relativePath })) {
            throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
          }
          await renameBackingObject({
            storageNode: entry.storageNode,
            oldRelativePath: newRelativePath,
            newRelativePath: entry.relativePath,
            noReplace: true,
          });
        } catch (compensationError) {
          return {
            // A database error has no message for people (its own is the query): it is named instead.
            error: t("storagePage.action.renameRollbackFailed", {
              error: getErrorMessage(databaseError, t("storagePage.action.indexWriteFailed")),
              rollback: getErrorMessage(compensationError, String(compensationError)),
            }),
          };
        }
        return {
          error: getErrorMessage(databaseError, t("storagePage.action.renameFailed")),
        };
      }

      await auditUserAction(
        session.userId,
        "storage.file_rename",
        {
          entryId: entry.id,
          oldName: entry.name,
          newName: normalizedNewName,
          oldPath: entry.relativePath,
          newPath: newRelativePath,
        },
        undefined,
        entry.storageNode.teamId,
      );

      return { success: t("storagePage.action.fileRenamed", { name: normalizedNewName }) };
    } finally {
      await releaseStorageQuotaGuard(destinationAccess);
    }
  } catch (error) {
    // A refusal keeps its kind, and so its status.
    if (error instanceof AppError) throw error;
    return {
      error: getErrorMessage(error, t("storagePage.action.fileRenameFailed")),
    };
  }
}
