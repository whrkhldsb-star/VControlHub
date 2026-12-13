import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET / DELETE /api/images/upload/[id] — query or cancel a
 * chunked upload session.
 *
 * GET   → { session: MediaUploadSessionView } — used by client to resume
 *         after disconnect.
 * DELETE → { session: MediaUploadSessionView } — cancels the session and
 *         cleans up any chunks on disk.
 *
 * Permission: storage:write (session-based, owner-scoped via service).
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { IMAGE_UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { getMediaUploadSession } from "@/lib/upload/service";
import { cancelMediaUploadSession } from "@/lib/storage/upload-session";
import { MediaUploadError } from "@/lib/storage/upload-types";
import { auditUserAction } from "@/lib/auth/audit-log";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params;
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      rateLimit: IMAGE_UPLOAD_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.query.upload.session.1a09e395"),
    },
    async ({ session }) => {
      const view = await getMediaUploadSession(
        sessionId,
        session.userId,
        session.currentTeamId ?? null,
        seesAllCustomers(session),
      );
      if (!view) {
        throw new NotFoundError(apiCopy("apiCopy.upload.session.not.found.84c8bec0", { v0: String(sessionId) }));
      }
      return jsonResponse({ session: view });
    },
  );
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params;
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      rateLimit: IMAGE_UPLOAD_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.cancel.upload.session.5d0932f1"),
    },
    async ({ session }) => {
      try {
        const view = await cancelMediaUploadSession(
          sessionId,
          session.userId,
          session.currentTeamId ?? null,
          seesAllCustomers(session),
        );
        await auditUserAction(
          session.userId,
          "media.upload.cancel",
          { sessionId, status: view.status },
          "INFO",
          session.currentTeamId,
        );
        return jsonResponse({ session: view });
      } catch (err) {
        if (err instanceof MediaUploadError) {
          if (err.code === "session_not_found") {
            throw new NotFoundError(err.message);
          }
          throw new ValidationError(err.message, { code: err.code });
        }
        throw err;
      }
    },
  );
}
