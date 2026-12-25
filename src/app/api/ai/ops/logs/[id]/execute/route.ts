import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/ai/ops/logs/[id]/execute — execute a recommended action.
 *
 * POST { actionId: string }
 *   → { result: ExecuteRecommendationResult }
 *   Permission: ai:ops:manage
 *
 * Actions outside the autonomous safe set are recorded as `executed: false` with an explanatory errorMessage.
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { executeRecommendationSchema } from "@/lib/ai/ops/schema";
import { executeRecommendation } from "@/lib/ai/ops/service";
import { auditUserAction } from "@/lib/auth/audit-log";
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
      bodySchema: executeRecommendationSchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.execute.recommendation.b113d006"),
    },
    async ({ session, body }) => {
      assertAiOpsPlatformReader(session);
      const result = await executeRecommendation({ logId: id, actionId: body.actionId });
      await auditUserAction(
        session.userId,
        "ai.ops.recommendation.execute",
        {
          logId: id,
          actionId: body.actionId,
          ok: result.ok,
          executed: result.executed,
          errorMessage: result.errorMessage ?? null,
        },
      undefined, null);
      return jsonResponse({ result });
    },
  );
}
