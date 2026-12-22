import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest } from "next/server";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { getTrafficSummary } from "@/lib/monitoring/traffic-summary";
import { jsonResponse } from "@/lib/http/json-response";

/** `?iface=` names the interface the page follows; an empty or oversized name is refused. */
const trafficSummaryQuerySchema = z.object({
  iface: z.string().trim().min(1).max(64).optional(),
});

export const dynamic = "force-dynamic";

/** The hub host's own interfaces with their current rates (platform administrators only). */
export async function GET(req: NextRequest) {
  return withApiRoute(
    req,
    { permission: "server:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.traffic.summary.0ac2f2fb") },
    async ({ session }) => {
      const { iface } = parseSearchParams(req, trafficSummaryQuerySchema);
      return jsonResponse(await getTrafficSummary(session, iface ?? ""));
    },
  );
}
