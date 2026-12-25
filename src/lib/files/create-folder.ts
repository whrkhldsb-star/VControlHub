import {
  assertNotRecycled,
  assertStorageAccess,
  createFileEntry,
  createManagedFolder,
  joinStoragePath,
  lockStorageOperation,
  normalizeStorageEntryName,
  normalizeStorageTargetDirectory,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { auditUserAction } from "@/lib/auth/audit-log";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { AppError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getErrorMessage } from "@/lib/http/error-message";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import type { SessionPayload } from "@/lib/auth/session";
import type { TFn } from "@/lib/i18n/core";

export async function createStorageFolder(session: SessionPayload, input: { storageNodeId: string; currentPath?: string; folderName: string }, t: TFn) {
  try {
    const storageNodeId = input.storageNodeId.trim();
    const currentPathResult = normalizeStorageTargetDirectory(input.currentPath ?? "");
    if (!currentPathResult.ok) {
      return { error: currentPathResult.reason };
    }

    const folderNameResult = normalizeStorageEntryName(input.folderName);
    if (!folderNameResult.ok) {
      return { error: folderNameResult.reason };
    }

    const currentPath = currentPathResult.path;
    const folderName = folderNameResult.path;

    if (!storageNodeId) {
      return { error: t("storagePage.action.missingNodeParam") };
    }

    if (!folderName) {
      return { error: t("storagePage.action.missingFolderName") };
    }

    const pathResult = joinStoragePath(currentPath, folderName);
    if (!pathResult.ok) {
      return { error: pathResult.reason };
    }

    const relativePath = pathResult.path;

    const storageNode = await prisma.storageNode.findFirst({
      where: { id: storageNodeId, ...activeCustomerTeamWhere(session) },
      select: {
        id: true,
        name: true,
        driver: true,
        basePath: true,
        webdavConfigEncrypted: true,
        host: true,
        port: true,
        username: true,
        teamId: true,
        hostKeySha256: true,
        serverId: true,
        server: { select: SSH_CONNECTION_SERVER_SELECT },
      },
    });

    if (!storageNode) {
      throw new NotFoundError(t("storagePage.action.nodeNotFound"));
    }

    // Grant-level path ACL (activeCustomerTeamWhere alone is insufficient for restricted prefixes).
    // Same model as renameFileEntryAction / sftp-ops: storage:write + path-prefix grant.
    const folderAccess = await assertStorageAccess({
      session,
      storageNodeId,
      relativePath,
      operation: "write",
    });
    if (!folderAccess.allowed) {
      throw new ForbiddenError(storageAccessDeniedCopy(folderAccess.reason));
    }

    // Serialize against move/copy/delete/rename on the same node so the
    // create + index write cannot interleave with a tree rewrite.
    // Only the new folder's own path is locked: a long copy elsewhere
    // on the node no longer makes this fail as busy.
    const release = await lockStorageOperation(storageNodeId, relativePath);
    try {
      if (!release) {
        return {
          error: apiCopy("apiCopy.files.op.busy"),
        };
      }

      const existing = await prisma.fileEntry.findFirst({
        where: {
          storageNodeId,
          relativePath,
          isDeleted: false,
        },
        select: { id: true },
      });

      if (existing) {
        return {
          error: t("storagePage.action.folderAlreadyExists", { path: relativePath }),
        };
      }

      let directory: Awaited<ReturnType<typeof createManagedFolder>>;
      try {
        // A folder or file of that name in the recycle bin steps aside, contents and all, and stays in the bin.
        await assertNotRecycled(storageNodeId, relativePath, "create");
        directory = await createManagedFolder({
          storageNode,
          relativePath,
        });
      } catch (error) {
        if (error instanceof AppError) throw error;
        return {
          error: getErrorMessage(error, t("storagePage.action.folderCreateFailed")),
        };
      }

      try {
        await createFileEntry({
          storageNodeId,
          name: folderName,
          entryType: "DIRECTORY",
          mimeType: "inode/directory",
          relativePath,
        });
      } catch (error) {
        if (directory.removeIfEmpty) {
          const indexed = await prisma.fileEntry.findFirst({
            where: { storageNodeId, relativePath }, select: { id: true },
          }).catch(() => true);
          if (!indexed) await directory.removeIfEmpty().catch(() => undefined);
        }
        throw error;
      }

      await auditUserAction(
        session.userId,
        "storage.folder.create",
        { storageNodeId, relativePath, folderName },
        undefined,
        storageNode.teamId,
      );

      return {
        success: t("storagePage.action.folderCreated", { path: relativePath }),
      };
    } finally {
      void release?.();
    }
  } catch (error) {
    // A refusal keeps its kind, and so its status.
    if (error instanceof AppError) throw error;
    return {
      error: getErrorMessage(error, t("storagePage.action.folderCreateFailed")),
    };
  }
}
