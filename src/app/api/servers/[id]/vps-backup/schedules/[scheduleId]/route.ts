import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
/**
 * PATCH  /api/servers/[id]/vps-backup/schedules/[scheduleId] — update schedule
 * DELETE /api/servers/[id]/vps-backup/schedules/[scheduleId] — delete schedule
 *
 * VPS remote backup schedule management.
 */

import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { changeServerBackupSchedule, removeServerBackupSchedule } from "@/lib/backup/vps-backup-actions";
import { VALID_PRESET_TYPES } from "@/lib/backup/vps-backup-presets";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const updateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  cronExpression: z.string().min(1).max(100).optional(),
  backupType: z.enum(VALID_PRESET_TYPES as [string, ...string[]]).optional(),
  paths: z.array(z.string().max(500)).max(20).optional(),
  note: z.string().max(500).optional(),
  retentionDays: z.number().int().min(1).max(365).nullable().optional(),
  status: z.enum(["ACTIVE", "PAUSED"]).optional(),
  claimOwnership: z.literal(true).optional(),
});

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; scheduleId: string }> },
) {
  const { id: serverId, scheduleId } = await params;
  return withApiRoute(
    request,
    { permission: "server:write", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: updateSchema },
    async ({ session, body }) => withServerInUse(serverId, async () => {
      const teamAccess = await assertServerTeamAccess(session, serverId, "manage");
      if (!teamAccess.ok) return teamAccess.response;

      const updated = await changeServerBackupSchedule(serverId, scheduleId, body, session.userId);
      await auditUserAction(session.userId, "vps-backup.schedule.update", { serverId, scheduleId }, undefined, session.currentTeamId);
      return jsonResponse({ schedule: updated });
    }),
  );
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; scheduleId: string }> },
) {
  const { id: serverId, scheduleId } = await params;
  return withApiRoute(
    request,
    { permission: "server:write", rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => withServerInUse(serverId, async () => {
      const teamAccess = await assertServerTeamAccess(session, serverId, "manage");
      if (!teamAccess.ok) return teamAccess.response;

      await removeServerBackupSchedule(serverId, scheduleId);
      await auditUserAction(session.userId, "vps-backup.schedule.delete", { serverId, scheduleId }, undefined, session.currentTeamId);
      return jsonResponse({ success: true });
    }),
  );
}
