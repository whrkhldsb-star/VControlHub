import { storageDirectoryListing } from "@/lib/storage/drivers/capabilities";

import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { enqueueJob } from "@/lib/job/service";
import { sftpJobScope } from "@/lib/storage/sftp-job-scope";
import { SFTP_SYNC_JOB_TYPE } from "@/lib/storage/sftp-sync-job";

import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { auditUserAction } from "@/lib/auth/audit-log";
import {
  getSftpSyncNode,
  syncSftpDirectoryEntries,
} from "@/lib/storage/sftp-sync";
import {
  normalizeRemotePath,
  normalizeRemoteRelativePath,
  toClientStorageError,
} from "@/lib/storage/remote-path";
import {
  sftpSyncBodySchema,
  sftpWaitQuerySchema,
} from "@/lib/storage/schema";
import { getErrorMessage } from "@/lib/http/error-message";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

// `sftpSyncSchema` and the inline `wait` query schema have been migrated
// to the shared boundary in `src/lib/storage/schema.ts`. Behaviour is
// identical to the previous inline version.
const sftpSyncSchema = sftpSyncBodySchema;

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    { permission: "storage:write", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: sftpSyncSchema },
    async ({ session, body }) => {
      const {
        nodeId,
        remotePath,
        recursive = false,
        maxDepth = 1,
      } = body;

      const node = await getSftpSyncNode(nodeId, session);
      if (!node) {
        throw new NotFoundError(t("api.storage.localEntryNotFound", locale));
      }
      if (storageDirectoryListing(node.driver) !== "sftp") {
        return jsonResponse(
          { error: t("api.storage.sftp.notSftpNode", locale) },
          { status: 400 },
        );
      }

      // Normalize once so ACL grants, sync work, and job payload all share the same relative path
      // (raw body may include leading slashes / redundant segments that diverge from grant matching).
      let normalizedRelativePath: string;
      try {
        normalizeRemotePath(node.basePath, remotePath);
        normalizedRelativePath = normalizeRemoteRelativePath(remotePath);
      } catch (error) {
        return jsonResponse(
          toClientStorageError(
            error instanceof ValidationError ? error.message : apiCopy("apiCopy.requested.path.exceeds.storage.node.root.directory.d786fee2"),
          ),
          { status: 400 },
        );
      }

      const accessDecision = await assertStorageAccess({
        session,
        storageNodeId: node.id,
        relativePath: normalizedRelativePath,
        operation: "write",
      });
      if (!accessDecision.allowed) {
        return jsonResponse(
          { error: storageAccessDeniedCopy(accessDecision.reason, locale) },
          { status: 403 },
        );
      }

      const { wait } = parseSearchParams(request, sftpWaitQuerySchema);
      const waitForCompletion = wait;
      if (waitForCompletion) {
        try {
          const result = await syncSftpDirectoryEntries({
            node,
            remotePath: normalizedRelativePath,
            recursive,
            maxDepth,
          });
          const status = result.errors.length === 0 ? 200 : result.synced > 0 || result.created > 0 || result.updated > 0 || result.deleted > 0 ? 207 : 504;
          return jsonResponse({
            success: result.errors.length === 0,
            ...result,
          }, { status });
        } catch (error) {
          return jsonResponse(
            { error: getErrorMessage(error, t("api.storage.sftp.syncFailed", locale)) },
            { status: 400 },
          );
        }
      }

      const job = await enqueueJob({
        type: SFTP_SYNC_JOB_TYPE,
        title: `SFTP Sync: ${node.name}`,
        payload: {
          nodeId,
          remotePath: normalizedRelativePath,
          recursive,
          maxDepth,
          ...sftpJobScope(session, [node]),
        },
        createdBy: session.userId,
        teamId: session.currentTeamId ?? node.teamId ?? null,
        targetStorageNodeId: nodeId,
        maxAttempts: 3,
      });
      await auditUserAction(session.userId, "storage.sftp-sync", { nodeId, remotePath: normalizedRelativePath || null }, undefined, session.currentTeamId);
      return jsonResponse({
        success: true,
        queued: true,
        jobId: job.id,
        taskId: `job:${job.id}`,
        status: job.status,
        message: t("api.storage.sftp.queued", locale),
      }, { status: 202 });
    },
  );
}
