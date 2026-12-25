import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/cost/billing-accounts — list cloud billing accounts (cost:read)
 * POST /api/cost/billing-accounts — create account (cost:manage)
 */

import { auditUserAction } from "@/lib/auth/audit-log";
import {
  createCloudBillingAccount,
  listCloudBillingAccounts,
} from "@/lib/cost/cloud-billing/service";
import { createCloudBillingAccountSchema } from "@/lib/cost/cloud-billing/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { redactCloudBillingAccountForReader } from "@/lib/cost/cloud-billing/redact";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { paginationOffset, paginationQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "cost:read",
      rateLimit: GENERAL_READ_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.list.cloud.billing.accounts.8331aa1c"),
    },
    async ({ session }) => {
      const { page } = parseSearchParams(request, paginationQuerySchema.pick({ page: true }));
      const accounts = (await listCloudBillingAccounts(session, paginationOffset(page, 200))).map((account) => redactCloudBillingAccountForReader(account, session));
      return jsonResponse({ accounts });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "cost:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createCloudBillingAccountSchema,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.create.cloud.billing.account.3ad801e0"),
    },
    async ({ session, body }) => {
      const account = await createCloudBillingAccount(body, session);
      await auditUserAction(session.userId, "cost.billing_account.create", {
        accountId: account.id,
        provider: account.provider,
        name: account.name,
        teamId: account.teamId,
      }, undefined, session.currentTeamId);
      return jsonResponse({ account }, { status: 201 });
    },
  );
}
