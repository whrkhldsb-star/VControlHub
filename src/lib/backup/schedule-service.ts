/**
 * Backup schedule service — CRUD + run-record helpers for TR-038.
 *
 * The schedule tick worker (`./schedule-worker`) calls `dispatchDueSchedules`
 * every 60s; for each due row it CAS-claims the row, creates a PENDING
 * BackupRecord via `createBackupRecord`, enqueues a `backup.create` durable
 * job (which the existing backup-job-worker picks up and runs locally via
 * `runExistingBackupRecord`), then records the run result.
 *
 * Reuses `computeNextRun` from the scheduled-task service
 * so cron semantics stay identical across both schedule kinds.
 */
import { prisma } from "@/lib/db";
import { isGlobalTeamManager, teamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { computeNextRun } from "@/lib/scheduled-task/service";
import { CronExpressionParser } from "cron-parser";
import { isBackupType, type BackupType } from "./service-types";
import { canCreatePlatformBackup, createBackupRecord } from "./service-crud";
import { BACKUP_CREATE_JOB_TYPE } from "./job-worker";
import { enqueueJob } from "@/lib/job/service";
import { t } from "@/lib/i18n/service-translations";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

/* ── Types ────────────────────────────────────────────────── */

export type BackupScheduleStatus = "ACTIVE" | "PAUSED" | "DISABLED";

export type CreateBackupScheduleInput = {
  name: string;
  cronExpression: string;
  backupType: BackupType;
  note?: string;
  retentionDays?: number | null;
  createdById?: string;
  teamId?: string | null;
};

export type UpdateBackupScheduleInput = Partial<Omit<CreateBackupScheduleInput, "createdById">> & {
  status?: BackupScheduleStatus;
  claimOwnership?: true;
};

/* ── Validation ───────────────────────────────────────────── */

/**
 * Validate cron expression using the same cron-parser the ScheduledTask
 * worker uses. Throws ValidationError on invalid expressions so the API
 * layer surfaces a 400 instead of silently storing a broken schedule.
 */
export function validateCronExpression(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) throw new ValidationError(t("backend.backup.cronRequired"));
  try {
    CronExpressionParser.parse(trimmed, { currentDate: new Date(), tz: APP_TIME_ZONE });
  } catch {
    throw new ValidationError(t("backend.backup.cronInvalid"));
  }
  return trimmed;
}

export function validateBackupType(value: string): BackupType {
  if (!isBackupType(value)) throw new ValidationError(t("backend.backup.invalidType"));
  return value;
}

export function validateRetentionDays(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 1 || value > 3650) {
    throw new ValidationError(t("backend.backup.retentionDaysRange"));
  }
  return Math.floor(value);
}

/* ── CRUD ─────────────────────────────────────────────────── */

export async function createBackupSchedule(input: CreateBackupScheduleInput) {
  const cronExpression = validateCronExpression(input.cronExpression);
  const backupType = validateBackupType(input.backupType);
  const retentionDays = validateRetentionDays(input.retentionDays ?? null);
  const name = input.name.trim();
  if (!name) throw new ValidationError(t("backend.backup.scheduleNameRequired"));
  if (name.length > 100) throw new ValidationError(t("backend.backup.scheduleNameTooLong"));
  const note = input.note?.trim() || null;
  if (note && note.length > 500) throw new ValidationError(t("backend.backup.noteTooLong"));

  return prisma.backupSchedule.create({
    data: {
      name,
      cronExpression,
      backupType,
      note,
      retentionDays,
      createdById: input.createdById ?? null,
      teamId: input.teamId ?? null,
      nextRunAt: computeNextRun(cronExpression),
    },
    include: { creator: { select: { username: true, displayName: true } } },
  });
}

function scheduleScope(session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  // Backup schedules are platform resources (R6-01-03): they are created with
  // a null teamId, so a platform admin manages every schedule regardless of
  // the selected customer, while customer accounts keep their team scope over
  // legacy team-bound schedules (TR-030 quarantine for null-team rows).
  if (!session || isGlobalTeamManager(session)) return {};
  return teamWhere(session);
}

export async function listBackupSchedules(limit = 200, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  return prisma.backupSchedule.findMany({
    where: scheduleScope(session),
    orderBy: { createdAt: "desc" },
    take: limit,
    include: { creator: { select: { username: true, displayName: true, status: true, mustChangePassword: true } } },
  });
}

export async function getBackupSchedule(id: string, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  if (!session) return prisma.backupSchedule.findUnique({ where: { id } });
  return prisma.backupSchedule.findFirst({ where: { id, ...scheduleScope(session) } });
}

export async function updateBackupSchedule(id: string, input: UpdateBackupScheduleInput, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM backup_schedules WHERE id = ${id} FOR UPDATE`;
    const existing = await tx.backupSchedule.findFirst({ where: { id, ...scheduleScope(session) } });
    if (!existing) throw new NotFoundError(t("backend.backup.scheduleNotFound"));

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw new ValidationError(t("backend.backup.scheduleNameRequired"));
      if (name.length > 100) throw new ValidationError(t("backend.backup.scheduleNameTooLong"));
      data.name = name;
    }
    const cronExpression = input.cronExpression === undefined ? existing.cronExpression : validateCronExpression(input.cronExpression);
    if (input.cronExpression !== undefined) data.cronExpression = cronExpression;
    if (input.backupType !== undefined) {
      data.backupType = validateBackupType(input.backupType);
    }
    if (input.note !== undefined) {
      const note = input.note.trim();
      if (note.length > 500) throw new ValidationError(t("backend.backup.noteTooLong"));
      data.note = note || null;
    }
    if (input.retentionDays !== undefined) {
      data.retentionDays = validateRetentionDays(input.retentionDays);
    }
    if (input.status !== undefined) {
      if (!["ACTIVE", "PAUSED", "DISABLED"].includes(input.status)) {
        throw new ValidationError(t("backend.backup.statusInvalid"));
      }
      data.status = input.status;
    }
    // A schedule whose creator was deleted/disabled is skipped every minute; the
    // caller takes it over so it runs with a live account again (A9-05).
    if (input.claimOwnership && session?.userId) data.createdById = session.userId;
    if ((input.status ?? existing.status) !== "ACTIVE") data.nextRunAt = null;
    else if (input.cronExpression !== undefined || existing.status !== "ACTIVE" || !existing.nextRunAt) data.nextRunAt = computeNextRun(cronExpression);
    return tx.backupSchedule.update({
      where: { id, teamId: existing.teamId ?? null },
      data,
      include: { creator: { select: { username: true, displayName: true } } },
    });
  });
}

export async function deleteBackupSchedule(id: string, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  const existing = await getBackupSchedule(id, session);
  if (!existing) throw new NotFoundError(t("backend.backup.scheduleNotFound"));
  return prisma.backupSchedule.delete({ where: { id, teamId: existing.teamId ?? null }, select: { id: true, teamId: true } });
}

export async function toggleBackupSchedule(id: string, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  const existing = await getBackupSchedule(id, session);
  if (!existing) throw new NotFoundError(t("backend.backup.scheduleNotFound"));
  const newStatus: BackupScheduleStatus = existing.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
  return updateBackupSchedule(id, { status: newStatus }, session);
}

/* ── Run recording ────────────────────────────────────────── */

export async function recordScheduleRun(id: string, result: string, updatedAt: Date) {
  const schedule = await prisma.backupSchedule.findUnique({
    where: { id },
    select: { cronExpression: true, runCount: true },
  });
  if (!schedule) return;
  return prisma.backupSchedule.updateMany({
    where: { id, updatedAt, status: "ACTIVE" },
    data: {
      lastRunAt: new Date(),
      lastResult: result.slice(0, 500),
      runCount: schedule.runCount + 1,
      nextRunAt: computeNextRun(schedule.cronExpression),
    },
  });
}

/* ── Dispatch (called by schedule-worker tick) ───────────── */

export type DispatchedBackupSchedule = {
  scheduleId: string;
  backupRecordId: string;
  jobId: string;
};

/**
 * Dispatch one due occurrence of a schedule: claim it, create the PENDING
 * BackupRecord, enqueue the `backup.create` job and advance nextRunAt — all in
 * one transaction. The claim is a compare-and-set on the observed nextRunAt
 * that moves it straight to the next cron time, so a concurrent tick finds
 * nothing to claim. A process that dies mid-way commits nothing and the
 * occurrence is still due on the next tick; one that commits has created the
 * record and job exactly once. (The claim used to park nextRunAt on a sentinel
 * 24 h ahead and do the rest in separate writes, so a crash in between skipped
 * the schedule for a day.) Returns null when another worker won the claim.
 */
export async function dispatchDueSchedule(schedule: {
  id: string;
  name: string;
  backupType: string;
  cronExpression: string;
  note: string | null;
  createdById: string | null;
  teamId?: string | null;
  retentionDays: number | null;
  nextRunAt: Date | null;
  updatedAt: Date;
}): Promise<DispatchedBackupSchedule | null> {
  if (schedule.nextRunAt === null) {
    // An edit made before schedule updates were serialized can leave an active
    // row without an occurrence. Resume its cron without inventing a missed run.
    await prisma.backupSchedule.updateMany({
      where: { id: schedule.id, status: "ACTIVE", nextRunAt: null, cronExpression: schedule.cronExpression, updatedAt: schedule.updatedAt },
      data: { nextRunAt: computeNextRun(schedule.cronExpression) },
    });
    return null;
  }
  if (!schedule.createdById) {
    await recordScheduleRun(schedule.id, t("backend.backup.scheduleSkippedNoCreator"), schedule.updatedAt);
    return null;
  }
  if (!isBackupType(schedule.backupType)) {
    await recordScheduleRun(schedule.id, `Skipped: invalid backup type ${schedule.backupType}`, schedule.updatedAt);
    return null;
  }
  const backupType = schedule.backupType;
  const createdById = schedule.createdById;

  const note = schedule.note
    ? `${schedule.note} (scheduled: ${schedule.name})`
    : `Scheduled backup: ${schedule.name}`;

  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const claimed = await tx.backupSchedule.updateMany({
      where: { id: schedule.id, status: "ACTIVE", createdById, updatedAt: schedule.updatedAt, nextRunAt: schedule.nextRunAt,
        teamId: schedule.teamId ?? null, backupType, name: schedule.name, note: schedule.note, cronExpression: schedule.cronExpression },
      data: { nextRunAt: computeNextRun(schedule.cronExpression), lastRunAt: now, runCount: { increment: 1 } },
    });
    if (claimed.count === 0) return null;
    if (!await canCreatePlatformBackup(createdById, tx)) {
      await tx.backupSchedule.update({ where: { id: schedule.id }, data: { lastResult: t("backend.execution.ownerInactive") } });
      return null;
    }
    const backup = await createBackupRecord({ type: backupType, createdBy: createdById, teamId: schedule.teamId ?? null, scheduleId: schedule.id, note }, tx);
    const job = await enqueueJob({
      type: BACKUP_CREATE_JOB_TYPE,
      title: `Scheduled backup: ${schedule.name}`,
      payload: {
        backupId: backup.id,
        scheduleId: schedule.id,
        teamId: schedule.teamId ?? null,
      },
      createdBy: createdById,
      teamId: schedule.teamId,
      maxAttempts: 1,
    }, tx);
    await tx.backupSchedule.update({
      where: { id: schedule.id },
      data: { lastResult: `Backup task ${backup.id} triggered (job ${job.id})` },
    });
    return { scheduleId: schedule.id, backupRecordId: backup.id, jobId: job.id };
  });
}

/* ── Description helper (re-export for UI) ───────────────── */

export { computeNextRun };
