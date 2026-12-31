import { prisma } from "@/lib/db";
import type { BackupRecord } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { latestVisibleDrillSql, type BackupDrill } from "./drill-history";
import { newestHostBackup } from "./host-archives";
import { hasOffsiteFailure } from "./offsite-status";
import { backupRecordScope } from "./policy-summary";
import { BACKUP_SCHEDULE_TICK_MS } from "./schedule-policy";
import { latestScheduledBackups, listBackupSchedules } from "./schedule-service";

type BackupSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
type LatestAttempt = Pick<BackupRecord, "id" | "type" | "status" | "fileSize" | "errorMessage" | "offsiteUploadedAt"> & { finished: Date };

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
  const [host, attempts, newestByType, schedules, [drill]] = await Promise.all([
    isGlobalTeamManager(session) ? readHost(now) : null,
    prisma.$queryRaw<LatestAttempt[]>`
      SELECT DISTINCT ON (status) id, type, status, "fileSize", "errorMessage", "offsiteUploadedAt",
        COALESCE("completedAt", "createdAt") AS finished
      FROM backup_records WHERE (${scope.sql}) AND status IN ('COMPLETED', 'FAILED')
      ORDER BY status, finished DESC, id DESC`,
    prisma.$queryRaw<{ type: string; finished: Date }[]>`
      SELECT type, max(COALESCE("completedAt", "createdAt")) AS finished
      FROM backup_records WHERE (${scope.sql}) AND status = 'COMPLETED' GROUP BY type`,
    listBackupSchedules("all", session),
    prisma.$queryRaw<BackupDrill[]>(latestVisibleDrillSql(scope.sql)),
  ]);
  const record = attempts.find(attempt => attempt.status === "COMPLETED");
  const recordedAt = record?.finished;
  const byHost = host && (!recordedAt || host.completedAt > recordedAt) ? host : null;
  const succeededAt = byHost?.completedAt ?? recordedAt;
  const failed = attempts.find(attempt => attempt.status === "FAILED" && (!succeededAt || attempt.finished > succeededAt));
  const active = schedules.filter((schedule) => schedule.status === "ACTIVE");
  const newestRuns = await latestScheduledBackups(active.map((schedule) => schedule.id), session);
  const lastSuccess = new Map(newestByType.map((group) => [group.type, group.finished]));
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
    failedSince: failed ? { id: failed.id, at: failed.finished } : null,
    late,
    hostOverdue: host?.overdue ? host.completedAt : null,
    drill: drill ?? null,
  };
}
