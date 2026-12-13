import { sessionHasPermission } from "@/lib/auth/authorization";
import { apiCopy } from "@/lib/i18n/api-copy";
import { hasBearerAuthorization } from "@/lib/auth/bearer-token";
import { withCacheHeaders, CachePresets } from "@/lib/cache";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { imageListQuerySchema } from "@/lib/image-bed/schema";
import { listImages } from "@/lib/image-bed/list";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "image:read", optionalTokenPermissions: ["media:manage"], rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.image.list.c85269a9") },
    async ({ session }) => {
      const query = parseSearchParams(request, imageListQuerySchema);
      const canListAll = !hasBearerAuthorization(request) && (
        sessionHasPermission(session, "team:manage") || sessionHasPermission(session, "media:manage")
      );
      const result = await listImages(session, query, canListAll);
      return withCacheHeaders(jsonResponse(result), CachePresets.noStore);
    },
  );
}
