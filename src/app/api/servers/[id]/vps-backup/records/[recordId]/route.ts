import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
/**
 * DELETE /api/servers/[id]/vps-backup/records/[recordId] — delete a VPS backup record + local file
 *
 * VPS remote backup record management.
 */

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { removeServerBackup } from "@/lib/backup/vps-backup-actions";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function DELETE(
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

      await removeServerBackup(serverId, recordId);
      await auditUserAction(session.userId, "vps-backup.record.delete", { serverId, recordId }, undefined, session.currentTeamId);
      return jsonResponse({ success: true });
    }),
  );
}
