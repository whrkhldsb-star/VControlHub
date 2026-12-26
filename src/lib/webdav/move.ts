import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import {
  assertNotRecycled,
  deleteBackingObject,
  getStorageDriverCapabilities,
  indexPublishedFile,
  isCaseInsensitiveStorageNode,
  lockStorageWriteAccess,
  moveBackingObject,
  moveMeasurement,
  moveSharePaths,
  purgeFileEntryVersionDirectories,
  releaseStorageQuotaGuard,
  renameBackingObject,
  snapshotFileVersionBeforeOverwrite,
  statBackingObject,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { WEBDAV_STAGE_PREFIX } from "@/lib/storage/staging-paths";
import { assertSubtreeFits, rewriteIndexedSubtree } from "@/lib/files/indexed-subtree";
import { buildWebDavHref, entryName, findEntry, loadNode, normalizeWebDavRelativePath, parentRelativePath, requireAccess, type WebDavContext } from "./handler-internals";
import {
  assertIndexedKind,
  assertRecycledBytesSafe,
  destinationRelativePath,
  dropRowsAt,
  inspectDestination,
  recycledRowsAt,
  revokeSharesAt,
  versionOwnersAt,
} from "./mutation-paths";

const webdavLogger = createLogger("webdav:handler");

async function resolveMovePaths(ctx: WebDavContext, request: Request) {
  if (!ctx.relativePath)
    throw new ValidationError(t("backend.webdav.cannotMoveCollectionRoot"));
  await requireAccess(
    ctx.session,
    ctx.storageNodeId,
    ctx.relativePath,
    "read",
  );
  await requireAccess(
    ctx.session,
    ctx.storageNodeId,
    ctx.relativePath,
    "write",
  );
  const destPath = destinationRelativePath(
    ctx.storageNodeId,
    request.headers.get("destination"),
    ctx.requestUrl,
  );
  if (!destPath)
    throw new ValidationError(t("backend.webdav.invalidDestination"));
  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const windows = caseInsensitive || (node.server?.operatingSystem === "WINDOWS" &&
    getStorageDriverCapabilities(node.driver).transport !== "filesystem");
  const sourcePath = normalizeWebDavRelativePath(ctx.relativePath, { alreadyDecoded: true });
  const source = windows ? sourcePath.toLowerCase() : sourcePath;
  const destination = windows ? destPath.toLowerCase() : destPath;
  if (source === destination || destination.startsWith(source + "/") || source.startsWith(destination + "/")) {
    throw new ValidationError(t("backend.webdav.invalidDestination"));
  }
  const admittedEntry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
  if (!admittedEntry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));
  return { node, destPath, caseInsensitive, admittedEntry };
}

export async function handleWebDavMove(
  ctx: WebDavContext,
  request: Request,
): Promise<Response> {
  const { node, destPath, caseInsensitive, admittedEntry } = await resolveMovePaths(ctx, request);
  const movedBytes = admittedEntry.size ?? BigInt(0);
  const destinationAccess = await lockStorageWriteAccess({
    session: ctx.session,
    storageNodeId: ctx.storageNodeId,
    relativePath: destPath,
    sourcePath: ctx.relativePath,
    operation: "write",
    writeBytes: movedBytes,
    largestFileBytes: movedBytes,
    movedFrom: ctx.relativePath,
    measureMove: moveMeasurement(node, admittedEntry),
  });
  if (!destinationAccess.allowed) {
    throw new BusinessError(storageAccessDeniedCopy(destinationAccess.reason));
  }
  try {
    await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "write");
    // A file or folder of that name in the recycle bin steps aside; one in a recycled folder above refuses.
    await assertNotRecycled(ctx.storageNodeId, destPath, "create", node.driver, caseInsensitive, destinationAccess.assertHeld);
    // Quota guards precede overwrite locks on every upload. Re-read the source
    // under the lock so a replacement while waiting cannot use stale admission.
    const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
    if (!entry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));
    if (entry.id !== admittedEntry.id || entry.entryType !== admittedEntry.entryType ||
        entry.size !== admittedEntry.size || entry.updatedAt?.getTime() !== admittedEntry.updatedAt?.getTime()) {
      throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
    }
    // What is allowed on the folder is allowed below it; only a path grown too long is refused there.
    if (entry.entryType === "DIRECTORY") {
      await assertSubtreeFits({ storageNodeId: ctx.storageNodeId, oldPath: entry.relativePath, newPath: destPath, caseInsensitive });
    }
    const { existingDest, unindexed, overwrite } = await inspectDestination(ctx, request, node, destPath, caseInsensitive);
    await assertIndexedKind(node, ctx.relativePath, entry.entryType);

    // Refuse before any byte moves if a recycled file still lives at (or under)
    // the destination; recycle-bin rows without bytes are dropped below.
    await assertRecycledBytesSafe(node, await recycledRowsAt(ctx.storageNodeId, destPath, caseInsensitive));
    // A file moved onto a file replaces its content, as PUT and COPY do (and as
    // an editor's atomic save means it): the destination keeps its entry — its
    // versions, the replaced content now one of them, favourites and links —
    // and the moved file's own row goes.
    const replacedFile = existingDest?.entryType === "FILE" && entry.entryType === "FILE" ? existingDest : null;
    // Anything else at the destination (a folder, or a file under a moved folder) is deleted outright,
    // versions included: that is a delete, and a client that may only write must not do it by way of Overwrite.
    if ((existingDest && !replacedFile) || unindexed?.isDirectory) {
      await requireAccess(ctx.session, ctx.storageNodeId, destPath, "delete");
    }
    if (replacedFile) {
      await snapshotFileVersionBeforeOverwrite({
        fileEntryId: replacedFile.id,
        userId: ctx.session.userId,
        reason: "UPLOAD",
        note: "WebDAV MOVE overwrite",
      }).catch(() => undefined);
    }
    // Listed before anything changes; the blobs go once the rows have.
    const droppedVersionOwners = [
      ...(await versionOwnersAt(ctx.storageNodeId, destPath, replacedFile?.id, caseInsensitive)),
      ...(replacedFile ? [entry.id] : []),
    ];
    const destParent = parentRelativePath(destPath);
    const stagedDestPath = existingDest || unindexed
      ? `${destParent ? `${destParent}/` : ""}${WEBDAV_STAGE_PREFIX}${randomUUID()}.staged`
      : null;
    const recoveryPaths = { storageNodeId: ctx.storageNodeId, sourcePath: ctx.relativePath, destPath, stagedDestPath };
    async function restore(from: string, to: string) {
      if (await statBackingObject({ storageNode: node, relativePath: to })) {
        throw new ConflictError(t("backend.storage.pathAlreadyExists", { path: to }));
      }
      await moveBackingObject({ storageNode: node, oldRelativePath: from, newRelativePath: to });
    }
    async function rollback(error: unknown, moved: boolean) {
      try {
        if (moved) await restore(destPath, ctx.relativePath);
        if (stagedDestPath) await restore(stagedDestPath, destPath);
      } catch (rollbackError) {
        webdavLogger.error("WebDAV MOVE rollback failed", { ...recoveryPaths, error, rollbackError });
      }
    }

    await destinationAccess.verifyMove?.();
    if (stagedDestPath) {
      try {
        await renameBackingObject({ storageNode: node, oldRelativePath: destPath, newRelativePath: stagedDestPath });
      } catch (error) {
        // A remote server may commit the rename before its reply is lost.
        webdavLogger.error("WebDAV MOVE could not confirm destination staging", { ...recoveryPaths, error });
        throw error;
      }
    }

    try {
      const publish = overwrite ? renameBackingObject : moveBackingObject;
      await publish({
        storageNode: node,
        oldRelativePath: ctx.relativePath,
        newRelativePath: destPath,
      });
    } catch (error) {
      if (stagedDestPath) await rollback(error, false);
      throw error;
    }

    // update index for entry + descendants
    try {
      await prisma.$transaction(async (tx) => {
        // Whatever held the destination goes first: it holds the unique
        // (storageNodeId, relativePath) slot the moved entry takes.
        await dropRowsAt(tx, ctx.storageNodeId, destPath, replacedFile?.id, caseInsensitive);
        if (replacedFile) {
          await tx.fileEntry.delete({ where: { id: entry.id } });
          // The kept row describes the moved file from now on, its checksum with the version it belongs to included.
          await indexPublishedFile(tx, {
            storageNodeId: ctx.storageNodeId, relativePath: destPath, occupant: { id: replacedFile.id }, size: entry.size, mimeType: entry.mimeType,
            content: entry.checksumSha256 ? { checksum: entry.checksumSha256, version: entry.storageVersion } : "unhashed",
          });
        } else {
          // Links to a replaced resource must not serve what moves in.
          await revokeSharesAt(tx, ctx.storageNodeId, destPath, caseInsensitive);
          await tx.fileEntry.update({
            where: { id: entry.id },
            data: { relativePath: destPath, name: entryName(destPath) },
          });
        }
        // Shares follow the moved entry, as they do in the file manager.
        await moveSharePaths(tx, {
          storageNodeId: ctx.storageNodeId,
          oldPath: entry.relativePath,
          newPath: destPath,
          isDirectory: entry.entryType === "DIRECTORY",
          caseInsensitive,
        });
        if (entry.entryType !== "DIRECTORY") return;
        // One statement for the whole subtree, recycle-bin rows included: their bytes moved with the directory.
        await rewriteIndexedSubtree(tx, { storageNodeId: ctx.storageNodeId, oldPath: entry.relativePath, newPath: destPath, caseInsensitive });
      });
    } catch (databaseError) {
      await rollback(databaseError, true);
      throw databaseError;
    }
    if (stagedDestPath) {
      await deleteBackingObject({
        storageNode: node,
        relativePath: stagedDestPath,
        isDirectory: existingDest?.entryType === "DIRECTORY" || Boolean(unindexed?.isDirectory),
        tolerateMissing: true,
      }).catch((error) =>
        webdavLogger.warn("WebDAV MOVE staged cleanup failed", {
          stagedDestPath,
          error,
        }),
      );
    }
    await purgeFileEntryVersionDirectories(ctx.storageNodeId, droppedVersionOwners);

    return new Response(null, {
      status: existingDest || unindexed ? 204 : 201,
      headers: {
        Location: buildWebDavHref(
          ctx.storageNodeId,
          destPath,
          entry.entryType === "DIRECTORY",
        ),
      },
    });
  } finally {
    await releaseStorageQuotaGuard(destinationAccess);
  }
}
