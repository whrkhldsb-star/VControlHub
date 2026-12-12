import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { Prisma } from "@prisma/client";
import { assertNotRecycled, releaseStaleRecycleHold } from "@/lib/storage/archive-access";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { pathEquals, pathStartsWith } from "@/lib/storage/path-filter";
import { guessContentType } from "@/lib/http/mime-types";
import { auditUserAction } from "@/lib/audit/service";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { moveMeasurement } from "@/lib/storage/move-capacity";
import { assertStorageAccess, lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { ConflictError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { renameBackingObject, statBackingObject } from "@/lib/storage/fs-backend";
import { normalizeStorageEntryName } from "@/lib/storage/path-utils";
import { getErrorMessage } from "@/lib/http/error-message";
import { STORAGE_SSH_SERVER_SELECT } from "@/lib/storage/ssh-credentials";
import { moveSharePaths } from "@/lib/share-link/follow-path";
import type { SessionPayload } from "@/lib/auth/session";
import type { TFn } from "@/lib/i18n/core";

export async function renameFileEntry(session: SessionPayload, formData: FormData, t: TFn) {
  try {
    const fileEntryId = String(formData.get("fileEntryId") ?? "").trim();
    const newName = String(formData.get("newName") ?? "").trim();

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

    const entry = await prisma.fileEntry.findFirst({
      where: {
        id: fileEntryId,
        isDeleted: false,
        storageNode: {
          ...teamWhere(session),
        },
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
            server: { select: STORAGE_SSH_SERVER_SELECT },
          },
        },
      },
    });

    if (!entry) {
      return { error: t("storagePage.action.fileEntryNotFound") };
    }

    const lastSlashIndex = entry.relativePath.lastIndexOf("/");
    const newRelativePath =
      lastSlashIndex >= 0
        ? entry.relativePath.substring(0, lastSlashIndex + 1) + normalizedNewName
        : normalizedNewName;

    // Grant-level path ACL (teamWhere alone is insufficient for restricted prefixes).
    // Require write on BOTH source and destination — same model as moveFileAction /
    // sftp-ops rename — so a grant on one prefix cannot rename out of another.
    const sourceRead = await assertStorageAccess({ session, storageNodeId: entry.storageNodeId, relativePath: entry.relativePath, operation: "read" });
    if (!sourceRead.allowed) return { error: storageAccessDeniedCopy(sourceRead.reason) };
    const sourceAccess = await assertStorageAccess({
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: entry.relativePath,
      operation: "write",
    });
    if (!sourceAccess.allowed) {
      return {
        error: storageAccessDeniedCopy(sourceAccess.reason),
      };
    }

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
      return {
        error: storageAccessDeniedCopy(destinationAccess.reason),
      };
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
      const findOccupant = () => prisma.fileEntry.findFirst({
        where: {
          storageNodeId: entry.storageNodeId,
          relativePath: pathEquals(newRelativePath, caseInsensitive),
          id: { not: fileEntryId },
        },
        select: { id: true, isDeleted: true },
      });
      let occupant = await findOccupant();
      // A stale recycle-bin row (left by an old directory sync for a file that was already gone) is let go; one
      // made by a delete in the hub still has its bytes and keeps the name.
      if (occupant?.isDeleted && await releaseStaleRecycleHold(entry.storageNodeId, newRelativePath, caseInsensitive)) occupant = await findOccupant();

      if (occupant) {
        return {
          error: occupant.isDeleted
            ? t("storagePage.action.pathInRecycleBin", { path: newRelativePath })
            : t("storagePage.action.pathAlreadyExists", { path: newRelativePath }),
        };
      }

      // Preload directory children and fail closed before physical rename so we
      // never leave a renamed remote tree with partial index rewrites.
      const DIRECTORY_CHILD_REWRITE_LIMIT = 10_000;
      let directoryChildren: Array<{ id: string; relativePath: string }> = [];
      if (entry.entryType === "DIRECTORY") {
        const oldPrefix = entry.relativePath + "/";
        // Include soft-deleted (recycle-bin) descendants: the physical rename
        // moves the whole tree including recycled bytes, so their index rows
        // must migrate to the new prefix too — otherwise archives filter on
        // stale paths and re-include recycled files, and restore loses track
        // of where the bytes actually live.
        directoryChildren = await prisma.fileEntry.findMany({
          where: {
            storageNodeId: entry.storageNodeId,
            relativePath: pathStartsWith(oldPrefix, caseInsensitive),
          },
          select: { id: true, relativePath: true },
          take: DIRECTORY_CHILD_REWRITE_LIMIT + 1,
        });
        if (directoryChildren.length > DIRECTORY_CHILD_REWRITE_LIMIT) {
          return {
            error: t("storagePage.action.directoryTooLargeToRename", { limit: DIRECTORY_CHILD_REWRITE_LIMIT }),
          };
        }
      }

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

      await assertNotRecycled(entry.storageNodeId, newRelativePath, "write");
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
          if (entry.entryType === "DIRECTORY" && directoryChildren.length > 0) {
            const oldPrefix = entry.relativePath + "/";
            const newPrefix = newRelativePath + "/";
            // One UPDATE for the subtree: a row per child inside the
            // interactive transaction tripped the 5 s transaction timeout on big
            // directories and the rename rolled back every time.
            // Recycle-bin rows move too (see the preload above): their bytes moved with the rename. Leaving them at
            // the old prefix resurrected trashed files under the new name and made "delete permanently" a no-op.
            // A plain concatenation: the new prefix is taken as it is (it holds no "\": storage paths refuse it).
            await tx.$executeRaw`
              UPDATE file_entries
              SET "relativePath" = ${newPrefix} || substring("relativePath" from length(${oldPrefix}::text) + 1),
                  "updatedAt" = (now() AT TIME ZONE 'UTC')
              WHERE "storageNodeId" = ${entry.storageNodeId}
                AND ${caseInsensitive
                  ? Prisma.sql`lower("relativePath") LIKE ${`${escapeLikeLiteral(oldPrefix.toLowerCase())}%`} ESCAPE '\\'`
                  : Prisma.sql`"relativePath" LIKE ${`${escapeLikeLiteral(oldPrefix)}%`} ESCAPE '\\'`}
            `;
          }

          // A changed extension changes the type the previews and icons go by.
          const extensionOf = (name: string) => { const i = name.lastIndexOf("."); return i > 0 ? name.slice(i + 1).toLowerCase() : ""; };
          const retype = entry.entryType === "FILE" && extensionOf(entry.name) !== extensionOf(normalizedNewName);
          await tx.fileEntry.update({
            where: sourceIdentity,
            data: { name: normalizedNewName, relativePath: newRelativePath, ...(retype ? { mimeType: guessContentType(normalizedNewName) } : {}) },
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
        session.currentTeamId,
      );

      return { success: t("storagePage.action.fileRenamed", { name: normalizedNewName }) };
    } finally {
      await releaseStorageQuotaGuard(destinationAccess);
    }
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.fileRenameFailed")),
    };
  }
}
