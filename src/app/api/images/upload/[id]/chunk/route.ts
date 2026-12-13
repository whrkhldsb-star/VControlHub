import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * PUT /api/images/upload/[id]/chunk — append a single chunk.
 *
 * URL params: id = MediaUploadSession.id
 * Query: ?index=N&size=N (zod-validated via appendMediaChunkSchema)
 * Body: raw bytes. NOT JSON.
 *
 * Returns: { session: MediaUploadSessionView }
 * Permission: storage:write (session-based, owner-scoped via service).
 *
 * Rate limit: UPLOAD_CHUNK_LIMIT (240 req/min) — chunks are higher
 * frequency than init/complete, but we still want throttling.
 *
 * NOTE: withApiRoute's bodySchema option only handles JSON. We stream the
 * request with a hard bound after the query schema validates index+size.
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { UPLOAD_CHUNK_LIMIT } from "@/lib/http/rate-limit-presets";
import { appendMediaChunkSchema } from "@/lib/upload/schema";
import { appendMediaUploadChunk } from "@/lib/upload/service";
import { MediaUploadError } from "@/lib/storage/upload-types";
import { ValidationError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import {
  readRequestBodyBuffer,
  RequestBodyTooLargeError,
} from "@/lib/http/request-body";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params;
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      rateLimit: UPLOAD_CHUNK_LIMIT,
      querySchema: appendMediaChunkSchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.upload.chunk.fe945af5"),
    },
    async ({ session, query }) => {
      let buffer: Buffer;
      try {
        buffer = await readRequestBodyBuffer(request, query.size);
      } catch (err) {
        if (err instanceof RequestBodyTooLargeError) {
          return jsonResponse(
            { error: apiCopy("apiCopy.chunk.exceeds.declared.size.of.bytes.53daec4c", { v0: String(query.size) }) },
            { status: 413 },
          );
        }
        throw new ValidationError(apiCopy("apiCopy.failed.to.read.chunk.content.890170e9"), {
          reason: getErrorMessage(err, String(err)),
        });
      }
      try {
        const view = await appendMediaUploadChunk({
          sessionId,
          userId: session.userId,
          teamId: session.currentTeamId ?? null,
          allowAllCustomers: seesAllCustomers(session),
          index: query.index,
          size: query.size,
          buffer,
        });
        return jsonResponse({ session: view });
      } catch (err) {
        if (err instanceof MediaUploadError) {
          throw new ValidationError(err.message, { code: err.code });
        }
        throw err;
      }
    },
  );
}
