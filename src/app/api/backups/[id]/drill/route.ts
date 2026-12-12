import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";

import { auditUserAction } from "@/lib/audit/service";
import { enqueueBackupDrill } from "@/lib/backup/manual-jobs";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(request, { permission: "backup:restore", rateLimit: GENERAL_WRITE_LIMIT, errorMessage: apiCopy("apiCopy.backup.drill.failed.31051e85") }, async ({ session }) => {
    const { id } = await params;
    const { jobId, deduped, teamId } = await enqueueBackupDrill(id, session);
    if (!deduped) await auditUserAction(session.userId, "backup.drill", { backupId: id, jobId, destructive: false }, undefined, teamId ?? null);
    return NextResponse.json({ jobId, taskId: `job:${jobId}`, deduped }, { status: 202 });
  });
}
