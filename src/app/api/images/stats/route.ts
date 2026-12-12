import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { withCacheHeaders, CachePresets } from "@/lib/cache";
import { imageStatistics } from "@/lib/image-bed/statistics";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "image:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.statistics.97cf5fdd") },
    async ({ session }) => {
      return withCacheHeaders(NextResponse.json(await imageStatistics(session)), CachePresets.noStore);
    },
  );
}
