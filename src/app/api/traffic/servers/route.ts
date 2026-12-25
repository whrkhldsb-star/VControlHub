import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { listServerTraffic } from "@/lib/monitoring/server-traffic";

export const dynamic = "force-dynamic";

/** The newest stored traffic sample of every enabled server the caller may see. */
export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "server:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.traffic.summary.0ac2f2fb") },
    async ({ session }) => jsonResponse(await listServerTraffic(session)),
  );
}
