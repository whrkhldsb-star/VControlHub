"use server";

import { requirePermission } from "@/lib/auth/authorization";
import { storagePermissionDenied } from "../storage/actions-helpers";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
import { withServerActionLocale } from "@/lib/i18n/server-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { normalizeStorageTargetDirectory } from "@/lib/storage/path-utils";
import { getReadableStorageScope, readableStoragePath } from "@/lib/storage/readable-scope";
import { indexStorageNodes, indexStorageTree, type RecursiveIndexLimits, type RecursiveIndexStopReason } from "@/lib/storage/recursive-index";
import { listStorageNodes } from "@/lib/storage/service-nodes";

/**
 * Index a folder and its subfolders on demand (S3-P1-6): the trigger behind "search / media / shared folder
 * does not show a file I know is there". Runs the same bounded walk as the media scan; one at a time per
 * customer, since each run lists the storage itself.
 */

/** A folder re-index asked for from the page: shorter than the media scan's, so the button answers. */
const REINDEX_ACTION_LIMITS: RecursiveIndexLimits = { maxDirectories: 1_000, maxDepth: 16, maxDurationMs: 45_000 };

export type ReindexFolderResult =
  | {
      ok: true;
      directories: number;
      created: number;
      updated: number;
      deleted: number;
      /** Part of the tree was not listed: a limit was reached or a folder failed. The index may be incomplete. */
      partial: boolean;
      reasons: RecursiveIndexStopReason[];
      errorCount: number;
      /** The first failure, for the notice. */
      firstError?: string;
    }
  | { ok: false; error: string };

export async function reindexFolderAction(input: { nodeId?: string; path?: string }): Promise<ReindexFolderResult> {
  return withServerActionLocale(() => reindexFolderActionImpl(input));
}

async function reindexFolderActionImpl(input: { nodeId?: string; path?: string }): Promise<ReindexFolderResult> {
  // Listing a folder in the file manager indexes it with this permission; this is the same, further down.
  const session = await requirePermission("storage:read").catch(storagePermissionDenied);
  if ("error" in session) return { ok: false, error: session.error };
  const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
  // The page may hand over "/photos/2025": a leading slash is how it writes a path, not a way out of the root.
  const directory = normalizeStorageTargetDirectory((typeof input?.path === "string" ? input.path : "").replace(/^\/+/, ""));
  if (!directory.ok) return { ok: false, error: directory.reason };
  // A path means nothing without the node it is on.
  if (directory.path && !nodeId) return { ok: false, error: apiCopy("apiCopy.storage.node.not.found.3b3ec488") };

  const page = (after?: string) => listStorageNodes(session, "read", { compact: true, id: nodeId || undefined, after });
  const [nodes, readable] = await Promise.all([page(), getReadableStorageScope(session)]);
  const targets = nodeId ? nodes.filter((node) => node.id === nodeId && readableStoragePath(readable, node.id, "", true)) : nodes;
  if (nodeId && targets.length === 0) return { ok: false, error: apiCopy("apiCopy.storage.node.not.found.3b3ec488") };
  if (nodeId && !readableStoragePath(readable, nodeId, directory.path, true)) {
    return { ok: false, error: apiCopy("apiCopy.directory.not.found.33df1f77") };
  }

  const release = await tryAcquireAdvisoryLock("storage-reindex", session.currentTeamId ?? "platform");
  if (!release) return { ok: false, error: apiCopy("apiCopy.files.op.busy") };
  try {
    const result = nodeId
      ? await indexStorageTree({ node: targets[0]!, relativePath: directory.path, session, readable, limits: REINDEX_ACTION_LIMITS })
      : await indexStorageNodes({ nodes: targets, nextNodes: page, session, readable, limits: REINDEX_ACTION_LIMITS });
    return {
      ok: true,
      directories: result.directories,
      created: result.created,
      updated: result.updated,
      deleted: result.deleted,
      partial: result.partial,
      reasons: result.reasons,
      errorCount: result.errorCount,
      ...(result.errors[0] ? { firstError: result.errors[0] } : {}),
    };
  } catch (error) {
    return { ok: false, error: getErrorMessage(error, apiCopy("apiCopy.operation.failed.4e1af7c7")) };
  } finally {
    await release();
  }
}
