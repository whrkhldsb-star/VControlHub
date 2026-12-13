import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { IMAGE_UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale } from "@/lib/i18n/translations";
import { publishImageSchema } from "@/lib/image-bed/schema";
import { publishImageFromStorage } from "@/lib/image-bed/publish-from-storage";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      // It creates an image, as an upload does: image:write, plus read access
      // to the source path (checked below, with storage:read). Gated by
      // storage:read alone, a read-only role added images to the image bed.
      permission: "image:write",
      optionalTokenPermissions: ["storage:read", "storage:manage-node"],
      rateLimit: IMAGE_UPLOAD_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.publish.from.storage.b1d93bfc"),
      bodySchema: publishImageSchema,
    },
    async ({ session, body }) => {
      const result = await publishImageFromStorage(session, body, locale);
      return jsonResponse(result.body, { status: result.status });
    },
  );
}
