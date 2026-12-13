import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * POST /api/cost/billing-accounts/[id]/sync
 * Body: { month?: "YYYY-MM", confirmLegacyDuplicates?: boolean }
 * Permission: cost:manage
 */

import { auditUserAction } from "@/lib/auth/audit-log";
import { CsvDuplicateConfirmationRequired, syncCloudBillingAccount } from "@/lib/cost/cloud-billing/service";
import { syncCloudBillingSchema } from "@/lib/cost/cloud-billing/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: RouteContext) {
	const { id } = await context.params;
	return withApiRoute(
		request,
		{
			permission: "cost:manage",
			rateLimit: GENERAL_WRITE_LIMIT,
			bodySchema: syncCloudBillingSchema,
			errorStatus: 400,
			errorMessage: apiCopy("apiCopy.failed.to.sync.cloud.billing.account.abbc5a5c"),
		},
		async ({ session, body }) => {
			let result;
			try { result = await syncCloudBillingAccount(id, body.month, session, body.confirmLegacyDuplicates); }
			catch (error) {
				if (error instanceof CsvDuplicateConfirmationRequired) return jsonResponse({ code: "CONFLICT", message: error.message, error: error.message, confirmLegacyDuplicates: true }, { status: 409 });
				throw error;
			}
			await auditUserAction(session.userId, "cost.billing_account.sync", {
				accountId: id,
				month: result.run.month,
				imported: result.imported,
				skipped: result.skipped,
				status: result.run.status,
				...(body.confirmLegacyDuplicates ? { confirmedLegacyDuplicates: true } : {}),
			}, undefined, session.currentTeamId);
			return jsonResponse({ result });
		},
	);
}
