import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { enqueueJob } from "@/lib/job/service";
import { lockBackupReaderAdmission } from "./artifact-reader-claim";
import { BACKUP_CREATE_JOB_TYPE, BACKUP_DRILL_JOB_TYPE } from "./job-worker";
import { backupRecordDto } from "./record-dto";
import { createBackupRecord, getBackupRecord, prepareBackupRecordRetry, type BackupType } from "./service";

/** A manual platform backup and its only create attempt must commit together. */
export function enqueueBackupCreation(input: { type: BackupType; note?: string }, createdBy: string, title?: string) {
  return prisma.$transaction(async (tx) => {
    const backup = await createBackupRecord({ type: input.type, note: input.note, createdBy, teamId: null }, tx);
    const job = await enqueueJob({
      type: BACKUP_CREATE_JOB_TYPE,
      title: title ?? `Create ${backup.type} backup`,
      payload: { backupId: backup.id, teamId: null },
      createdBy, teamId: null, maxAttempts: 1,
    }, tx);
    return { backup: backupRecordDto(backup), jobId: job.id };
  });
}

export function enqueueBackupDrill(id: string, session: SessionPayload) {
  return prisma.$transaction(async (tx) => {
    await lockBackupReaderAdmission(tx, id);
    const backup = await getBackupRecord(id, session, tx);
    if (!backup) throw new NotFoundError(t("api.backupNotFound"));
    if (backup.status !== "COMPLETED") throw new ValidationError(t("api.onlyCompletedCanDrill"));
    const existing = await tx.job.findFirst({
      where: {
        type: BACKUP_DRILL_JOB_TYPE, status: { in: ["PENDING", "RUNNING"] },
        payload: { path: ["backupId"], equals: id },
      },
      select: { id: true },
    });
    const teamId = backup.teamId ?? null;
    if (existing) return { jobId: existing.id, deduped: true, teamId };
    const job = await enqueueJob({
      type: BACKUP_DRILL_JOB_TYPE, title: `Drill ${backup.type} backup`,
      payload: { backupId: id, teamId }, createdBy: session.userId, teamId, maxAttempts: 1,
    }, tx);
    return { jobId: job.id, deduped: false, teamId };
  });
}

export function enqueueBackupRetry(id: string, session: SessionPayload) {
  return prisma.$transaction(async (tx) => {
    const record = await getBackupRecord(id, session, tx);
    if (!record) throw new NotFoundError(t("backend.backup.recordNotFound"));
    const existing = await tx.job.findFirst({
      where: {
        teamId: record.teamId, type: BACKUP_CREATE_JOB_TYPE,
        status: { in: ["PENDING", "RUNNING"] }, payload: { path: ["backupId"], equals: record.id },
      },
      select: { id: true },
    });
    if (existing) return { jobId: existing.id, deduped: true, teamId: record.teamId };
    const backup = await prepareBackupRecordRetry({ id, session }, tx);
    const job = await enqueueJob({
      type: BACKUP_CREATE_JOB_TYPE, title: `Retry ${backup.type} backup`,
      payload: { backupId: id, teamId: backup.teamId }, createdBy: session.userId, teamId: backup.teamId, maxAttempts: 1,
    }, tx);
    return { backup: backupRecordDto(backup), jobId: job.id, deduped: false, teamId: backup.teamId };
  });
}
