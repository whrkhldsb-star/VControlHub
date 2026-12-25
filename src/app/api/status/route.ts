import { apiCopy } from "@/lib/i18n/api-copy";
import { getPublicStatus, getPublicStatusSummary } from "@/lib/public-status/platform";
import { getApiSession } from "@/lib/auth/api-session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { CachePresets, withCacheHeaders } from "@/lib/cache";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/**
 * How long a shared cache may answer the anonymous status. This is what uptime monitors and the sign-in
 * page poll to learn about an outage: at the 300 s + 600 s of the long-lived preset a proxy could go on
 * answering "operational" for a quarter of an hour after the platform went down, and even 30 s + 60 s
 * left a minute and a half of stale "operational" answers. 15 s + 30 s bounds that to 45 seconds while a
 * burst of monitors still shares one answer.
 */
const ANONYMOUS_STATUS_CACHE = { maxAge: 15, staleWhileRevalidate: 30, visibility: "public" as const };

export async function GET(request: Request) {
  return withApiRoute(request, { rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.status.6d03908a") }, async () => {
    const session = await getApiSession();
    // 公开端点（未登录）只返 overall；详细 checks 仅登录用户可见。
    // The detail counts every customer's servers and storage nodes: for the platform's administrators only.
    const payload = session && !session.mustChangePassword && isGlobalTeamManager(session) ? await getPublicStatus() : await getPublicStatusSummary();
    const response = withCacheHeaders(jsonResponse(payload), session ? CachePresets.noStore : ANONYMOUS_STATUS_CACHE);
    response.headers.set("Vary", "Cookie");
    return response;
  });
}
