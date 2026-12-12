import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { moveSharePaths } from "@/lib/share-link/follow-path";
import {
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  lockStorageWriteAccess,
  releaseStorageQuotaGuard,
} from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { getStorageDriverCapabilities } from "@/lib/storage/drivers";
import { purgeFileEntryVersionDirectories, snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import {
  deleteBackingObject,
  moveBackingObject,
  renameBackingObject,
  statBackingObject,
} from "@/lib/storage/fs-backend";
import { moveMeasurement } from "@/lib/storage/move-capacity";
import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { WEBDAV_STAGE_PREFIX } from "@/lib/storage/staging-paths";
import {
  buildWebDavHref,
  entryName,
  escapeLikePrefix,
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

export async function handleWebDavMove(
  ctx: WebDavContext,
  request: Request,
): Promise<Response> {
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
    await assertNotRecycled(ctx.storageNodeId, destPath, "write");
    // Quota guards precede overwrite locks on every upload. Re-read the source
    // under the lock so a replacement while waiting cannot use stale admission.
    const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
    if (!entry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));
    if (entry.id !== admittedEntry.id || entry.entryType !== admittedEntry.entryType ||
        entry.size !== admittedEntry.size || entry.updatedAt?.getTime() !== admittedEntry.updatedAt?.getTime()) {
      throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
    }
    if (entry.entryType === "DIRECTORY") {
      const descendants = await prisma.fileEntry.findMany({
        where: {
          storageNodeId: ctx.storageNodeId,
          relativePath: {
            startsWith: escapeLikeLiteral(`${entry.relativePath}/`),
            ...(caseInsensitive ? { mode: "insensitive" as const } : {}),
          },
        },
        select: { relativePath: true },
        take: 10_001,
      });
      if (descendants.length > 10_000) {
        throw new BusinessError(t("backend.storageHardening.files.tooManyChildren"));
      }
      if (descendants.length > 0) {
        const sourceTargets = descendants.map((child) => ({
          storageNodeId: ctx.storageNodeId,
          relativePath: child.relativePath,
        }));
        const destTargets = descendants.map((child) => ({
          storageNodeId: ctx.storageNodeId,
          relativePath: destPath + child.relativePath.slice(entry.relativePath.length),
        }));
        const capabilities = await getStorageAccessCapabilities({
          session: ctx.session,
          targets: [...sourceTargets, ...destTargets],
        });
        for (const target of sourceTargets) {
          const key = getStorageAccessCapabilityKey(target);
          const cap = key ? capabilities.get(key) : undefined;
          if (!cap || cap.canRead !== true || cap.canWrite !== true) {
            throw new ForbiddenError(storageAccessDeniedCopy("no_access"));
          }
        }
        for (const target of destTargets) {
          const key = getStorageAccessCapabilityKey(target);
          if (!key || capabilities.get(key)?.canWrite !== true) {
            throw new ForbiddenError(storageAccessDeniedCopy("no_access"));
          }
        }
      }
    }
    const { existingDest, unindexed, overwrite } = await inspectDestination(ctx, request, node, destPath, caseInsensitive);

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
    const oldPrefix = entry.relativePath;
    const newPrefix = destPath;
    try {
      await prisma.$transaction(async (tx) => {
        // Whatever held the destination goes first: it holds the unique
        // (storageNodeId, relativePath) slot the moved entry takes.
        await dropRowsAt(tx, ctx.storageNodeId, destPath, replacedFile?.id, caseInsensitive);
        if (replacedFile) {
          await tx.fileEntry.delete({ where: { id: entry.id } });
          await tx.fileEntry.update({
            where: { id: replacedFile.id },
            // The kept row describes the moved file from now on, checksum included.
            data: { mimeType: entry.mimeType, size: entry.size, checksumSha256: entry.checksumSha256 },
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
        // Rewrite every descendant's path (and its basename) in ONE statement.
        // The previous per-row loop issued one UPDATE round-trip per child while
        // holding the transaction — a directory with thousands of entries kept
        // the index locked for the whole walk. The root row is updated first so
        // the unique constraint reserves the target prefix before descendants.
        // The prefix length is counted by PostgreSQL (code points): JavaScript's
        // UTF-16 length counts an emoji twice and cut a character off every
        // descendant. The ::text cast keeps substring's integer form (an
        // untyped parameter picked the regex form, which returned NULL).
        // The new prefix is concatenated as it is; regexp_replace only strips the directories off the result, so
        // nothing in the prefix is read as a pattern or a replacement (and storage paths refuse "\" anyway).
        await tx.$executeRaw`
          UPDATE file_entries
          SET "relativePath" = ${newPrefix} || substring("relativePath" from length(${oldPrefix}::text) + 1),
              "name" = regexp_replace(
                ${newPrefix} || substring("relativePath" from length(${oldPrefix}::text) + 1),
                '^.*/', ''
              ),
              "updatedAt" = (now() AT TIME ZONE 'UTC')
          WHERE "storageNodeId" = ${ctx.storageNodeId}
            AND ${caseInsensitive
              ? Prisma.sql`lower("relativePath") LIKE ${`${escapeLikePrefix(`${oldPrefix.toLowerCase()}/`)}%`} ESCAPE '\\'`
              : Prisma.sql`"relativePath" LIKE ${`${escapeLikePrefix(`${oldPrefix}/`)}%`} ESCAPE '\\'`}
        `;
        // Recycle-bin descendants included: their bytes moved with the directory.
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
