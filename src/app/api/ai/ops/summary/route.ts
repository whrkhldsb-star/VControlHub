import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * /api/ai/ops/summary — counts by status / mode + last scan info.
 *
 * GET → { summary: AiOpsSummary }
 *   Permission: ai:ops:read
 *
 * The summary is a thin wrapper over `summariseAiOps()` so the UI can
 * keep the four cards on the dashboard fresh without re-reading the
 * full log list.
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { summariseAiOps } from "@/lib/ai/ops/service";
import { readScanJobStatus } from "@/lib/ai/ops/scan-queue";
import { assertAiOpsPlatformReader } from "@/lib/ai/ops/authorization";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ai:ops:read",
      rateLimit: GENERAL_READ_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.load.ai.ops.summary.c2b577b3"),
    },
    async ({ session }) => {
      assertAiOpsPlatformReader(session);
      const summary = await summariseAiOps();
      const jobId = new URL(request.url).searchParams.get("jobId");
      return jsonResponse({ summary, ...(jobId && await readScanJobStatus(jobId)) });
    },
  );
}
