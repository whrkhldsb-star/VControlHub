import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/ai/ops/scan — manually trigger an AI ops scan.
 *
 * POST { notes?: string }
 *   → { triggered: boolean, queued: boolean, jobId: string | null, latestLog: AiOpsLogRecord | null }
 *   Permission: ai:ops:manage
 *
 * The scan is queued for the worker process, which looks at the queue every
 * few seconds; `latestLog` is the newest log so far, not this scan's. When a
 * scan is already queued or running, nothing is added and `triggered` is
 * false.
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { triggerAiOpsScanSchema } from "@/lib/ai/ops/schema";
import { listAiOpsLogs } from "@/lib/ai/ops/service";
import { requestAiOpsScan } from "@/lib/ai/ops/scan-worker";
import { auditUserAction } from "@/lib/auth/audit-log";
import { assertAiOpsPlatformReader } from "@/lib/ai/ops/authorization";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ai:ops:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: triggerAiOpsScanSchema,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.trigger.scan.c41a3220"),
    },
    async ({ session, body }) => {
      assertAiOpsPlatformReader(session);
      // Queued, not run here: the scan calls the provider (up to 90 s)
      // and aggregates the fleet; inside the web request it outlived the proxy
      // timeout and ran in a process whose workers are switched off.
      const job = await requestAiOpsScan("manual", body.notes ?? null, session.userId, body.mode);
      const latest = await listAiOpsLogs({ limit: 1 }, session);
      await auditUserAction(
        session.userId,
        "ai.ops.scan.manual",
        {
          triggered: job !== null,
          jobId: job?.id ?? null,
          notes: body.notes ?? null,
        },
      undefined, null);
      return jsonResponse({ triggered: job !== null, queued: job !== null, jobId: job?.id ?? null, latestLog: latest[0] ?? null }, { status: job ? 202 : 200 });
    },
  );
}
