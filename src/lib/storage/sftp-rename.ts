import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey, lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { renameBackingObject, statBackingObject } from "@/lib/storage/fs-backend";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { statRemoteEntry } from "@/lib/ssh/client";
import type { getSftpNodeConnection } from "@/lib/storage/sftp-node";
import { resolveStorageRemotePath } from "@/lib/storage/remote-containment";
import { normalizeRemoteTargetPath, normalizeRemoteRelativePath } from "@/lib/storage/remote-path";
import { createLogger } from "@/lib/logging";
import { type SftpOpsBody } from "@/lib/storage/schema";
import { ConflictError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getErrorMessage } from "@/lib/http/error-message";
import { FileOperationUncertainError, storageResult } from "@/lib/storage/operation-result";
import { DIRECTORY_CHILD_REWRITE_LIMIT, renameSftpIndex, sftpIndexHasPath, sftpPathEquals } from "./sftp-index";

const logger = createLogger("api:storage:sftp-ops");

type SftpConnection = Awaited<ReturnType<typeof getSftpNodeConnection>>;

export async function renameSftpFile(
  { node, credentials }: SftpConnection,
  normalizedRelativePath: string,
  windowsSftp: boolean,
  body: SftpOpsBody,
  session: SessionPayload,
) {
  const nodeId = node.id;
  if (!body.newPath) {
    return storageResult({ error: apiCopy("apiCopy.missing.newpath.parameter.9ea59987") }, 400);
  }
  const normalizedNewRelativePath = normalizeRemoteRelativePath(body.newPath);
  normalizeRemoteTargetPath(node.basePath, normalizedNewRelativePath);
  const indexed = await prisma.fileEntry.findFirst({
    where: {
      storageNodeId: node.id,
      relativePath: sftpPathEquals(normalizedRelativePath, windowsSftp),
      isDeleted: false,
    },
    select: { id: true, entryType: true, size: true },
  });
  const size = indexed?.entryType === "FILE" ? indexed.size : null;
  const renameAdmission = await lockStorageWriteAccess({
    session, storageNodeId: node.id, relativePath: normalizedNewRelativePath, operation: "write",
    sourcePath: normalizedRelativePath, withOperationLock: true,
    writeBytes: size, movedFrom: normalizedRelativePath,
    // The SFTP index may omit physical descendants. An unmeasured tree or
    // file can only be moved where no byte-limited grant needs accounting.
    unmeteredTreeWrite: size == null,
  });
  try {
    if (!renameAdmission.allowed) {
      return storageResult({ error: storageAccessDeniedCopy(renameAdmission.reason) }, 403);
    }
    await assertNotRecycled(node.id, normalizedRelativePath, "write", node.driver, windowsSftp);
    // A file or folder of the new name in the recycle bin steps aside; one in a recycled folder above refuses.
    await assertNotRecycled(node.id, normalizedNewRelativePath, "create", node.driver, windowsSftp, renameAdmission.assertHeld);
    const { remotePath: source } = await resolveStorageRemotePath(node, normalizedRelativePath, { credentials });
    const stat = await statRemoteEntry({ ...credentials, remotePath: source });
    const isDirectory = stat.type === "directory";
    if ((!isDirectory && stat.type !== "file") || (indexed && (indexed.entryType === "DIRECTORY") !== isDirectory)) {
      throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
    }
    if (renameAdmission.matchedGrantId && size != null) {
      const live = await prisma.fileEntry.findFirst({
        where: { id: indexed!.id, storageNodeId: node.id, relativePath: sftpPathEquals(normalizedRelativePath, windowsSftp), isDeleted: false, entryType: "FILE", size },
        select: { id: true },
      });
      if (!live || stat.type !== "file" || !Number.isSafeInteger(stat.size) || BigInt(stat.size) !== size) {
        throw new ConflictError(t("backend.downloads.storageLimitExceeded"));
      }
    }

    // The destination must be free in the index, recycle bin included. Otherwise the rewrite below put this
    // entry's rows among the destination's, the physical rename then failed (the target exists), and the
    // rollback moved the destination's own rows back here as well.
    if (await sftpIndexHasPath(node.id, normalizedNewRelativePath, windowsSftp) ||
        await statBackingObject({ storageNode: node, relativePath: normalizedNewRelativePath })) {
      throw new ConflictError(apiCopy("apiCopy.target.file.already.exists.0c91e640", { v0: normalizedNewRelativePath }));
    }

    let directoryDescendants: Array<{ id: string; relativePath: string }> | undefined;
    if (isDirectory) {
      const descendants = await prisma.fileEntry.findMany({
        where: {
          storageNodeId: node.id,
          relativePath: {
            startsWith: escapeLikeLiteral(`${normalizedRelativePath}/`),
            ...(windowsSftp ? { mode: "insensitive" as const } : {}),
          },
        },
        select: { id: true, relativePath: true },
        take: DIRECTORY_CHILD_REWRITE_LIMIT + 1,
      });
      if (descendants.length > DIRECTORY_CHILD_REWRITE_LIMIT) {
        return storageResult({
          error: apiCopy("apiCopy.directory.has.too.many.indexed.children.to.rename.safely.limit.r.a9701b8f", {
            v0: String(DIRECTORY_CHILD_REWRITE_LIMIT),
          }),
        }, 400);
      }
      directoryDescendants = descendants;
      if (descendants.length > 0) {
        const sourceTargets = descendants.map((child) => ({
          storageNodeId: node.id,
          relativePath: child.relativePath,
        }));
        const destTargets = descendants.map((child) => ({
          storageNodeId: node.id,
          relativePath: normalizedNewRelativePath + child.relativePath.slice(normalizedRelativePath.length),
        }));
        const capabilities = await getStorageAccessCapabilities({
          session,
          targets: [...sourceTargets, ...destTargets],
        });
        for (const target of sourceTargets) {
          const key = getStorageAccessCapabilityKey(target);
          const cap = key ? capabilities.get(key) : undefined;
          if (!cap || cap.canRead !== true || cap.canWrite !== true) {
            return storageResult({ error: storageAccessDeniedCopy("no_access") }, 403);
          }
        }
        for (const target of destTargets) {
          const key = getStorageAccessCapabilityKey(target);
          if (!key || capabilities.get(key)?.canWrite !== true) {
            return storageResult({ error: storageAccessDeniedCopy("no_access") }, 403);
          }
        }
      }
    }

    // Index-first: update DB entries before renaming the physical file.
    // If the physical rename fails, the index can be rolled back by the
    // caller; if it succeeds but a later error occurs, the index already
    // reflects the correct state.
    try {
      await renameSftpIndex(node.id, normalizedRelativePath, normalizedNewRelativePath, isDirectory, windowsSftp, directoryDescendants);
    } catch (indexError) {
      if (indexError instanceof ValidationError) {
        return storageResult({ error: indexError.message }, 400);
      }
      throw indexError;
    }
    try {
      await renameBackingObject({
        storageNode: node,
        oldRelativePath: normalizedRelativePath,
        newRelativePath: normalizedNewRelativePath,
        noReplace: true,
      });
    } catch (physicalError) {
      // A remote rename may have committed before its acknowledgement was lost.
      // Inspect both paths before deciding whether to keep, roll back, or flag uncertain.
      logger.warn("physical rename failed after index update; probing remote state", physicalError, { nodeId, oldPath: normalizedRelativePath, newPath: normalizedNewRelativePath });
      const sourceAfter = await statBackingObject({ storageNode: node, relativePath: normalizedRelativePath }).catch(() => undefined);
      const destAfter = await statBackingObject({ storageNode: node, relativePath: normalizedNewRelativePath }).catch(() => undefined);
      if (
        sourceAfter === null &&
        destAfter != null &&
        destAfter.isDirectory === isDirectory &&
        (isDirectory || destAfter.size === stat.size)
      ) {
        // The rename actually succeeded on the remote host; keep the updated index.
        return storageResult({ success: true });
      }
      if (sourceAfter != null) {
        try {
          await renameSftpIndex(node.id, normalizedNewRelativePath, normalizedRelativePath, isDirectory, windowsSftp);
        } catch (rollbackError) {
          throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.moveUnconfirmed", {
            v0: normalizedRelativePath, v1: normalizedNewRelativePath,
            v2: [getErrorMessage(physicalError, String(physicalError)), getErrorMessage(rollbackError, String(rollbackError))].join("; "),
          }), { cause: new AggregateError([physicalError, rollbackError]) });
        }
        if (destAfter != null) {
          throw new ConflictError(apiCopy("apiCopy.target.file.already.exists.0c91e640", { v0: normalizedNewRelativePath }));
        }
        throw physicalError;
      }
      throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.moveUnconfirmed", {
        v0: normalizedRelativePath,
        v1: normalizedNewRelativePath,
        v2: getErrorMessage(physicalError, "rename outcome unconfirmed"),
      }));
    }
    return storageResult({ success: true });
  } finally {
    await releaseStorageQuotaGuard(renameAdmission);
  }
}
