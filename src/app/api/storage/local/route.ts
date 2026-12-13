import type { SessionPayload } from "@/lib/auth/session";
import { rateLimitResponse, STORAGE_SMALL_UPLOAD_IP_CEILING, STORAGE_SMALL_UPLOAD_LIMIT, withUserRateLimit } from "@/lib/http/rate-limit-presets";
import { withApiRoute } from "@/lib/auth/api-guard";
import { getStorageUploadMaxBytes } from "@/lib/upload/limits";
import { rejectOversizedFormBody } from "@/lib/http/form-body-limit";
import { PROXY_CLIENT_MAX_BODY_BYTES } from "@/lib/http/proxy-body-limit";
import { requestContentLengthExceeds } from "@/lib/http/request-body";
import { getServerLocale, t, type Locale } from "@/lib/i18n/translations";
import { handleLocalStorageGet } from "./route-get";
import { uploadStorageFile } from "@/lib/storage/single-upload";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";
const MAX_MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

async function handlePost(request: Request, session: SessionPayload, locale: Locale) {
  // formData() buffers the whole body before the per-file size checks below,
  // so refuse an oversized / length-undeclared (chunked) body up front.
  // The same runtime limit as chunked uploads; the old 100 MiB constant
  // refused files the settings page said were allowed.
  const maxUploadBytes = getStorageUploadMaxBytes();
  // This route reads its whole body into memory, behind the proxy, which
  // passes on no more than PROXY_CLIENT_MAX_BODY_BYTES of it. A larger body
  // arrived cut short and failed as "Failed to parse body as FormData"; the
  // chunked upload (/api/storage/upload/init) takes files up to the storage
  // limit and is what the file manager uses from 5 MiB.
  if (requestContentLengthExceeds(request, PROXY_CLIENT_MAX_BODY_BYTES)) {
    return jsonResponse(
      {
        error: t("api.storage.singleRequestUploadTooLarge", locale, {
          max: Math.floor((PROXY_CLIENT_MAX_BODY_BYTES - MAX_MULTIPART_OVERHEAD_BYTES) / (1024 * 1024)),
        }),
        maxUploadBytes: Math.min(maxUploadBytes, PROXY_CLIENT_MAX_BODY_BYTES - MAX_MULTIPART_OVERHEAD_BYTES),
      },
      { status: 413 },
    );
  }
  const rejected = rejectOversizedFormBody(
    request,
    maxUploadBytes + MAX_MULTIPART_OVERHEAD_BYTES,
    {
      tooLargeMessage: t("api.storage.uploadTooLarge", locale),
      fields: { maxUploadBytes: maxUploadBytes },
    },
  );
  if (rejected) return rejected;
  const formData = await request.formData();
  const result = await uploadStorageFile(formData, session, locale, maxUploadBytes);
  return jsonResponse(result.body, { status: result.status });
}

export async function GET(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    { permission: "storage:read", errorMessage: t("api.storage.fileUnavailable", locale) },
    async ({ session }) => {
      return handleLocalStorageGet(request, session, locale);
    },
  );
}

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      // Before authentication only a per-address ceiling applies; the real limit is the user's own, below.
      rateLimit: STORAGE_SMALL_UPLOAD_IP_CEILING,
      errorMessage: t("api.image.uploadFailed", locale),
    },
    async ({ session }) => {
      // One request per small file: counted per user, and before the body is read, so a 429
      // always means nothing was written and the upload queue can send the same file again.
      const limit = await withUserRateLimit(session.userId, STORAGE_SMALL_UPLOAD_LIMIT);
      if (!limit.allowed) return rateLimitResponse(limit.retryAfterMs);
      return handlePost(request, session, locale);
    },
  );
}
