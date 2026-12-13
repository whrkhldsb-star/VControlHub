import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest } from "next/server";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { getTrafficSummary } from "@/lib/monitoring/traffic-summary";
import { jsonResponse } from "@/lib/http/json-response";

/**
 * The route used to inline `req.nextUrl.searchParams.get(...)`
 * twice and call `.split(",")` ad hoc. Move both reads behind a
 * `parseSearchParams(...)` zod call so:
 *   - `?iface=` empty string is rejected (we don't want to call
 *     `find(item => item.iface === "")` against the parsed list)
 *   - `?include=remote,junk,remote` doesn't crash on a `,` with no value
 *   - oversized inputs are bounded
 *
 * `include=remote` is the only meaningful value; unknown tokens are still
 * silently dropped inside the handler (no contract break for the SPA).
 */
const trafficSummaryQuerySchema = z.object({
  iface: z.string().trim().min(1).max(64).optional(),
  include: z.string().trim().max(64).optional(),
});

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return withApiRoute(
    req,
    { permission: "server:read", optionalTokenPermissions: ["storage:read", "storage:manage-node"], rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.traffic.summary.0ac2f2fb") },
    async ({ session }) => {
      const { iface, include } = parseSearchParams(req, trafficSummaryQuerySchema);
      const includeRemote = (include ?? "").split(",").some(token => token.trim() === "remote");
      return jsonResponse(await getTrafficSummary(session, iface ?? "", includeRemote));
    },
  );
}
