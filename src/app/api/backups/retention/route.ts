import { apiCopy } from "@/lib/i18n/api-copy";

import { auditUserAction } from "@/lib/auth/audit-log";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { z } from "zod";
import { getBackupPolicySummary, previewPlatformRetention } from "@/lib/backup/service";
import { backupRetentionInputSchema } from "@/lib/backup/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { enqueueBackupRetention } from "@/lib/backup/manual-jobs";
import { jsonResponse } from "@/lib/http/json-response";
export const dynamic = "force-dynamic";

const previewQuery = z.object({
  olderThanDays: z.string().regex(/^\d+$/).transform(Number),
  keepLatestPerType: z.string().regex(/^\d+$/).transform(Number),
}).pipe(backupRetentionInputSchema.required());

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "backup:read" }, async ({ session }) => {
    const params = new URL(request.url).searchParams;
    if (params.has("olderThanDays") || params.has("keepLatestPerType")) {
      const policy = parseSearchParams(request, previewQuery);
      return jsonResponse(await previewPlatformRetention(policy));
    }
    const summary = await getBackupPolicySummary(session);
    return jsonResponse({ summary });
  });
}

/**
 * POST — enqueue a `backup.retention` durable job. The actual work
 * runs in the existing `backup` worker poll loop (5s) and produces a
 * summary payload on `completeJob` that flows through to the
 * operation-task center.
 */
export async function POST(request: Request) {
  return withApiRoute(request, { permission: "backup:create", rateLimit: GENERAL_WRITE_LIMIT, errorStatus: 500, errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"), bodySchema: backupRetentionInputSchema }, async ({ session, body }) => {
    const { jobId, deduped } = await enqueueBackupRetention(body, session.userId);
    if (!deduped) await auditUserAction(session.userId, "backup.retention.enqueue", { jobId, payload: body }, undefined, null);
    return jsonResponse({ jobId, taskId: `job:${jobId}`, deduped }, { status: deduped ? 200 : 202 });
  });
}
