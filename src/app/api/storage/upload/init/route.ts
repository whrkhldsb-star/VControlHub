import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * POST /api/storage/upload/init — open a chunked upload session for ordinary
 * file-manager uploads (any MIME, requires storageNodeId + relativePath).
 *
 * Reuses MediaUploadSession + chunk endpoints; finalize via
 * POST /api/storage/upload/[id]/complete.
 */
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { initStorageUploadSchema } from "@/lib/upload/schema";
import { MediaUploadError } from "@/lib/storage/upload-types";
import { initStorageFileUpload } from "@/lib/storage/resumable-upload";
import { auditUserAction } from "@/lib/auth/audit-log";
import { ValidationError } from "@/lib/errors";
import { normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: initStorageUploadSchema.extend({ refuseExisting: z.boolean().optional() }),
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.initialize.storage.upload.session.7033f934"),
    },
    async ({ session, body }) => {
      const normalized = normalizeStorageRelativePath(body.relativePath);
      if (normalized.ok !== true) {
        throw new ValidationError(normalized.reason);
      }
      const relativePath = normalized.path;

      try {
        const view = await initStorageFileUpload({
          userId: session.userId,
          filename: body.filename,
          mimeType: body.mimeType || "application/octet-stream",
          totalSize: body.totalSize,
          session,
          ...(body.chunkSize !== undefined ? { chunkSize: body.chunkSize } : {}),
          storageNodeId: body.storageNodeId,
          relativePath,
          refuseExisting: body.refuseExisting,
        });
        await auditUserAction(
          session.userId,
          "storage.upload.init",
          {
            sessionId: view.id,
            filename: view.filename,
            mimeType: view.mimeType,
            totalSize: view.totalSize,
            storageNodeId: body.storageNodeId,
            relativePath,
          },
          "INFO",
          session.currentTeamId,
        );
        return jsonResponse({ session: view }, { status: 201 });
      } catch (err) {
        if (err instanceof MediaUploadError) {
          throw new ValidationError(err.message, { code: err.code });
        }
        throw err;
      }
    },
  );
}
