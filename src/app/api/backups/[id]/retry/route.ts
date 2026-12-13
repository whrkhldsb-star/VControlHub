import { apiCopy } from "@/lib/i18n/api-copy";

import { auditUserAction } from "@/lib/auth/audit-log";
import { enqueueBackupRetry } from "@/lib/backup/manual-jobs";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(request, { permission: "backup:create", rateLimit: GENERAL_WRITE_LIMIT, errorStatus: 500, errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7") }, async ({ session }) => {
    const { id } = await params;
    const { teamId, ...result } = await enqueueBackupRetry(id, session);
    await auditUserAction(session.userId, "backup.retry", { backupId: id, jobId: result.jobId, deduped: result.deduped }, undefined, teamId ?? null);
    return jsonResponse({ ...result, taskId: `job:${result.jobId}` }, { status: 202 });
  });
}
