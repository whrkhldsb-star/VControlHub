import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import type { BackupDrill } from "./drill-history";
import { newestHostBackup } from "./host-archives";
import { hasOffsiteFailure } from "./offsite-status";
import { backupRecordScope } from "./policy-summary";
import { BACKUP_SCHEDULE_TICK_MS } from "./schedule-policy";
import { latestScheduledBackups, listBackupSchedules } from "./schedule-service";

type BackupSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/** What the top of the backups page says in one line: is the backup all right, and could it be restored? */
export type BackupHeadline = {
  /**
   * The newest successful backup, and where its copy outside stands when one is set up (null: none is). `id` is null
   * for one the host's own timer made (`host-archives.ts`), which has no record to restore or rehearse from here.
   */
  latest: { id: string | null; type: string; completedAt: Date; fileSize: string | null; offsite: "uploaded" | "pending" | "failed" | null } | null;
  /** The newest backup that failed after it (or at all, when none succeeded). */
  failedSince: { id: string; at: Date } | null;
  /** An active schedule whose occurrence passed without a successful backup of its type since. */
  late: { schedule: string; dueAt: Date } | null;
  /** The host's own nightly backup has stopped coming: the time of its newest. */
  hostOverdue: Date | null;
  /** The newest restore rehearsal of a backup the reader sees. */
  drill: BackupDrill | null;
};

/**
 * Read from the records the page lists (`backupRecordScope`), the schedules' own due times and the drill jobs. A
 * schedule's promise is its own occurrences, the measure its card already shows: a backup is late when the schedule
 * ran (`lastRunAt`), or should have run (`nextRunAt`, more than one scheduler tick ago), and no backup of its type
 * has succeeded since, unless that run is still under way. A platform administrator is told of the host's own nightly
 * archives too, which hold everything the platform has.
 */
export async function getBackupHeadline(session: BackupSession, offsiteEnabled: boolean, now = new Date(), readHost = newestHostBackup): Promise<BackupHeadline> {
  const scope = backupRecordScope(session);
  const [host, record, newestByType, schedules, [drill]] = await Promise.all([
    isGlobalTeamManager(session) ? readHost(now) : null,
    prisma.backupRecord.findFirst({
      where: { AND: [scope.where, { status: "COMPLETED" }] },
      orderBy: [{ completedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }, { id: "desc" }],
      select: { id: true, type: true, status: true, completedAt: true, createdAt: true, fileSize: true, errorMessage: true, offsiteUploadedAt: true },
    }),
    prisma.backupRecord.groupBy({ by: ["type"], where: { AND: [scope.where, { status: "COMPLETED" }] }, _max: { completedAt: true, createdAt: true } }),
    listBackupSchedules("all", session),
    prisma.$queryRaw<BackupDrill[]>`
      SELECT j.payload->>'backupId' AS "backupId", j.id, j.status, j.result, j."errorMessage",
        COALESCE(j."completedAt", j."cancelledAt", j."startedAt", j."createdAt") AS time
      FROM jobs j
      WHERE j.type = 'backup.drill' AND j."targetServerId" IS NULL AND EXISTS (
        SELECT 1 FROM backup_records WHERE backup_records.id = j.payload->>'backupId'
          AND backup_records."teamId" IS NOT DISTINCT FROM j."teamId" AND ${scope.sql})
      ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1`,
  ]);
  const recordedAt = record ? record.completedAt ?? record.createdAt : null;
  const byHost = host && (!recordedAt || host.completedAt > recordedAt) ? host : null;
  const succeededAt = byHost?.completedAt ?? recordedAt;
  const failed = await prisma.backupRecord.findFirst({
    where: { AND: [scope.where, { status: "FAILED" }, ...(succeededAt ? [{ createdAt: { gt: succeededAt } }] : [])] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, createdAt: true, completedAt: true },
  });
  const active = schedules.filter((schedule) => schedule.status === "ACTIVE");
  const newestRuns = await latestScheduledBackups(active.map((schedule) => schedule.id), session);
  const lastSuccess = new Map(newestByType.map((group) => [group.type, group._max.completedAt ?? group._max.createdAt]));
  let late: BackupHeadline["late"] = null;
  for (const schedule of active) {
    const overdue = schedule.nextRunAt && schedule.nextRunAt.getTime() < now.getTime() - BACKUP_SCHEDULE_TICK_MS ? schedule.nextRunAt : null;
    const dueAt = overdue ?? schedule.lastRunAt;
    if (!dueAt) continue;
    const success = lastSuccess.get(schedule.backupType);
    const run = newestRuns.get(schedule.id);
    const underWay = !overdue && (run?.status === "PENDING" || run?.status === "RUNNING");
    if ((!success || success < dueAt) && !underWay && (!late || dueAt < late.dueAt)) late = { schedule: schedule.name, dueAt };
  }
  return {
    latest: byHost ? { id: null, type: "FULL", completedAt: byHost.completedAt, fileSize: byHost.fileSize, offsite: byHost.uploaded ? "uploaded" : null }
      : record && recordedAt ? {
        id: record.id, type: record.type, completedAt: recordedAt, fileSize: record.fileSize,
        offsite: record.offsiteUploadedAt ? "uploaded" : hasOffsiteFailure(record) ? "failed" : offsiteEnabled ? "pending" : null,
      } : null,
    failedSince: failed ? { id: failed.id, at: failed.completedAt ?? failed.createdAt } : null,
    late,
    hostOverdue: host?.overdue ? host.completedAt : null,
    drill: drill ?? null,
  };
}
