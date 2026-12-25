import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/cost/snapshots — what each recent day cost the session's customers, summed from the entries for the trend chart.
 *
 * GET ?limit=30  →  { snapshots: DailySnapshot[] }  (cost:read)
 * POST { month? } → { result } (cost:manage). For closed months, sync keeps
 * recorded charges and reports servers whose historical rate/owner cannot be verified.
 *
 * The list is ordered most-recent-first. Limit is clamped to [1, 365].
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { listRecentSnapshots, syncServerMonthlyCosts } from "@/lib/cost/service";
import { costCurrencySchema, costMonthSchema } from "@/lib/cost/schema";
import { auditUserAction } from "@/lib/auth/audit-log";
import { z } from "zod";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(365).optional(),
  currency: costCurrencySchema.optional(),
  month: costMonthSchema.optional(),
});

const syncSchema = z.object({
  month: costMonthSchema.optional(),
});

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "cost:read",
      rateLimit: GENERAL_READ_LIMIT,
      querySchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.load.historical.snapshots.75008ea0"),
    },
    async ({ query, session }) => {
      const snapshots = await listRecentSnapshots(
        query.limit ?? 30,
        session,
        query.currency,
        query.month,
      );
      return jsonResponse({ snapshots });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "cost:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: syncSchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.sync.vps.monthly.cost.87e48a9e"),
    },
    async ({ body, session }) => {
      const result = await syncServerMonthlyCosts(body.month, session);
      await auditUserAction(
        session.userId,
        "cost.sync_server_monthly",
        {
          month: result.month,
          synced: result.synced,
          skipped: result.skipped,
        },
        undefined,
        session.currentTeamId,
      );
      return jsonResponse({ result });
    },
  );
}
