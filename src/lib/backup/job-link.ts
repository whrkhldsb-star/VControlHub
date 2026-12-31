import type { BackupRecord, Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { cancelDetailExecutor, findDetailExecutor, type JobDetail } from "@/lib/job/detail-query";
import { enqueueJob } from "@/lib/job/service";
import { BACKUP_CREATE_JOB_TYPE, BACKUP_DRILL_JOB_TYPE } from "./service-types";

export const backupExecutor = { type: BACKUP_CREATE_JOB_TYPE, payloadKey: "backupId" };

/** The caller owns reader admission, or the transition that first makes the backup readable. */
export function enqueueDrillForBackup(
  tx: Prisma.TransactionClient, backup: Pick<BackupRecord, "id" | "type" | "teamId">, createdBy: string, scheduleId?: string,
) {
  const { id: backupId, type, teamId } = backup;
  return enqueueJob({
    type: BACKUP_DRILL_JOB_TYPE, title: `Drill ${type} backup`,
    payload: { backupId, teamId, ...(scheduleId && { scheduleId }) }, createdBy, teamId, maxAttempts: 1,
  }, tx);
}

export function findBackupExecutor(tx: Prisma.TransactionClient, record: JobDetail, eligibility?: Prisma.JobWhereInput) {
  return findDetailExecutor(tx, record, backupExecutor, eligibility);
}

export async function enqueueBackupExecutor(
  tx: Prisma.TransactionClient, backup: BackupRecord, title: string, createdBy: string, scheduleId?: string,
) {
  const teamId = backup.teamId ?? null;
  const job = await enqueueJob({
    type: backupExecutor.type, title, createdBy, teamId, maxAttempts: 1,
    payload: { backupId: backup.id, teamId, ...(scheduleId && { scheduleId }) },
  }, tx);
  const linked = await tx.backupRecord.updateMany({
    where: { id: backup.id, teamId, status: "PENDING", jobId: backup.jobId, updatedAt: backup.updatedAt },
    data: { jobId: job.id, updatedAt: backup.updatedAt },
  });
  if (!linked.count) throw new ConflictError(t("backend.backup.backupStatusChangedConcurrentlyCannotRetry"));
  return job;
}

export function voidBackupAttempt(record: JobDetail, errorMessage: string, session?: TeamSession) {
  // The backup view includes platform records even with an admin's customer selector set.
  const scope = record.teamId === null && session && isGlobalTeamManager(session) ? { ...session, currentTeamId: null } : session;
  return cancelDetailExecutor(record, backupExecutor, scope, async tx => {
    const changed = await tx.backupRecord.updateMany({
      where: { id: record.id, ...(scope && activeCustomerTeamWhere(scope)), teamId: record.teamId, jobId: record.jobId, status: { in: ["PENDING", "FAILED"] } },
      data: { status: "VOIDED", errorMessage },
    });
    return changed.count ? true : null;
  });
}
