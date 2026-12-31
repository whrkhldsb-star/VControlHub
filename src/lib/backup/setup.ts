import { Prisma } from "@prisma/client";
import { isGlobalTeamManager, rawActiveCustomerScope, rawServerScope, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { latestVisibleDrillSql } from "./drill-history";
import { drillOutcome } from "./drill-report";
import { backupRecordScope } from "./policy-summary";

export type BackupSetup = {
  activeSchedule: boolean;
  backupId: string | null;
  failedBackupId: string | null;
  backupRunning: boolean;
  drill: { id: string; outcome: ReturnType<typeof drillOutcome> } | null;
};

type SetupRow = Omit<BackupSetup, "drill"> & {
  drillId: string | null;
  drillStatus: string | null;
  result: unknown;
};

/** One snapshot for the dashboard. Host archives and VPS backups have no platform record to rehearse. */
export async function getBackupSetup(session: TeamSession): Promise<BackupSetup> {
  const records = backupRecordScope(session).sql;
  // The worker can only perform an isolated import of a database or full archive with a stored digest.
  const restorable = Prisma.sql`(${records}) AND status = 'COMPLETED'
    AND type IN ('DATABASE', 'FULL') AND NULLIF("checksumSha256", '') IS NOT NULL`;
  // Like listBackupSchedules, a platform administrator manages schedules across customer selections.
  const schedules = isGlobalTeamManager(session) ? { ...session, currentTeamId: null } : session;
  const [row] = await prisma.$queryRaw<SetupRow[]>`
    WITH ready AS (
      SELECT id, COALESCE("completedAt", "createdAt") AS finished FROM backup_records
      WHERE ${restorable}
      ORDER BY finished DESC, id DESC LIMIT 1
    ), failed AS (
      SELECT id, COALESCE("completedAt", "createdAt") AS finished FROM backup_records WHERE (${records}) AND status = 'FAILED'
      ORDER BY finished DESC, id DESC LIMIT 1
    ), drill AS (
      ${latestVisibleDrillSql(restorable)}
    )
    SELECT (
        EXISTS (SELECT 1 FROM backup_schedules b JOIN "User" u ON u.id = b."createdById"
          WHERE b.status = 'ACTIVE' AND u.status = 'ACTIVE' AND NOT u."mustChangePassword"
          AND ${rawActiveCustomerScope(schedules, Prisma.sql`b."teamId"`)})
        OR EXISTS (SELECT 1 FROM vps_backup_schedules v JOIN servers s ON s.id = v."serverId"
          JOIN "User" u ON u.id = v."createdById"
          WHERE v.status = 'ACTIVE' AND u.status = 'ACTIVE' AND NOT u."mustChangePassword"
            AND s.enabled AND ${rawServerScope(session, "canRead")})
      ) AS "activeSchedule",
      ready.id AS "backupId", failed.id AS "failedBackupId",
      EXISTS (SELECT 1 FROM backup_records WHERE (${records}) AND status IN ('PENDING', 'RUNNING')) AS "backupRunning",
      drill.id AS "drillId", drill.status AS "drillStatus", drill.result
    FROM (SELECT 1) seed
    LEFT JOIN ready ON TRUE
    LEFT JOIN failed ON ready.id IS NULL OR failed.finished > ready.finished
    LEFT JOIN drill ON ready.id IS NOT NULL`;
  const { activeSchedule, backupId, failedBackupId, backupRunning, drillId, drillStatus, result } = row!;
  const drill: BackupSetup["drill"] = drillId && drillStatus ? { id: drillId, outcome: drillOutcome({ status: drillStatus, result }) } : null;
  return { activeSchedule, backupId, failedBackupId, backupRunning, drill };
}
