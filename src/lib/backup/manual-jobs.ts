import type { SessionPayload } from "@/lib/auth/session";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { enqueueJob } from "@/lib/job/service";
import { lockBackupReaderAdmission } from "./artifact-reader-claim";
import { BACKUP_DRILL_JOB_TYPE, BACKUP_RETENTION_JOB_TYPE } from "./job-worker";
import { enqueueBackupExecutor, findBackupExecutor } from "./job-link";
import { backupRecordDto } from "./record-dto";
import { createBackupRecord, getBackupRecord, prepareBackupRecordRetry, type BackupType } from "./service";

/**
 * A manual platform backup and its only create attempt must commit together. The same request again (same person
 * or token, type and note) while that backup still waits for the worker is answered with it: a double click or a
 * resent form must not make a second full backup. Two such requests at once are serialised by the lock.
 */
export function enqueueBackupCreation(input: { type: BackupType; note?: string }, createdBy: string, title?: string) {
  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "backup-create-request", `${createdBy}:${input.type}`);
    const waiting = await tx.backupRecord.findFirst({
      where: { createdBy, type: input.type, teamId: null, scheduleId: null, status: "PENDING", note: input.note?.trim() || null, jobId: { not: null } },
      orderBy: { createdAt: "desc" },
    });
    const queued = waiting && await findBackupExecutor(tx, waiting, { status: "PENDING" });
    if (waiting && queued) return { backup: backupRecordDto(waiting), jobId: queued.id, deduped: true };
    const backup = await createBackupRecord({ type: input.type, note: input.note, createdBy, teamId: null }, tx);
    const job = await enqueueBackupExecutor(tx, backup, title ?? `Create ${backup.type} backup`, createdBy);
    return { backup: backupRecordDto(backup), jobId: job.id, deduped: false };
  });
}

/** A platform retention run; the same request again while one waits for the worker is answered with that one. */
export function enqueueBackupRetention(input: { olderThanDays?: number; keepLatestPerType?: number }, createdBy: string) {
  const payload = { ...input, teamId: null, platformScope: true };
  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "backup-retention-request", createdBy);
    const waiting = await tx.job.findFirst({
      where: { type: BACKUP_RETENTION_JOB_TYPE, status: "PENDING", createdBy, teamId: null, payload: { equals: payload } },
      select: { id: true },
    });
    if (waiting) return { jobId: waiting.id, deduped: true };
    const job = await enqueueJob({
      type: BACKUP_RETENTION_JOB_TYPE,
      title: "Clean up old backups (automatic retention policy)",
      // In the all-customers view the cleanup is the platform's own backups (those no customer owns); it used to
      // be refused for lack of a customer while the job still reported success with nothing deleted.
      payload, createdBy, teamId: null, maxAttempts: 1,
    }, tx);
    return { jobId: job.id, deduped: false };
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
    const existing = await findBackupExecutor(tx, record);
    if (existing) return { jobId: existing.id, deduped: true, teamId: record.teamId };
    const backup = await prepareBackupRecordRetry({ id, session }, tx);
    const job = await enqueueBackupExecutor(tx, backup, `Retry ${backup.type} backup`, session.userId);
    return { backup: backupRecordDto(backup), jobId: job.id, deduped: false, teamId: backup.teamId };
  });
}
