import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { copyVersion, rollbackPublishedCopy } from "@/lib/storage/copy-rollback";
import { copyStorageFile } from "@/lib/storage/file-content";
import { lockStorageFileOverwrite } from "@/lib/storage/file-overwrite-lock";
import { purgeFileEntryVersionDirectories, snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import {
  deleteBackingObject,
  moveBackingObject,
  renameBackingObject,
  statBackingObject,
} from "@/lib/storage/fs-backend";
import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { validateStorageFileIndex } from "@/lib/storage/schema";
import { createFileEntry } from "@/lib/storage/service-entries";
import { WEBDAV_STAGE_PREFIX } from "@/lib/storage/staging-paths";
import {
  buildWebDavHref,
  ensureDirectoryIndexAndBacking,
  entryName,
  findEntry,
  loadNode,
  normalizeWebDavRelativePath,
  parentRelativePath,
  requireAccess,
  type WebDavContext,
} from "./handler-internals";
import {
  assertRecycledBytesSafe,
  destinationRelativePath,
  dropRowsAt,
  inspectDestination,
  recycledRowsAt,
  revokeSharesAt,
  versionOwnersAt,
} from "./mutation-paths";

const webdavLogger = createLogger("webdav:handler");

export async function handleWebDavCopy(
  ctx: WebDavContext,
  request: Request,
): Promise<Response> {
  if (!ctx.relativePath)
    throw new ValidationError(t("backend.webdav.cannotCopyCollectionRoot"));
  await requireAccess(ctx.session, ctx.storageNodeId, ctx.relativePath, "read");
  await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "read");
  const destPath = destinationRelativePath(
    ctx.storageNodeId,
    request.headers.get("destination"),
    ctx.requestUrl,
  );
  if (!destPath)
    throw new ValidationError(t("backend.webdav.invalidDestination"));

  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const normalizedSource = normalizeWebDavRelativePath(ctx.relativePath, { alreadyDecoded: true });
  if (caseInsensitive ? destPath.toLowerCase() === normalizedSource.toLowerCase() : destPath === normalizedSource) {
    throw new ValidationError(t("backend.storage.copySourceDestinationMustDiffer"));
  }

  const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
  if (!entry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));
  if (entry.entryType === "DIRECTORY") {
    throw new BusinessError(
      t("backend.webdav.copyOfCollectionsIsNotSupportedCopyFiles"),
    );
  }
  await requireAccess(ctx.session, ctx.storageNodeId, destPath, "write");
  await assertNotRecycled(ctx.storageNodeId, destPath, "write");
  const parent = parentRelativePath(destPath);
  const staged = [parent, WEBDAV_STAGE_PREFIX + randomUUID() + ".staged"].filter(Boolean).join("/");
  let copyAccess: Awaited<ReturnType<typeof lockStorageWriteAccess>> | undefined;
  let stagedCopy = false;
  try {
    const sourceLock = await lockStorageFileOverwrite(ctx.storageNodeId, destPath, ctx.relativePath);
    let size: number;
    try {
      await assertNotRecycled(ctx.storageNodeId, ctx.relativePath);
      await assertNotRecycled(ctx.storageNodeId, destPath, "write");
      if (request.headers.get("overwrite")?.toUpperCase() === "F" &&
          (await findEntry(ctx.storageNodeId, destPath, caseInsensitive) || await statBackingObject({ storageNode: node, relativePath: destPath }))) {
        throw new BusinessError(t("backend.webdav.destinationExistsAndOverwriteIsF"), undefined, 412);
      }
      size = (await copyStorageFile(node, ctx.relativePath, staged, false)).size;
      stagedCopy = true;
    } finally { await sourceLock(); }
    validateStorageFileIndex({ storageNodeId: ctx.storageNodeId, relativePath: destPath, mimeType: entry.mimeType, size });
    copyAccess = await lockStorageWriteAccess({
      session: ctx.session,
      storageNodeId: ctx.storageNodeId,
      relativePath: destPath,
      operation: "write",
      writeBytes: size,
    });
    if (!copyAccess.allowed) {
      throw new BusinessError(storageAccessDeniedCopy(copyAccess.reason));
    }
    await assertNotRecycled(ctx.storageNodeId, destPath, "write");
    return await performWebDavCopy({ ctx, request, entry, node, destPath, staged, size });
  } finally {
    if (stagedCopy) await deleteBackingObject({ storageNode: node, relativePath: staged, isDirectory: false, tolerateMissing: true })
      .catch(error => webdavLogger.warn("Could not clean up staged COPY", { error }));
    await releaseStorageQuotaGuard(copyAccess);
  }
}

async function performWebDavCopy(input: {
  ctx: WebDavContext;
  request: Request;
  entry: { id: string; entryType: string; mimeType: string | null };
  node: Awaited<ReturnType<typeof loadNode>>;
  destPath: string;
  staged: string;
  size: number;
}): Promise<Response> {
  const { ctx, request, entry, node, destPath, staged, size: copiedSize } = input;
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const { existingDest, unindexed } = await inspectDestination(ctx, request, node, destPath, caseInsensitive);

  if (unindexed?.isDirectory) throw new ConflictError(t("backend.webdav.cannotOverwriteACollectionWithAFile"));
  // A recycled file at the destination keeps its bytes there; never copy over it.
  const recycledAtDest = existingDest ? [] : await recycledRowsAt(ctx.storageNodeId, destPath, caseInsensitive);
  await assertRecycledBytesSafe(node, recycledAtDest);

  const destName = entryName(destPath);
  const destMime = entry.mimeType || undefined;
  let stagedDestPath: string | null = null;
  let promoted = false;
  let publishedVersion: string | null = null;
  let droppedVersionOwners: string[] = [];

  try {
    if (existingDest) {
      if (existingDest.entryType === "DIRECTORY") {
        throw new ConflictError(
          t("backend.webdav.cannotOverwriteACollectionWithAFile"),
        );
      }
      await snapshotFileVersionBeforeOverwrite({
        fileEntryId: existingDest.id,
        userId: ctx.session.userId,
        reason: "UPLOAD",
        note: "WebDAV COPY overwrite",
      }).catch(() => undefined);
    }
    if (existingDest || unindexed) {
      const destParent = parentRelativePath(destPath);
      stagedDestPath = `${destParent ? `${destParent}/` : ""}${WEBDAV_STAGE_PREFIX}copy-${randomUUID()}.staged`;
      await renameBackingObject({
        storageNode: node,
        oldRelativePath: destPath,
        newRelativePath: stagedDestPath,
      });
    } else {
      const parentPath = parentRelativePath(destPath);
      if (parentPath) {
        await ensureDirectoryIndexAndBacking({
          session: ctx.session,
          node,
          storageNodeId: ctx.storageNodeId,
          relativePath: parentPath,
        });
      }
    }

    publishedVersion = await copyVersion(node, staged);
    await moveBackingObject({ storageNode: node, oldRelativePath: staged, newRelativePath: destPath });
    promoted = true;

    if (existingDest) {
      await prisma.fileEntry.update({
        where: { id: existingDest.id },
        data: {
          name: destName,
          mimeType: destMime || null,
          size: BigInt(copiedSize),
          // As the file manager's copy: the replaced bytes' checksum goes, the copy is not hashed.
          checksumSha256: null,
          entryType: "FILE",
          isDeleted: false,
        },
      });
    } else {
      // Recycle rows without bytes still hold the unique slot.
      if (recycledAtDest.length) {
        droppedVersionOwners = await versionOwnersAt(ctx.storageNodeId, destPath, undefined, caseInsensitive);
        await dropRowsAt(prisma, ctx.storageNodeId, destPath, undefined, caseInsensitive);
        await revokeSharesAt(prisma, ctx.storageNodeId, destPath, caseInsensitive);
      }
      await createFileEntry({
        storageNodeId: ctx.storageNodeId,
        name: destName,
        entryType: "FILE",
        relativePath: destPath,
        mimeType: destMime,
        size: copiedSize,
      });
    }
  } catch (error) {
    try {
      if (promoted) await rollbackPublishedCopy(node, destPath, publishedVersion);
      if (stagedDestPath) await moveBackingObject({ storageNode: node, oldRelativePath: stagedDestPath, newRelativePath: destPath });
    } catch (rollbackError) {
      webdavLogger.error("WebDAV COPY requires reconciliation", { destPath, stagedDestPath, error, rollbackError });
      throw new ConflictError(apiCopy("apiCopy.files.op.recovery", { v0: stagedDestPath ?? staged, v1: destPath, v2: apiCopy("apiCopy.files.op.changed") }));
    }
    throw error;
  }

  if (stagedDestPath) {
    await deleteBackingObject({
      storageNode: node,
      relativePath: stagedDestPath,
      isDirectory: false,
      tolerateMissing: true,
    }).catch((error) =>
      webdavLogger.warn("WebDAV COPY staged cleanup failed", {
        stagedDestPath,
        error,
      }),
    );
  }
  await purgeFileEntryVersionDirectories(ctx.storageNodeId, droppedVersionOwners);

  return new Response(null, {
    status: existingDest || unindexed ? 204 : 201,
    headers: {
      Location: buildWebDavHref(ctx.storageNodeId, destPath, false),
    },
  });
}
