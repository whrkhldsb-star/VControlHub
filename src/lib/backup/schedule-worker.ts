import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { appTimeZoneDateKey, startOfDayInAppTimeZone, wallClockInAppTimeZone } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";
import { enqueueTickIfIdle } from "@/lib/job/active-job";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { enqueueJob } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { BACKUP_SCHEDULE_TICK_MS } from "./schedule-policy";
import { dispatchDueSchedule } from "./schedule-service";

const logger = createLogger("backup-schedule-worker");
const workerId = `${config.app.hostname || "vcontrolhub"}:backup-schedule:${process.pid}`;
export const BACKUP_SCHEDULE_TICK_JOB_TYPE = "backup-schedule.tick";

async function dispatchDueScheduleRow(schedule: Parameters<typeof dispatchDueSchedule>[0], signal: AbortSignal): Promise<boolean> {
  // dispatchDueSchedule claims the occurrence and creates the record and job
  // in one transaction; null means another worker claimed it first.
  const dispatched = await dispatchDueSchedule(schedule, signal);
  if (!dispatched && schedule.nextRunAt && schedule.createdById) {
    logger.info("Backup schedule already claimed by another worker, skipping duplicate dispatch", {
      scheduleId: schedule.id,
      name: schedule.name,
    });
  }
  return Boolean(dispatched);
}

/** Once per application-time-zone day, enqueue a platform backup.retention job so offsite retentionDays is applied. */
async function maybeEnqueueOffsiteRetentionTick(): Promise<{
  enqueued: boolean;
  skipped?: string;
  jobId?: string;
}> {
  try {
    const now = new Date();
    const dayKey = appTimeZoneDateKey(now);
    const title = `Offsite retention ${dayKey}`;
    const existing = await prisma.job.findFirst({
      where: {
        type: "backup.retention",
        title,
        createdAt: { gte: startOfDayInAppTimeZone(now) },
      },
      select: { id: true },
    });
    if (existing) return { enqueued: false, skipped: "already-today", jobId: existing.id };
    // Offsite objects only: local records are pruned per customer after each
    // scheduled backup, and a platform-wide local prune is refused by design.
    const job = await enqueueJob({
      type: "backup.retention",
      title,
      payload: { offsiteOnly: true, teamId: null },
      createdBy: null,
      teamId: null,
      maxAttempts: 1,
    });
    return { enqueued: true, jobId: job.id };
  } catch (error) {
    logger.warn("failed to enqueue daily offsite retention tick", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      enqueued: false,
      skipped: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Enqueue one durable catch-up upload during the configured application-time-zone hour. */
async function maybeEnqueueOffsiteUploadTick(now = new Date()): Promise<{
  enqueued: boolean;
  skipped?: string;
  jobId?: string;
}> {
  try {
    const { loadOffsiteConfig } = await import("@/lib/settings/offsite");
    const offsite = await loadOffsiteConfig();
    if (!offsite.enabled) return { enqueued: false, skipped: "offsite-disabled" };
    // The window hour is a wall-clock hour in the application time zone, the
    // same clock the settings page and every schedule use.
    if (wallClockInAppTimeZone(now).hour !== offsite.dailyWindowHour) {
      return { enqueued: false, skipped: "outside-daily-window" };
    }
    const dayKey = appTimeZoneDateKey(now);
    const title = `Offsite upload ${dayKey}`;
    const existing = await prisma.job.findFirst({
      where: { type: "backup.offsite-sync", title },
      select: { id: true },
    });
    if (existing) return { enqueued: false, skipped: "already-today", jobId: existing.id };
    const job = await enqueueJob({
      type: "backup.offsite-sync",
      title,
      payload: { requestedAt: now.toISOString(), dailyWindowHour: offsite.dailyWindowHour },
      createdBy: null,
      teamId: null,
      maxAttempts: 3,
    });
    return { enqueued: true, jobId: job.id };
  } catch (error) {
    logger.warn("failed to enqueue daily offsite upload", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { enqueued: false, skipped: error instanceof Error ? error.message : String(error) };
  }
}

async function dispatchDueBackupSchedules(reason: string, signal: AbortSignal) {
  const dueSchedules = await prisma.backupSchedule.findMany({
    where: {
      status: "ACTIVE",
      OR: [{ nextRunAt: { lte: new Date() } }, { nextRunAt: null }],
      // A soft-deleted customer's schedules kept producing (and uploading)
      // backups every period; VPS schedules already filtered this.
      AND: [liveCustomerRowsWhere()],
    },
    take: 500, // >500 due schedules in one tick is anomalous
  });

  let dispatchedCount = 0;
  let dispatchFailures = 0;
  for (const schedule of dueSchedules) {
    signal.throwIfAborted();
    try {
      const dispatched = await dispatchDueScheduleRow(schedule, signal);
      if (dispatched) dispatchedCount += 1;
    } catch (error) {
      if (error instanceof LeaseLostError || signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Backup schedule dispatch failed", {
        reason,
        scheduleId: schedule.id,
        error: message,
      });
      // The dispatch transaction rolled back. Leave this occurrence due for the next tick.
      dispatchFailures += 1;
    }
  }

  if (dispatchFailures) throw new Error(encodeStructuredMessage({ code: "backend.stored.backupDispatchFailed", params: { count: dispatchFailures } }));
  return { dispatched: dispatchedCount, observed: dueSchedules.length };
}

const worker = defineJob({
  type: BACKUP_SCHEDULE_TICK_JOB_TYPE,
  workerId,
  globalKey: "__vcontrolhubBackupScheduleWorker",
  intervalMs: BACKUP_SCHEDULE_TICK_MS,
  leaseMs: computeLeaseMs("backup-schedule"),
  retryAfterMs: 60_000,
  keepLatest: 50,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.backupSchedules" }),
  beforePoll: reason => enqueueTickIfIdle({
    type: BACKUP_SCHEDULE_TICK_JOB_TYPE,
    title: "Backup schedule dispatch tick",
    lockNamespace: "backup-schedule-enqueue",
    priority: -5,
    maxAttempts: 3,
  }, reason),
  async run({ reason, signal }) {
    signal.throwIfAborted();
    const offsiteRetentionTick = await maybeEnqueueOffsiteRetentionTick();
    signal.throwIfAborted();
    const offsiteUploadTick = await maybeEnqueueOffsiteUploadTick();
    signal.throwIfAborted();
    const schedules = await dispatchDueBackupSchedules(reason, signal);
    return { result: { offsiteRetentionTick, offsiteUploadTick, ...schedules } };
  },
  afterFailure(job, error, reason) {
    logger.error("Backup schedule tick job failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping backup schedule tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("backup-schedule durable job worker started", { intervalMs, workerId });
  },
});

export async function runBackupScheduleTickJobWorkerOnce(reason = "manual") {
  try {
    return await worker.runNext(reason);
  } catch (error) {
    logger.error("Backup schedule tick failed", { reason, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

export async function startBackupScheduleWorker() {
  return (await worker.startWorker()).state;
}

export const stopBackupScheduleWorkerForTests = worker.stop;
