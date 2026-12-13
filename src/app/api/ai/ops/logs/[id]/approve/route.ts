import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/ai/ops/logs/[id]/approve — approve a recommended action.
 *
 * POST { actionId: string }
 *   → { result: { ok: boolean, errorMessage?: string } }
 *   Permission: ai:ops:manage
 *
 * After approval, the action can be executed without forceAutonomous.
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { approveRecommendation } from "@/lib/ai/ops/service";
import { auditUserAction } from "@/lib/auth/audit-log";
import { approveRecommendationSchema } from "@/lib/ai/schema";
import { assertAiOpsPlatformReader } from "@/lib/ai/ops/authorization";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(
	request: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	return withApiRoute(
		request,
		{
			permission: "ai:ops:manage",
			rateLimit: GENERAL_WRITE_LIMIT,
			bodySchema: approveRecommendationSchema,
			errorStatus: 500,
			errorMessage: apiCopy("apiCopy.failed.to.approve.recommendation.ee733a97"),
		},
		async ({ session, body }) => {
			assertAiOpsPlatformReader(session);
			const result = await approveRecommendation({
				logId: id,
				actionId: body.actionId,
				approvedBy: session.userId,
			});
			await auditUserAction(
				session.userId,
				"ai.ops.recommendation.approve",
				{
					logId: id,
					actionId: body.actionId,
					ok: result.ok,
				},
			undefined, null);
			return jsonResponse({ result });
		},
	);
}
