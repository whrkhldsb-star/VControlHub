import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
/**
 * GET  /api/servers/[id]/vps-backup/schedules — list VPS backup schedules
 * POST /api/servers/[id]/vps-backup/schedules — create a VPS backup schedule
 *
 * VPS remote backup schedule management.
 */

import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { listServerBackupSchedules, addServerBackupSchedule } from "@/lib/backup/vps-backup-actions";
import { VALID_PRESET_TYPES } from "@/lib/backup/vps-backup-presets";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const createSchema = z.object({
  name: z.string().min(1).max(100),
  cronExpression: z.string().min(1).max(100),
  backupType: z.enum(VALID_PRESET_TYPES as [string, ...string[]]),
  paths: z.array(z.string().max(500)).max(20).optional(),
  note: z.string().max(500).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
});

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: serverId } = await params;
  return withApiRoute(
    request,
    { permission: "server:read", rateLimit: GENERAL_READ_LIMIT },
    async ({ session }) => {
      const teamAccess = await assertServerTeamAccess(session, serverId, "read");
      if (!teamAccess.ok) return teamAccess.response;

      const schedules = await listServerBackupSchedules(serverId, session);
      return jsonResponse({ schedules });
    },
  );
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: serverId } = await params;
  return withApiRoute(
    request,
    {
      permission: "server:write",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createSchema,
    },
    async ({ session, body }) => withServerInUse(serverId, async () => {
      const teamAccess = await assertServerTeamAccess(session, serverId, "manage");
      if (!teamAccess.ok) return teamAccess.response;

      const schedule = await addServerBackupSchedule({ ...body, serverId, createdById: session.userId });
      await auditUserAction(
        session.userId,
        "vps-backup.schedule.create",
        { serverId, scheduleId: schedule.id, name: body.name },
        undefined, session.currentTeamId);

      return jsonResponse({ schedule }, { status: 201 });
    }),
  );
}
