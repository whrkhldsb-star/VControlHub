import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { getTrafficHistory } from "@/lib/monitoring/traffic-history";
import { jsonResponse } from "@/lib/http/json-response";

const trafficHistoryQuerySchema = z.object({
  iface: z.string().trim().min(1).max(64).optional(),
  source: z.enum(["local", "server"]).optional(),
  hours: z
    .string()
    .trim()
    .optional()
    .transform((value) => {
      const parsed = Number.parseInt(value ?? "24", 10);
      if (!Number.isFinite(parsed)) return 24;
      return Math.min(Math.max(parsed, 1), 168);
    }),
});

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "server:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.traffic.history.5d4f512b") },
    async ({ session }) => {
      const query = parseSearchParams(request, trafficHistoryQuerySchema);
      return jsonResponse({ history: await getTrafficHistory(session, query) });
    },
  );
}
