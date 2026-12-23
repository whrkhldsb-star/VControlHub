import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { executeDeleteFile } from "@/lib/files/delete-operation";
import { joinRecentDeletesBelow } from "@/lib/files/folder-delete-batch";
import { createLogger } from "@/lib/logging";
import {
  assertNotRecycled,
  getStorageDriverCapabilities,
  isCaseInsensitiveStorageNode,
  statBackingObject,
} from "@/lib/storage";
import { findEntry, loadNode, requireAccess, type WebDavContext } from "./handler-internals";
import { openRepresentation, putConditionsPass } from "./representation";

/**
 * WebDAV DELETE puts the entry in the recycle bin, as a delete in the file manager does, and through the same
 * operation: the index rows are marked, the entry's share links revoked, the bytes stay. A mounted drive, an rclone
 * sync or a client's delete can then be undone until the bin is purged, and the bytes count towards the space
 * until then. A client may write the same name again at once: the recycled object steps aside for it. A client
 * deletes a folder file by file and then the folder: what it deleted below the folder just before joins the
 * folder's batch, so the bin shows the folder once and restoring it brings everything back.
 */
export async function handleWebDavDelete(
  ctx: WebDavContext, headers = new Headers(),
): Promise<Response> {
  if (!ctx.relativePath) {
    throw new ValidationError(t("backend.webdav.cannotDeleteCollectionRoot"));
  }
  await requireAccess(ctx.session, ctx.storageNodeId, ctx.relativePath, "delete");
  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  // Already in the recycle bin, or below a folder that is: as gone as any other missing resource.
  await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "read", node.driver, caseInsensitive);
  const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
  if (!entry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));

  const conditional = headers.has("if-match") || headers.has("if-none-match");
  let preconditionFailed = false;
  const form = new FormData();
  form.set("fileEntryId", entry.id);
  const result = await executeDeleteFile(ctx.session, form, undefined, {
    // Checked under the delete's path locks, so the revision the client saw is the one that goes to the bin.
    beforeDelete: conditional ? async () => {
      if (await conditionsPass(ctx, node, headers)) return;
      preconditionFailed = true;
      throw new BusinessError(apiCopy("apiCopy.files.op.changed"), undefined, 412);
    } : undefined,
  });
  if (preconditionFailed) return new Response(null, { status: 412 });
  if (result.error) throw new ConflictError(result.error);
  if (entry.entryType === "DIRECTORY") {
    // The folder is in the bin by now: what only tidies the bin's list must not answer that delete with an error.
    await joinRecentDeletesBelow({ storageNodeId: ctx.storageNodeId, folderEntryId: entry.id, userId: ctx.session.userId, caseInsensitive })
      .catch((error: unknown) => createLogger("webdav:delete").warn("A deleted folder's earlier deletes stay entries of their own", { storageNodeId: ctx.storageNodeId, fileEntryId: entry.id, error }));
  }
  return new Response(null, { status: 204 });
}

async function conditionsPass(ctx: WebDavContext, node: Awaited<ReturnType<typeof loadNode>>, headers: Headers) {
  const physical = await statBackingObject({ storageNode: node, relativePath: ctx.relativePath });
  const opened = physical && !physical.isDirectory
    ? await openRepresentation(node, ctx.relativePath, {
        metadataOnly: getStorageDriverCapabilities(node.driver).versionStrength === "weak-stat",
        actorId: ctx.session.userId, teamId: ctx.session.currentTeamId,
      })
    : null;
  try {
    return putConditionsPass(headers, Boolean(physical), opened?.etag ?? null);
  } finally {
    await opened?.close();
  }
}
