import { sessionHasPermission } from "@/lib/auth/authorization";
import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { IMAGE_UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";
import { imageBatchSchema } from "@/lib/image-bed/schema";
import { applyImageBatch } from "@/lib/image-bed/batch";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "image:write",
      optionalTokenPermissions: ["media:manage"],
      rateLimit: IMAGE_UPLOAD_LIMIT,
      errorMessage: apiCopy("apiCopy.batch.operation.failed.07434a82"),
      bodySchema: imageBatchSchema,
    },
    async ({ session, body }) => {
      const canManageImages =
        sessionHasPermission(session, "media:manage") ||
        sessionHasPermission(session, "team:manage") ||
        sessionHasPermission(session, "role:manage");
      const result = await applyImageBatch(session, body, canManageImages);
      return NextResponse.json(result.body, { status: result.status });
    },
  );
}
