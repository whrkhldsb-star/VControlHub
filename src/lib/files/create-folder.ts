import { assertNotRecycled } from "@/lib/storage/archive-access";
import { auditUserAction } from "@/lib/auth/audit-log";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { createFileEntry } from "@/lib/storage/service";
import { lockStorageOperation } from "@/lib/storage/operation-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createManagedFolder } from "@/lib/storage/fs-backend";
import {
  joinStoragePath,
  normalizeStorageEntryName,
  normalizeStorageTargetDirectory,
} from "@/lib/storage/path-utils";
import { getErrorMessage } from "@/lib/http/error-message";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import type { SessionPayload } from "@/lib/auth/session";
import type { TFn } from "@/lib/i18n/core";

export async function createStorageFolder(session: SessionPayload, formData: FormData, t: TFn) {
  try {
    const storageNodeId = String(formData.get("storageNodeId") ?? "").trim();
    const currentPathResult = normalizeStorageTargetDirectory(
      String(formData.get("currentPath") ?? ""),
    );
    if (!currentPathResult.ok) {
      return { error: currentPathResult.reason };
    }

    const folderNameResult = normalizeStorageEntryName(
      String(formData.get("folderName") ?? ""),
    );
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
      where: { id: storageNodeId, ...teamWhere(session) },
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
      return { error: t("storagePage.action.nodeNotFound") };
    }

    // Grant-level path ACL (teamWhere alone is insufficient for restricted prefixes).
    // Same model as renameFileEntryAction / sftp-ops: storage:write + path-prefix grant.
    const folderAccess = await assertStorageAccess({
      session,
      storageNodeId,
      relativePath,
      operation: "write",
    });
    if (!folderAccess.allowed) {
      return {
        error: storageAccessDeniedCopy(folderAccess.reason),
      };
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
        // Releases a recycle-bin row an old directory sync left for a folder that was already gone; one for a
        // folder deleted in the hub still has its contents and keeps the name.
        await assertNotRecycled(storageNodeId, relativePath, "write");
        directory = await createManagedFolder({
          storageNode,
          relativePath,
        });
      } catch (error) {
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
        session.currentTeamId,
      );

      return {
        success: t("storagePage.action.folderCreated", { path: relativePath }),
      };
    } finally {
      void release?.();
    }
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.folderCreateFailed")),
    };
  }
}
