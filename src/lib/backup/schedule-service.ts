import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { prisma } from "@/lib/db";
import type { BackupRecord } from "@prisma/client";
import { collectOptionPages } from "@/lib/db/collect-option-pages";
import { activeCustomerTeamWhere, isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { computeNextRun } from "@/lib/scheduled-task/service";
import { isBackupType, type BackupType } from "./service-types";
import { backupOccurrenceWhere, validateCronExpression, validateScheduleName, type BackupOccurrence } from "./schedule-policy";
import { canCreatePlatformBackup, createBackupRecord } from "./service-crud";
import { backupRecordScope } from "./policy-summary";
import { enqueueBackupExecutor } from "./job-link";
import { t } from "@/lib/i18n/service-translations";

/* ── Types ────────────────────────────────────────────────── */

export type BackupScheduleStatus = "ACTIVE" | "PAUSED" | "DISABLED";

export type CreateBackupScheduleInput = {
  name: string;
  cronExpression: string;
  backupType: BackupType;
  drillAfterBackup?: boolean;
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

export { validateCronExpression };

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
  const name = validateScheduleName(input.name);
  const note = input.note?.trim() || null;
  if (note && note.length > 500) throw new ValidationError(t("backend.backup.noteTooLong"));

  return prisma.backupSchedule.create({
    data: {
      name,
      cronExpression,
      backupType,
      drillAfterBackup: input.drillAfterBackup ?? false,
      note,
      retentionDays,
      createdById: input.createdById ?? null,
      teamId: input.teamId ?? null,
      nextRunAt: computeNextRun(cronExpression),
    },
    include: { creator: { select: { username: true, displayName: true } } },
  });
}

function scheduleScope(session?: TeamSession) {
  if (!session) return {};
  // Administrators manage platform schedules across customer selections.
  return activeCustomerTeamWhere(isGlobalTeamManager(session) ? { ...session, currentTeamId: null } : session);
}

export async function listBackupSchedules(limit: number | "all" = 200, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  const query = (page: { take: number; skip?: number; cursor?: { id: string } }) => prisma.backupSchedule.findMany({
    where: scheduleScope(session),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...page,
    include: { creator: { select: { username: true, displayName: true, status: true, mustChangePassword: true } } },
  });
  return limit === "all" ? collectOptionPages(query) : query({ take: limit });
}

/**
 * The newest backup each schedule produced, as its record says now: waiting, running, completed (with its size) or
 * failed (with why). A schedule's own `lastResult` only says that it queued one.
 */
export async function latestScheduledBackups(scheduleIds: string[], session?: TeamSession) {
  type Run = Pick<BackupRecord, "id" | "status" | "fileSize" | "errorMessage" | "createdAt" | "completedAt"> & { scheduleId: string };
  if (!scheduleIds.length) return new Map<string, Run>();
  const rows = await prisma.$queryRaw<Run[]>`
    SELECT DISTINCT ON ("scheduleId") id, "scheduleId", status, "fileSize", "errorMessage", "createdAt", "completedAt"
    FROM backup_records WHERE (${backupRecordScope(session).sql}) AND "scheduleId" = ANY(${scheduleIds}::text[])
    ORDER BY "scheduleId", "createdAt" DESC, id DESC`;
  return new Map(rows.map(row => [row.scheduleId, row]));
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
    if (input.name !== undefined) data.name = validateScheduleName(input.name);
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
    if (input.drillAfterBackup !== undefined) data.drillAfterBackup = input.drillAfterBackup;
    if (input.status !== undefined) {
      if (!["ACTIVE", "PAUSED", "DISABLED"].includes(input.status)) {
        throw new ValidationError(t("backend.backup.statusInvalid"));
      }
      data.status = input.status;
    }
    // A schedule whose creator was deleted/disabled is skipped every minute; the
    // caller takes it over so it runs with a live account again.
    if (input.claimOwnership && session?.userId) data.createdById = session.userId;
    if ((input.status ?? existing.status) !== "ACTIVE") data.nextRunAt = null;
    else if (input.cronExpression !== undefined || existing.status !== "ACTIVE" || !existing.nextRunAt) data.nextRunAt = computeNextRun(cronExpression);
    return tx.backupSchedule.update({
      where: { id, ...scheduleScope(session), teamId: existing.teamId ?? null },
      data,
      include: { creator: { select: { username: true, displayName: true } } },
    });
  });
}

export async function deleteBackupSchedule(id: string, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  const existing = await getBackupSchedule(id, session);
  if (!existing) throw new NotFoundError(t("backend.backup.scheduleNotFound"));
  return prisma.backupSchedule.delete({ where: { id, ...scheduleScope(session), teamId: existing.teamId ?? null }, select: { id: true, teamId: true } });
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
      lastResult: limitStoredMessage(result, 500),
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
export async function dispatchDueSchedule(schedule: BackupOccurrence & {
  note: string | null;
  teamId?: string | null;
  retentionDays: number | null;
}, signal?: AbortSignal): Promise<DispatchedBackupSchedule | null> {
  signal?.throwIfAborted();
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
    await recordScheduleRun(schedule.id, encodeStructuredMessage({ code: "backend.backup.scheduleSkippedNoCreator" }), schedule.updatedAt);
    return null;
  }
  if (!isBackupType(schedule.backupType)) {
    await recordScheduleRun(schedule.id, encodeStructuredMessage({ code: "backend.stored.backupTypeInvalid", params: { type: schedule.backupType } }), schedule.updatedAt);
    return null;
  }
  const backupType = schedule.backupType;
  const createdById = schedule.createdById;

  const note = schedule.note
    ? `${schedule.note} (scheduled: ${schedule.name})`
    : `Scheduled backup: ${schedule.name}`;

  return prisma.$transaction(async (tx) => {
    signal?.throwIfAborted();
    const now = new Date();
    const claimed = await tx.backupSchedule.updateMany({
      where: { ...backupOccurrenceWhere(schedule), teamId: schedule.teamId ?? null, note: schedule.note },
      data: { nextRunAt: computeNextRun(schedule.cronExpression), lastRunAt: now, runCount: { increment: 1 } },
    });
    if (claimed.count === 0) return null;
    if (!await canCreatePlatformBackup(createdById, tx)) {
      await tx.backupSchedule.update({ where: { id: schedule.id }, data: { lastResult: encodeStructuredMessage({ code: "backend.execution.ownerInactive" }) } });
      return null;
    }
    const backup = await createBackupRecord({ type: backupType, createdBy: createdById, teamId: schedule.teamId ?? null, scheduleId: schedule.id, note }, tx);
    signal?.throwIfAborted();
    const job = await enqueueBackupExecutor(tx, backup, `Scheduled backup: ${schedule.name}`, createdById, schedule.id);
    await tx.backupSchedule.update({
      where: { id: schedule.id },
      data: { lastResult: encodeStructuredMessage({ code: "backend.stored.backupTriggered", params: { id: backup.id, job: job.id } }) },
    });
    signal?.throwIfAborted();
    return { scheduleId: schedule.id, backupRecordId: backup.id, jobId: job.id };
  });
}
