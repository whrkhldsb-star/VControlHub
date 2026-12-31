import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
/**
 * POST /api/servers/[id]/vps-backup/records/[recordId]/retry — re-run a FAILED
 * VPS backup.
 *
 * The status CAS only accepts PENDING→RUNNING, so a FAILED record can never be
 * re-run in place. Instead we create a fresh record that inherits the failed
 * one's backupType + paths (intent is persisted on the row precisely so retries
 * don't lose it) and enqueue a new backup job. No schema change required.
 */

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { retryVpsBackup } from "@/lib/backup/vps-backup-actions";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; recordId: string }> },
) {
  const { id: serverId, recordId } = await params;
  return withApiRoute(
    request,
    { permission: "server:write", rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => withServerInUse(serverId, async () => {
      const teamAccess = await assertServerTeamAccess(session, serverId, "manage");
      if (!teamAccess.ok) return teamAccess.response;

      const { recordId: newRecordId, backupType, status, deduped } = await retryVpsBackup(serverId, recordId, session);
      await auditUserAction(
        session.userId,
        "vps-backup.record.retry",
        { serverId, originalRecordId: recordId, newRecordId, backupType, deduped },
        undefined,
        session.currentTeamId,
      );

      return jsonResponse({ recordId: newRecordId, status }, { status: 202 });
    }),
  );
}
