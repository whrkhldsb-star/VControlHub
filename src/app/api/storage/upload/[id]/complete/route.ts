import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * POST /api/storage/upload/[id]/complete — finalize a storage file
 * chunked upload session into LOCAL/SFTP storage + FileEntry index.
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { auditUserAction } from "@/lib/auth/audit-log";
import { completeStorageFileUpload } from "@/lib/storage/resumable-upload";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params;
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.complete.storage.upload.session.6b48ebf4"),
    },
    async ({ session }) => {
      const result = await completeStorageFileUpload({
        sessionId,
        session,
      });

      await auditUserAction(
        session.userId,
        "storage.upload.complete",
        {
          sessionId,
          storageNodeId: result.storageNodeId,
          relativePath: result.relativePath,
          size: result.size,
        },
        "INFO",
        session.currentTeamId,
      );

      return jsonResponse({
        session: result.session,
        relativePath: result.relativePath,
        size: result.size,
        storageNodeId: result.storageNodeId,
      });
    },
  );
}
