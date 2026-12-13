import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { apiError } from "@/lib/http/api-error";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { normalizeStorageTargetDirectory } from "@/lib/storage/path-utils";
import { getReadableStorageScope, readableStoragePath } from "@/lib/storage/readable-scope";
import { indexStorageNodes, indexStorageTree, type RecursiveIndexLimits } from "@/lib/storage/recursive-index";
import { listStorageNodes } from "@/lib/storage/service-nodes";
import { jsonResponse } from "@/lib/http/json-response";

/**
 * Index a folder and its subfolders on demand: the trigger behind "search / media / shared folder
 * does not show a file I know is there". Runs the same bounded walk as the media scan; one at a time per
 * customer, since each run lists the storage itself.
 */

/** A folder re-index asked for from the page: shorter than the media scan's, so the button answers. */
const REINDEX_LIMITS: RecursiveIndexLimits = { maxDirectories: 1_000, maxDepth: 16, maxDurationMs: 45_000 };
const logger = createLogger("storage-reindex");

const scope = z.object({ nodeId: z.string().trim().max(128).optional(), path: z.string().default("") });

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "storage:read",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: scope,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body: { nodeId, path } }) => {
    // The page may hand over "/photos/2025": a leading slash is how it writes a path, not a way out of the root.
    const directory = normalizeStorageTargetDirectory(path.replace(/^\/+/, ""));
    if (!directory.ok) return apiError(400, directory.reason, "VALIDATION_FAILED");
    // A path means nothing without the node it is on.
    if (directory.path && !nodeId) return apiError(404, apiCopy("apiCopy.storage.node.not.found.3b3ec488"), "NOT_FOUND");

    const page = (after?: string) => listStorageNodes(session, "read", { compact: true, id: nodeId || undefined, after });
    const [nodes, readable] = await Promise.all([page(), getReadableStorageScope(session)]);
    const targets = nodeId ? nodes.filter((node) => node.id === nodeId && readableStoragePath(readable, node.id, "", true)) : nodes;
    if (nodeId && targets.length === 0) return apiError(404, apiCopy("apiCopy.storage.node.not.found.3b3ec488"), "NOT_FOUND");
    if (nodeId && !readableStoragePath(readable, nodeId, directory.path, true)) {
      return apiError(404, apiCopy("apiCopy.directory.not.found.33df1f77"), "NOT_FOUND");
    }

    const release = await tryAcquireAdvisoryLock("storage-reindex", session.currentTeamId ?? "platform");
    if (!release) return apiError(409, apiCopy("apiCopy.files.op.busy"), "CONFLICT");
    try {
      const result = nodeId
        ? await indexStorageTree({ node: targets[0]!, relativePath: directory.path, session, readable, limits: REINDEX_LIMITS })
        : await indexStorageNodes({ nodes: targets, nextNodes: page, session, readable, limits: REINDEX_LIMITS });
      return jsonResponse({
        ok: true,
        directories: result.directories,
        created: result.created,
        updated: result.updated,
        deleted: result.deleted,
        partial: result.partial,
        reasons: result.reasons,
        errorCount: result.errorCount,
        ...(result.errorCount ? { firstError: apiCopy("apiCopy.failed.to.read.storage.node.c8b339ff") } : {}),
      });
    } catch (error) {
      logger.error("Storage reindex failed", { nodeId, error: error instanceof Error ? error.message : String(error) });
      return apiError(500, apiCopy("apiCopy.failed.to.read.storage.node.c8b339ff"), "INTERNAL_ERROR");
    } finally {
      await release();
    }
  });
}
