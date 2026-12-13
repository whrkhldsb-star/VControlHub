import { sessionHasPermission } from "@/lib/auth/authorization";
import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { IMAGE_UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";
import { deleteImage } from "@/lib/image-bed/delete";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "image:write",
      optionalTokenPermissions: ["media:manage"],
      rateLimit: IMAGE_UPLOAD_LIMIT,
      errorMessage: apiCopy("apiCopy.delete.failed.8727e2ba"),
    },
    async ({ session }) => {
      const canManageImages =
        sessionHasPermission(session, "media:manage") ||
        sessionHasPermission(session, "team:manage") ||
        sessionHasPermission(session, "role:manage");
      const result = await deleteImage(session, (await params).id, canManageImages);
      return jsonResponse(result.body, { status: result.status });
    },
  );
}
