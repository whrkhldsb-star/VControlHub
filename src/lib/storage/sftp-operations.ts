import { randomUUID } from "node:crypto";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { apiCopy } from "@/lib/i18n/api-copy";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertStorageAccess, lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { deleteBackingObject } from "@/lib/storage/fs-backend";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { isWindowsStorageBasePath } from "@/lib/storage/path-utils";
import { getSftpNodeConnection } from "@/lib/storage/sftp-node";
import { resolveStorageRemotePath } from "@/lib/storage/remote-containment";
import {
  normalizeRemoteTargetPath,
  normalizeRemoteRelativePath,
  toClientStorageError,
} from "@/lib/storage/remote-path";
import { outsideDeleteBatchWhere } from "@/lib/files/recycle-bin";
import { lockStorageWrite } from "@/lib/storage/mutation-lock";
import { createLogger } from "@/lib/logging";
import { type SftpOpsBody } from "@/lib/storage/schema";
import { ConflictError, ForbiddenError, ValidationError, isAppError } from "@/lib/errors";
import { FileOperationUncertainError } from "@/lib/files/operation-schema";
import { t } from "@/lib/i18n/service-translations";
import { findAffectedShareIds } from "@/lib/files/delete-operation";
import { storageResult } from "@/lib/storage/operation-result";
import { DIRECTORY_CHILD_REWRITE_LIMIT, sftpPathEquals } from "@/lib/files/sftp-index";
import { renameSftpFile } from "@/lib/storage/sftp-rename";
import { readSftpFile, writeSftpFile } from "@/lib/storage/sftp-editor";

const logger = createLogger("api:storage:sftp-ops");

async function softDeleteSftpIndex(storageNodeId: string, relativePath: string, isDirectory = false, caseInsensitive = false) {
  const normalizedPrefix = relativePath.endsWith("/")
    ? relativePath
    : `${relativePath}/`;
  const exactPath = sftpPathEquals(relativePath, caseInsensitive);
  const prefixMode = caseInsensitive ? { mode: "insensitive" as const } : {};
  if (isDirectory) {
    // Fail closed for huge trees — same limit as rename rewrites.
    const childCount = await prisma.fileEntry.count({
      where: {
        storageNodeId,
        OR: [
          { relativePath: exactPath },
          { relativePath: { startsWith: escapeLikeLiteral(normalizedPrefix), ...prefixMode } },
        ],
      },
    });
    if (childCount > DIRECTORY_CHILD_REWRITE_LIMIT) {
      throw new ValidationError(
        apiCopy("apiCopy.directory.has.too.many.indexed.children.to.soft.delete.safely.li.22d140d8", { v0: String(DIRECTORY_CHILD_REWRITE_LIMIT) }),
      );
    }
  }
  return prisma.fileEntry.updateMany({
    where: isDirectory
      ? {
          storageNodeId, isDeleted: false,
          OR: [
            { relativePath: exactPath },
            { relativePath: { startsWith: escapeLikeLiteral(normalizedPrefix), ...prefixMode } },
          ],
        }
      : { storageNodeId, relativePath: exactPath, isDeleted: false },
    data: { isDeleted: true, deleteBatchId: randomUUID() },
  });
}

/**
 * Prefer the indexed entryType over client-supplied isDirectory. Callers
 * must not be able to force recursive soft-delete / child rewrites by
 * lying about a FILE being a DIRECTORY (or vice versa).
 * Unindexed paths fall back to the request flag so first-touch remote ops
 * still work before inventory sync.
 */
async function resolveIndexedIsDirectory(
  storageNodeId: string,
  relativePath: string,
  clientIsDirectory: boolean | undefined,
  caseInsensitive = false,
): Promise<boolean> {
  const indexed = await prisma.fileEntry.findFirst({
    where: {
      storageNodeId,
      relativePath: sftpPathEquals(relativePath, caseInsensitive),
      isDeleted: false,
    },
    select: { entryType: true },
  });
  if (indexed) {
    return indexed.entryType === "DIRECTORY";
  }
  return clientIsDirectory ?? false;
}

export async function runSftpOperation(body: SftpOpsBody, session: SessionPayload) {
  const { action, nodeId, path: remotePath } = body;

  if (!nodeId) {
    throw new ValidationError(apiCopy("apiCopy.missing.nodeid.parameter.6d98c74c"));
  }

  if (!remotePath) {
    throw new ValidationError(apiCopy("apiCopy.missing.path.parameter.352f3af2"));
  }

  // Resolve storage node (credentials resolved inside fs-backend for SFTP).
  const { node, credentials } = await getSftpNodeConnection(nodeId, session);
  const windowsSftp = Boolean(credentials.windowsOpenSsh) || isWindowsStorageBasePath(node.basePath);

  // Path containment only — physical ops go through fs-backend which
  // re-derives absolute/remote paths from the storage node.
  const normalizedRelativePath = normalizeRemoteRelativePath(remotePath);
  normalizeRemoteTargetPath(node.basePath, normalizedRelativePath);

  const operation =
    action === "read" ? "read" : action === "delete" ? "delete" : "write";
  const requiredPermission =
    operation === "read"
      ? "storage:read"
      : operation === "delete"
        ? "storage:delete"
        : "storage:write";
  if (!sessionHasPermission(session, requiredPermission)) {
    throw new ForbiddenError(apiCopy("apiCopy.missing.permission.8af29748"));
  }
  if (action === "rename") {
    if (!sessionHasPermission(session, "storage:read")) {
      throw new ForbiddenError(apiCopy("apiCopy.missing.permission.8af29748"));
    }
    const sourceReadDecision = await assertStorageAccess({
      session,
      storageNodeId: node.id,
      relativePath: normalizedRelativePath,
      operation: "read",
    });
    if (!sourceReadDecision.allowed) {
      return storageResult({ error: storageAccessDeniedCopy(sourceReadDecision.reason) }, 403);
    }
  }
  const accessInput = {
    session,
    storageNodeId: node.id,
    relativePath: normalizedRelativePath,
    operation,
    writeBytes:
      action === "write" && typeof body.content === "string"
        ? Buffer.byteLength(body.content)
        : null,
  } as const;
  const accessDecision = action === "write"
    ? await lockStorageWriteAccess(accessInput)
    : await assertStorageAccess(accessInput);
  if (!accessDecision.allowed) {
    return storageResult({ error: storageAccessDeniedCopy(accessDecision.reason) }, 403);
  }
  let releaseDeleteLock: (() => Promise<void>) | undefined;
  // Everything after the access check runs inside the try that releases the
  // grant's quota lock: a containment failure returned (or threw) here and
  // kept that lock — and its pooled connection — until the process restarted.
  try {
    // Physical containment before anything changes (delete soft-deletes the
    // index first). fs-backend checks again right before each remote call.
    try {
      await resolveStorageRemotePath(node, normalizedRelativePath, { credentials });
    } catch (error) {
      if (error instanceof ValidationError) {
        return storageResult(toClientStorageError(error.message), 400);
      }
      throw error;
    }

    try {
      switch (action) {
        case "delete": {
          const deleteLock = await lockStorageWrite(node.id, normalizedRelativePath, {
            withQuota: false,
            withOperationLock: true,
          });
          releaseDeleteLock = deleteLock.release;
          // Trust the live file index for directory vs file when present; never
          // let the client force recursive soft-delete by lying about entryType.
          const isDirectory = await resolveIndexedIsDirectory(
            node.id,
            normalizedRelativePath,
            body.isDirectory,
            windowsSftp,
          );
          await assertNotRecycled(node.id, normalizedRelativePath, "write", node.driver, windowsSftp);
          if (isDirectory) {
            const recycled = await prisma.fileEntry.findFirst({
              where: outsideDeleteBatchWhere(node.id, normalizedRelativePath, undefined, windowsSftp),
              select: { relativePath: true },
            });
            if (recycled) {
              throw new ConflictError(t("backend.webdav.destinationHeldByRecycleBin", { path: `/${recycled.relativePath}` }));
            }
          }
          const affectedShareIds = await findAffectedShareIds({
            storageNodeId: node.id,
            relativePath: normalizedRelativePath,
            isDirectory,
            caseInsensitive: windowsSftp,
          });
          const deleted = await softDeleteSftpIndex(node.id, normalizedRelativePath, isDirectory, windowsSftp);
          if (affectedShareIds.length > 0) {
            await prisma.shareLink.updateMany({
              where: { id: { in: affectedShareIds }, revokedAt: null },
              data: { revokedAt: new Date() },
            });
          }
          // An indexed descendant owns its bytes even if the folder itself was never indexed.
          if (deleted.count > 0) return storageResult({ success: true, indexDeleted: true, physicalDeleted: false });
          await deleteBackingObject({ storageNode: node, relativePath: normalizedRelativePath, isDirectory, tolerateMissing: true });
          return storageResult({ success: true, indexDeleted: false, physicalDeleted: true });
        }

        case "rename":
          return await renameSftpFile({ node, credentials }, normalizedRelativePath, windowsSftp, body, session);
        case "read":
          return await readSftpFile(node, normalizedRelativePath, windowsSftp);
        case "write":
          return await writeSftpFile(node, normalizedRelativePath, windowsSftp, body, session);
        default:
          return storageResult({ error: apiCopy("apiCopy.unsupported.soperation.e8006bb1", { v0: String(action) }) }, 400);
      }
    } catch (error) {
      // An AppError carries its own status and product copy — rethrow so
      // `withApiRoute`/`apiCatch` map it. Collapsing everything into 502 turned the
      // write path's 409 (remote file changed since load) into "node unreachable",
      // which tells the user to check their SSH config instead of reloading.
      if (isAppError(error)) throw error;
      if (error instanceof FileOperationUncertainError) {
        logger.error("remote file operation outcome uncertain", error, { action, nodeId });
        return storageResult({ error: error.message, code: "FILE_OPERATION_UNCERTAIN" }, 500);
      }
      logger.error("remote file operation failed", error, { action, nodeId });
      return storageResult(toClientStorageError("Remote file operation failed, please check node configuration, path or permissions"), 502);
    }
  } finally {
    try { await releaseDeleteLock?.(); } finally {
      await releaseStorageQuotaGuard(accessDecision);
    }
  }
}
