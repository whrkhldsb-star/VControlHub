/**
 * Cost tracking — the daily run.
 *
 * Once a business day has closed, one job writes the servers' monthly fees for its month and checks the budgets as of
 * that day. A ledger change on a closed day leaves a marker (`markCostDaysChanged`); the next tick checks that day's
 * budgets again and clears it.
 */
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { APP_TIME_ZONE, appTimeZoneDateKey, shiftAppTimeZoneDay, startOfDayInAppTimeZone, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { DIRTY_DAY_PREFIX } from "./service-snapshots";
import { isCalendarDate } from "./calendar-date";
import { z } from "zod";
import { activeJobClaim } from "@/lib/job/claim-context";
import { type Prisma } from "@prisma/client";

import { config } from "@/lib/config/env";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { enqueueJob } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";

import { checkBudgetAlerts, syncServerMonthlyCosts } from "./service";

const logger = createLogger("cost-snapshot-worker");

export const COST_SNAPSHOT_JOB_TYPE = "cost.snapshot";
const COST_SNAPSHOT_INTERVAL_MS = 60_000;
const COST_SNAPSHOT_LEASE_MS = computeLeaseMs("cost-snapshot");
const COST_SNAPSHOT_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:cost-snapshot:${process.pid}`;

const FAILED_DAY_RETRY_BACKOFF_MS = 30 * 60 * 1000;

/** Reuse the most recent failed checkpoint for each uncovered, closed day. */
export async function recoverFailedSnapshotDays(tx: Prisma.TransactionClient, now: Date, lastClosedDay: string, retryCutoff: Date) {
  const unfinished = await tx.$queryRaw<{ id: string }[]>`WITH days AS (
    SELECT id, status, "updatedAt", COALESCE(payload->>'targetDay', to_char(
      COALESCE((payload->>'requestedAt')::timestamptz, "createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${APP_TIME_ZONE}, 'YYYY-MM-DD')) AS day
    FROM jobs WHERE type = ${COST_SNAPSHOT_JOB_TYPE}
  ), uncovered AS (
    SELECT DISTINCT ON (day) id, day, "updatedAt" FROM days f WHERE f.status IN ('FAILED','CANCELLED')
    AND f.day <= ${lastClosedDay} AND NOT EXISTS (SELECT 1 FROM days covered WHERE covered.day = f.day AND covered.status IN ('COMPLETED','PENDING','RUNNING'))
    ORDER BY day, "updatedAt" DESC, id DESC
  ) SELECT id FROM uncovered WHERE "updatedAt" <= ${retryCutoff} ORDER BY day, id LIMIT 30`;
  if (unfinished.length) await tx.job.updateMany({
    where: { id: { in: unfinished.map(row => row.id) }, status: { in: ["FAILED", "CANCELLED"] } },
    // Leave the step checkpoint in `result` in place.
    data: { status: "PENDING", attempts: 0, availableAt: now, startedAt: null, completedAt: null,
      cancelledAt: null, workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null, errorMessage: null },
  });
}

async function enqueueCostSnapshotJob(reason: string) {
  await prisma.$transaction(async tx => {
    await lockForTransaction(tx, "cost-snapshot-enqueue", "global");
    const now = new Date();
    const lastClosed = shiftAppTimeZoneDay(now, -1);
    const today = appTimeZoneDateKey(lastClosed);
    const retryCutoff = new Date(now.getTime() - FAILED_DAY_RETRY_BACKOFF_MS);
    await recoverFailedSnapshotDays(tx, now, today, retryCutoff);

    // Track the latest consecutive completed day instead of skipping over gaps left by failures.
    const completedRows = await tx.job.findMany({
      where: { type: COST_SNAPSHOT_JOB_TYPE, status: "COMPLETED" },
      orderBy: [{ completedAt: "desc" }, { id: "desc" }],
      take: 90,
      select: { payload: true, createdAt: true },
    });
    const completedDays = new Set(completedRows.map((row) => jobTargetDay(row.payload, row.createdAt)));
    let lastDay: string | null = null;
    if (completedRows.length > 0) {
      const sorted = [...completedDays].sort();
      let cursorDay = sorted[0]!;
      while (cursorDay <= today && completedDays.has(cursorDay)) {
        lastDay = cursorDay;
        cursorDay = appTimeZoneDateKey(shiftAppTimeZoneDay(zonedDateTimeToDate(cursorDay + "T12:00"), 1));
      }
    }
    if (lastDay === today) return;
    let day = lastClosed;
    if (lastDay && lastDay < today) {
      day = shiftAppTimeZoneDay(zonedDateTimeToDate(lastDay + "T12:00"), 1);
    } else if (!lastDay) {
      // An installation can fail its first job before any completes.
      const first = await tx.job.findFirst({ where: { type: COST_SNAPSHOT_JOB_TYPE }, orderBy: { createdAt: "asc" },
        select: { payload: true, createdAt: true } });
      if (first && jobTargetDay(first.payload, first.createdAt) < today) day = zonedDateTimeToDate(jobTargetDay(first.payload, first.createdAt) + "T12:00");
    }
    for (; appTimeZoneDateKey(day) <= today; day = shiftAppTimeZoneDay(day, 1)) {
      const targetDay = appTimeZoneDateKey(day);
      const start = startOfDayInAppTimeZone(day), end = shiftAppTimeZoneDay(day, 1);
      // Any existing job covers the day here. Recovery above resumes failed checkpoints
      // in bounded batches, including the ones still in backoff or beyond today's batch.
      const existing = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM jobs WHERE type = ${COST_SNAPSHOT_JOB_TYPE}
        AND (payload->>'targetDay' = ${targetDay}
          OR (payload->>'targetDay' IS NULL AND payload->>'requestedAt' >= ${start.toISOString()} AND payload->>'requestedAt' < ${end.toISOString()})
          OR (payload->>'targetDay' IS NULL AND payload->>'requestedAt' IS NULL AND "createdAt" >= ${start} AND "createdAt" < ${end}))
        LIMIT 1`;
      if (existing.length) continue;
      await enqueueJob({
        type: COST_SNAPSHOT_JOB_TYPE,
        title: "Sync server monthly fees and check budgets",
        payload: { reason, requestedAt: day.toISOString(), targetDay },
        priority: -3, maxAttempts: 2,
      }, tx);
    }
  }, { timeout: 120_000 });
}

function jobTargetDay(payload: Prisma.JsonValue, createdAt: Date): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    if (typeof payload.targetDay === "string" && isCalendarDate(payload.targetDay)) return payload.targetDay;
    if (typeof payload.requestedAt === "string") return appTimeZoneDateKey(new Date(payload.requestedAt));
  }
  return appTimeZoneDateKey(createdAt);
}

/** Check the budgets of closed days whose ledger changed again. A marker rewritten meanwhile stays for the next tick. */
export async function refreshChangedDays() {
  const markers = await prisma.setting.findMany({
    where: { key: { startsWith: DIRTY_DAY_PREFIX, lt: DIRTY_DAY_PREFIX + appTimeZoneDateKey() } },
    orderBy: { key: "asc" }, take: 5, select: { key: true, value: true },
  });
  for (const { key, value } of markers) {
    const day = key.slice(DIRTY_DAY_PREFIX.length);
    if (!isCalendarDate(day)) continue;
    // Budget receipts dedupe the alerts of a check that runs twice.
    await checkBudgetAlerts(zonedDateTimeToDate(`${day}T12:00`));
    await prisma.setting.deleteMany({ where: { key, value } });
  }
}

/** What a failed budget check leaves for the retry: the fees it has written already. */
const checkpoint = z.object({
  day: z.string(),
  monthlySync: z.object({ month: z.string(), synced: z.number(), skipped: z.number() }),
});

const worker = defineJob({
  type: COST_SNAPSHOT_JOB_TYPE,
  workerId: COST_SNAPSHOT_WORKER_ID,
  globalKey: "__vcontrolhubCostSnapshotWorker",
  intervalMs: COST_SNAPSHOT_INTERVAL_MS,
  leaseMs: COST_SNAPSHOT_LEASE_MS,
  retryAfterMs: 60 * 60_000,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.costSync" }),
  drainOnTick: true,
  async beforePoll(reason) {
    await enqueueCostSnapshotJob(reason);
    await refreshChangedDays();
  },
  async run({ job, claim, signal, reason }) {
    const day = jobTargetDay(job.payload, job.createdAt);
    if (day >= appTimeZoneDateKey()) {
      // An older scheduler can already have queued an open day. Wait for midnight.
      return { deferUntil: shiftAppTimeZoneDay(zonedDateTimeToDate(day + "T12:00"), 1) };
    }
    const prior = checkpoint.safeParse(job.result);
    const { month, synced, skipped } = prior.success && prior.data.day === day
      ? prior.data.monthlySync
      : await syncServerMonthlyCosts(day.slice(0, 7));
    const monthlySync = { month, synced, skipped };
    signal.throwIfAborted();
    const alerts = await checkBudgetAlerts(zonedDateTimeToDate(`${day}T12:00`)).catch(async (error: unknown) => {
      signal.throwIfAborted();
      const saved = await prisma.job.updateMany({
        where: { ...activeJobClaim(claim.id, claim.workerId, claim.attempts), leaseExpiresAt: { gt: new Date() } },
        data: { result: { day, monthlySync } },
      });
      if (!saved.count) throw new LeaseLostError(job.id);
      throw error;
    });
    signal.throwIfAborted();
    const { checked, triggered, notificationsSent } = alerts;
    const result = { day, monthlySync, budgetAlerts: { checked, triggered, notificationsSent }, reason };
    return { result, afterComplete: () => logger.info("Cost daily run finished", result) };
  },
  afterFailure(job, error, reason) {
    logger.error("Cost snapshot failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onStarted(intervalMs) {
    logger.info("Cost snapshot durable job worker started", { workerId: COST_SNAPSHOT_WORKER_ID, intervalMs });
  },
  onBusy(reason) {
    logger.warn("Skipping cost snapshot tick because a previous tick is still running", { reason });
  },
});

export function runCostSnapshotWorkerOnce(reason = "manual", drain = false) {
  return worker.runNext(reason, drain);
}

export async function startCostSnapshotWorker() {
  return (await worker.startWorker()).state;
}

export const stopCostSnapshotWorkerForTests = worker.stop;
