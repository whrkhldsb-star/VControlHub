import { sessionHasPermission } from "@/lib/auth/authorization";
import { hasBearerAuthorization } from "@/lib/auth/bearer-token";
import { withApiRoute } from "@/lib/auth/api-guard";
import { IMAGE_BED_UPLOAD_IP_CEILING, IMAGE_BED_UPLOAD_LIMIT, rateLimitResponse, withUserRateLimit } from "@/lib/http/rate-limit-presets";
import { logError } from "@/lib/logging";
import type { SessionPayload } from "@/lib/auth/session";
import { AppError, ForbiddenError, isAppError } from "@/lib/errors";
import { getServerLocale, t, type Locale } from "@/lib/i18n/translations";
import { rejectOversizedFormBody } from "@/lib/http/form-body-limit";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/types";
import { uploadImage } from "@/lib/image-bed/upload";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";
const MAX_MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    { permission: "image:write", optionalTokenPermissions: ["storage:write"], rateLimit: IMAGE_BED_UPLOAD_IP_CEILING, errorMessage: t("api.image.uploadFailed", locale) },
    async ({ session }) => {
      // Before authentication only the per-address ceiling above applies; the limit itself is per user
      // (or token owner), and is checked before the body is read so a 429 never follows a stored image.
      const limit = await withUserRateLimit(session.userId, IMAGE_BED_UPLOAD_LIMIT);
      if (!limit.allowed) return rateLimitResponse(limit.retryAfterMs);
      // Direct Token uploads only require image:write; linked storage below
      // still checks the scoped session's storage permission and quota.
      if (!hasBearerAuthorization(request) && !sessionHasPermission(session, "storage:write")) {
        throw new ForbiddenError(t("api.storage.writeDenied", locale));
      }
      return handleUpload(request, session, locale);
    },
  );
}

async function handleUpload(request: Request, session: SessionPayload, locale: Locale) {
  try {
    // formData() buffers the whole body before the per-file size checks below,
    // so refuse an oversized / length-undeclared (chunked) body up front.
    const rejected = rejectOversizedFormBody(
      request,
      MAX_IMAGE_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES,
      { tooLargeMessage: t("api.image.fileTooLarge", locale) },
    );
    if (rejected) return rejected;
    const formData = await request.formData();
    return jsonResponse(await uploadImage(formData, session, locale), { status: 201 });
  } catch (error) {
    if (isAppError(error)) {
      throw error;
    }
    logError("image-bed:upload", error);
    throw new AppError({ code: "INTERNAL_ERROR", message: t("api.image.uploadFailed", locale), status: 500 });
  }
}
