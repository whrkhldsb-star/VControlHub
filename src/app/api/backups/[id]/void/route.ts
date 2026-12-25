import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { apiCopy } from "@/lib/i18n/api-copy";

import { auditUserAction } from "@/lib/auth/audit-log";
import { voidBackupSchema } from "@/lib/backup/schema";
import { voidBackupRecord } from "@/lib/backup/service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    {
      permission: "backup:create",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: voidBackupSchema,
    },
    async ({ session, body }) => {
      const { id } = await params;
      const backup = await voidBackupRecord({ id, reason: body.reason, session: session });
      await auditUserAction(session.userId, "backup.void", { backupId: id, reason: body.reason }, undefined, backup.teamId ?? null);
      return jsonResponse({ backup: { ...backup, errorMessage: localizeStoredText(backup.errorMessage) } });
    },
  );
}
