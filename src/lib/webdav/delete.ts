import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { getStorageDriver, getStorageDriverCapabilities, type StorageDriver } from "@/lib/storage/drivers";
import { lockStorageFileOverwrite } from "@/lib/storage/file-overwrite-lock";
import { purgeFileEntryVersionDirectories } from "@/lib/storage/file-versions";
import {
  deleteBackingObject,
  moveBackingObject,
  renameBackingObject,
  statBackingObject,
} from "@/lib/storage/fs-backend";
import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { WEBDAV_STAGE_PREFIX } from "@/lib/storage/staging-paths";
import { WebDavHttpError } from "@/lib/storage/webdav-client";
import { findEntry, loadNode, parentRelativePath, requireAccess, type WebDavContext } from "./handler-internals";
import { revokeSharesAt, versionOwnersAt } from "./mutation-paths";
import { openRepresentation, putConditionsPass } from "./representation";

const webdavLogger = createLogger("webdav:handler");

export async function handleWebDavDelete(
  ctx: WebDavContext, headers = new Headers(),
): Promise<Response> {
  if (!ctx.relativePath) {
    throw new ValidationError(t("backend.webdav.cannotDeleteCollectionRoot"));
  }
  await requireAccess(
    ctx.session,
    ctx.storageNodeId,
    ctx.relativePath,
    "delete",
  );
  const release = await lockStorageFileOverwrite(ctx.storageNodeId, ctx.relativePath);
  try {
    return await deleteLockedWebDavEntry(ctx, headers);
  } finally {
    await release();
  }
}

async function deleteLockedWebDavEntry(ctx: WebDavContext, headers: Headers): Promise<Response> {
  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "write", node.driver, caseInsensitive);
  const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
  const conditional = headers.has("if-match") || headers.has("if-none-match");
  let expected: string | undefined;
  let renameIdentity: string | undefined;
  let driver: StorageDriver | undefined;
  if (conditional) {
    const capabilities = getStorageDriverCapabilities(node.driver);
    const physical = await statBackingObject({ storageNode: node, relativePath: ctx.relativePath });
    const opened = physical && !physical.isDirectory
      ? await openRepresentation(node, ctx.relativePath, { metadataOnly: capabilities.versionStrength === "weak-stat", actorId: ctx.session.userId, teamId: ctx.session.currentTeamId })
      : null;
    try {
      if (!putConditionsPass(headers, Boolean(physical), opened?.etag ?? null)) return new Response(null, { status: 412 });
      if (!physical) throw new NotFoundError(t("backend.webdav.resourceNotFound"));
      if (opened && capabilities.conditionalRename === "source-etag" && !opened.backingVersion) return new Response(null, { status: 412 });
      expected = opened?.backingVersion ?? opened?.etag;
      if (expected && capabilities.conditionalRename !== "verify-staged-version") {
        driver = getStorageDriver(node);
        renameIdentity = await driver.renameIdentity?.(entry?.relativePath ?? ctx.relativePath, expected);
      }
    } finally { await opened?.close(); }
  }
  if (!entry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));

  const destParent = parentRelativePath(entry.relativePath);
  const stagedPath = `${destParent ? `${destParent}/` : ""}${WEBDAV_STAGE_PREFIX}delete-${randomUUID()}.staged`;

  const withVersions = await versionOwnersAt(ctx.storageNodeId, entry.relativePath, undefined, caseInsensitive);

  // Stage the whole tree away from the live path first so a later index failure
  // can restore the original bytes instead of leaving unindexed orphans.
  if (driver?.renameIfVersion && expected) {
    try { await driver.renameIfVersion(entry.relativePath, stagedPath, expected); }
    catch (error) {
      if (error instanceof WebDavHttpError && error.status === 412) return new Response(null, { status: 412 });
      throw error;
    }
  } else {
    await renameBackingObject({ storageNode: node, oldRelativePath: entry.relativePath, newRelativePath: stagedPath });
  }

  // WebDAV DELETE is permanent, as clients present it ("permanently delete"),
  // and its bytes are removed below. Its rows used to go to the recycle bin
  // with a batch id, where they could never be restored (the bytes were gone)
  // — and a folder's earlier recycle-bin files lost their bytes too. Like the
  // file manager's permanent delete, the subtree's rows (recycle-bin ones
  // included) and their version history go with it.
  try {
    // Verify the object actually staged. A rename preserves the local inode and SFTP snapshot bytes.
    if (driver?.renameIdentity && renameIdentity) {
      if (await driver.renameIdentity(stagedPath) !== renameIdentity) throw new BusinessError(apiCopy("apiCopy.files.op.changed"), undefined, 412);
    } else if (expected && !driver?.renameIfVersion) {
      const staged = await openRepresentation(node, stagedPath);
      try {
        if ((staged.backingVersion ?? staged.etag) !== expected) throw new BusinessError(apiCopy("apiCopy.files.op.changed"), undefined, 412);
      } finally { await staged.close(); }
    }
    await prisma.$transaction(async (tx) => {
      const where = { storageNodeId: ctx.storageNodeId, relativePath: entry.relativePath, isDeleted: false,
        id: entry.id, updatedAt: entry.updatedAt };
      const { count } = await tx.fileEntry.deleteMany({ where });
      if (count !== 1) throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
      if (entry.entryType === "DIRECTORY") {
        await tx.fileEntry.deleteMany({
          where: {
            storageNodeId: ctx.storageNodeId,
            relativePath: { startsWith: escapeLikeLiteral(`${entry.relativePath}/`), ...(caseInsensitive ? { mode: "insensitive" as const } : {}) },
          },
        });
      }
      await revokeSharesAt(tx, ctx.storageNodeId, entry.relativePath, caseInsensitive);
    });
  } catch (databaseError) {
    try {
      if (await statBackingObject({ storageNode: node, relativePath: entry.relativePath })) {
        throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
      }
      await moveBackingObject({ storageNode: node, oldRelativePath: stagedPath, newRelativePath: entry.relativePath });
    } catch (rollbackError) {
      webdavLogger.error("WebDAV DELETE rollback failed", { databaseError, rollbackError, stagedPath });
    }
    throw databaseError;
  }

  await deleteBackingObject({
    storageNode: node,
    relativePath: stagedPath,
    isDirectory: entry.entryType === "DIRECTORY",
    tolerateMissing: true,
  }).catch((error) => {
    webdavLogger.warn("WebDAV DELETE staged cleanup failed", {
      stagedPath,
      error,
    });
  });
  // Only once the rows are gone: a failed transaction above put the bytes back
  // and must find their history intact.
  await purgeFileEntryVersionDirectories(ctx.storageNodeId, withVersions);

  return new Response(null, { status: 204 });
}
