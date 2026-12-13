import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { ForbiddenError } from "@/lib/errors";
import { IMAGE_UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";
import { t } from "@/lib/i18n/service-translations";
import { getServerLocale } from "@/lib/i18n/translations";
import { completeImageUpload } from "@/lib/image-bed/complete-upload";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params;
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      // Completing makes the image: image:write, and storage:write below. A
      // session opened by the storage uploader (storage:write only) could
      // otherwise be finished here as an image.
      permission: "image:write",
      optionalTokenPermissions: ["storage:write"],
      rateLimit: IMAGE_UPLOAD_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.complete.upload.session.dae9f71c"),
    },
    async ({ session }) => {
      if (!sessionHasPermission(session, "storage:write")) {
        throw new ForbiddenError(t("api.storage.writeDenied", locale));
      }
      return jsonResponse(await completeImageUpload(session, sessionId, locale));
    },
  );
}
