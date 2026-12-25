import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/cost/entries — list / create cost entries.
 *
 * GET  ?month=YYYY-MM&category=vps&limit=500
 *   → { entries: CostEntryRecord[] }
 *   Permission: cost:read
 *
 * POST { category, provider, amount, currency?, effectiveDate, notes? }
 *   → { entry: CostEntryRecord }
 *   Permission: cost:manage
 *
 * Validation is delegated to the zod schemas in `src/lib/cost/schema.ts`
 * via `withApiRoute({ bodySchema, querySchema })`. The service layer
 * returns decimal-as-string amounts (P-NEW-AK) so we never ship a
 * `number` over the wire for money.
 */

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import {
  createCostEntry,
  listCostEntryPage,
} from "@/lib/cost/service";
import {
  costQuerySchema,
  createCostEntrySchema,
} from "@/lib/cost/schema";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "cost:read",
      rateLimit: GENERAL_READ_LIMIT,
      querySchema: costQuerySchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.load.cost.entry.313305bd"),
    },
    async ({ session, query }) => {
      const result = await listCostEntryPage({
        page: query.page,
        month: query.month,
        category: query.category,
        limit: query.limit,
        session,
      });
      return jsonResponse(result);
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "cost:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createCostEntrySchema,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.create.cost.entry.e6784a5c"),
    },
    async ({ session, body }) => {
      const entry = await createCostEntry(body, session.userId, session);
      await auditUserAction(session.userId, "cost.create", {
        entryId: entry.id,
        category: entry.category,
        provider: entry.provider,
        amount: entry.amount,
        currency: entry.currency,
      }, undefined, session.currentTeamId);
      return jsonResponse({ entry });
    },
  );
}
