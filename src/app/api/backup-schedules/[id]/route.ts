import { apiCopy } from "@/lib/i18n/api-copy";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { deleteBackupSchedule } from "@/lib/backup/schedule-service";
import { auditUserAction } from "@/lib/auth/audit-log";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return withApiRoute(
    request,
    {
      permission: "backup:create",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.delete.backup.schedule.9dda5ed0"),
    },
    async ({ session }) => {
      if (!id) return jsonResponse({ error: apiCopy("apiCopy.missing.schedule.id.19c58202") }, { status: 400 });
      const result = await deleteBackupSchedule(id, session);
      await auditUserAction(session.userId, "backup-schedule.delete", { scheduleId: id }, undefined, result.teamId ?? null);
      return jsonResponse({ id: result.id });
    },
  );
}
