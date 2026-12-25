import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/cost/summary?month=YYYY-MM[&currency=CNY]
 *
 * Returns the monthly cost summary (total + per-category breakdown +
 * range). Multi-currency entries are NOT silently summed — only rows
 * matching the requested currency count (P-NEW-AK).
 *
 * Permission: cost:read
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { summarizeMonth } from "@/lib/cost/service";
import { costCurrencySchema, costMonthSchema } from "@/lib/cost/schema";
import { z } from "zod";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const summaryQuerySchema = z.object({
  month: costMonthSchema,
  currency: costCurrencySchema.optional(),
});

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "cost:read",
      rateLimit: GENERAL_READ_LIMIT,
      querySchema: summaryQuerySchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.load.cost.summary.bb53fb4d"),
    },
    async ({ session, query }) => {
      const summary = await summarizeMonth(query.month, query.currency, session);
      return jsonResponse({ summary });
    },
  );
}
