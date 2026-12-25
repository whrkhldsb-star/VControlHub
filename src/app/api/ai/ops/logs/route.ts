import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/ai/ops/logs — list AI ops scan logs.
 *
 * GET ?mode=recommendation|autonomous&status=ok|warning|...&triggerType=manual|...&limit=20&offset=0
 *   → { logs: AiOpsLogRecord[], total: number, hasMore: boolean }
 *   Permission: ai:ops:read
 *
 * `limit` is clamped to [1, 200] (matches the service-layer cap).
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { countAiOpsLogs, listAiOpsLogs } from "@/lib/ai/ops/service";
import { assertAiOpsPlatformReader } from "@/lib/ai/ops/authorization";
import { aiOpsLogsQuerySchema } from "@/lib/ai/schema";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ai:ops:read",
      rateLimit: GENERAL_READ_LIMIT,
      querySchema: aiOpsLogsQuerySchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.load.ai.ops.records.cf32bf1b"),
    },
    async ({ query, session }) => {
      // AI-ops scans aggregate fleet health across ALL teams and logs are
      // not team-scoped, so reading them is a platform-admin capability.
      assertAiOpsPlatformReader(session);
      const requestedLimit = query.limit ?? 20;
      const filters = {
        mode: query.mode,
        status: query.status,
        triggerType: query.triggerType,
      };
      const offset = query.offset ?? 0;
      const [logs, total] = await Promise.all([
        listAiOpsLogs({ ...filters, limit: requestedLimit, offset }, session),
        countAiOpsLogs(filters),
      ]);
      return jsonResponse({
        logs,
        total,
        hasMore: offset + logs.length < total,
      });
    },
  );
}
