/**
 * Dispatches due SyncJob rows (schedule + lastSyncAt) every minute.
 * Execution reuses executeSyncJob (CAS RUNNING + rsync/tar).
 */
import { prisma } from "@/lib/db";
import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import { beginJobWork, runIntervalTick, type IntervalTick } from "@/lib/job/drain";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";

import { isSyncJobDue } from "./schedule";
import { SYNC_CANCELLED_RESULT } from "./cancel";
import { executeSyncJob, reclaimStaleRunningSyncJobs } from "./service-runtime";

const logger = createLogger("sync-schedule-worker");
const INTERVAL_MS = 60_000;
/**
 * How many due jobs one tick dispatches at a time.
 *
 * Dispatch used to be strictly sequential, so a tick's wall-clock was the SUM of
 * every due rsync. With `take: 100` and jobs that run for minutes, one tick could
 * outlast many interval periods; `state.running` then made every later tick a
 * no-op, and the jobs at the tail of the queue starved behind the head.
 *
 * Kept small on purpose: each running sync is an rsync/tar process plus an SSH
 * session, so this is a fan-out bound, not a throughput dial. Matches the most
 * targets one command runs at once (clampRolloutConcurrency).
 */
const DISPATCH_CONCURRENCY = 5;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:sync-schedule:${process.pid}`;

const syncScheduleWorker = createSingletonIntervalWorker({
  globalKey: "__vcontrolhubSyncScheduleWorker",
  resolveIntervalMs: () => INTERVAL_MS,
  tick: (_state, reason) => {
    void runSyncScheduleWorkerOnce(reason).catch((e) =>
      logger.error(reason === "startup" ? "sync schedule startup failed" : "sync schedule tick failed", e),
    );
  },
  onStarted: () => {
    logger.info("sync schedule worker started", { workerId: WORKER_ID, intervalMs: INTERVAL_MS });
  },
});

type DueJob = {
  id: string;
  schedule: string | null;
  lastSyncAt: Date | null;
  status: string;
  name: string;
};

/**
 * When each failed job last tried to run. A failure leaves lastSyncAt alone,
 * so a failed job stayed due and was retried on every tick — a FAILED log and
 * another connection to its servers a minute — until it succeeded. Its failed
 * attempt now counts as the occurrence: it waits for the next one (a manual run
 * is always available). Only ERROR jobs need the lookup: a job whose last run
 * succeeded has a lastSyncAt after that run's log started.
 */
async function lastFailedAttempts(jobs: Array<{ id: string; status: string; lastSyncResult?: string | null }>): Promise<Map<string, Date>> {
  // A cancelled run counts as its occurrence too: the job is idle again, and starting it over on the next
  // tick would undo the cancel.
  const ids = jobs.filter((job) => job.status === "ERROR" || job.lastSyncResult === SYNC_CANCELLED_RESULT).map((job) => job.id);
  if (ids.length === 0) return new Map();
  const rows = await prisma.syncLog.groupBy({
    by: ["syncJobId"],
    where: { syncJobId: { in: ids } },
    _max: { startedAt: true },
  });
  return new Map(rows.flatMap((row) => (row._max.startedAt ? [[row.syncJobId, row._max.startedAt] as const] : [])));
}

function dueAfterAttempt(job: Parameters<typeof isSyncJobDue>[0], attemptedAt: Date | undefined): boolean {
  const last = attemptedAt && (!job.lastSyncAt || job.lastSyncAt < attemptedAt) ? attemptedAt : job.lastSyncAt;
  return isSyncJobDue({ ...job, lastSyncAt: last });
}

/**
 * Dispatch one due job under its own advisory lock. Returns whether it ran, and
 * never throws: one failed sync must not abort the rest of the batch.
 */
async function dispatchOne(job: DueJob, reason: string, canClaim: () => boolean): Promise<boolean> {
  const release = await tryAcquireAdvisoryLock("sync-schedule", job.id);
  if (!release) return false;
  try {
    if (!canClaim()) return false;
    const fresh = await prisma.syncJob.findUnique({
      where: { id: job.id },
      select: { schedule: true, lastSyncAt: true, createdAt: true, status: true, updatedAt: true, lastSyncResult: true },
    });
    if (!fresh || !canClaim()) return false;
    const attempts = await lastFailedAttempts([{ id: job.id, status: fresh.status, lastSyncResult: fresh.lastSyncResult }]);
    if (!dueAfterAttempt(fresh, attempts.get(job.id)) || !canClaim()) return false;
    logger.info("dispatching scheduled sync job", {
      workerId: WORKER_ID,
      jobId: job.id,
      name: job.name,
      schedule: job.schedule,
      reason,
    });
    // Release the advisory lock as soon as executeSyncJob's CAS has claimed
    // the row RUNNING — mutual exclusion then rests on the RUNNING state (the
    // findMany above only picks IDLE/ERROR), so the rsync no longer holds one
    // of the 2-4 shared advisory-lock connections for its whole duration.
    // release() is idempotent, so the finally below is a safe no-op.
    await executeSyncJob(job.id, { onClaimed: release, expectedOccurrence: { schedule: fresh.schedule, lastSyncAt: fresh.lastSyncAt, updatedAt: fresh.updatedAt } });
    return true;
  } catch (error) {
    logger.error("scheduled sync job failed", {
      jobId: job.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  } finally {
    await release();
  }
}

const SCHEDULE_SCAN_PAGE = 500;

const active = new Map<string, Promise<boolean>>();
const queued = new Set<string>();
let cleanup: ReturnType<typeof beginJobWork> | undefined;

// Remote cleanup can outlast several scans. Share one cleanup across those
// scans, but let a restarted worker take over after the old deadline expires.
async function cleanStaleJobs() {
  if (cleanup && !cleanup.deadline.aborted) return;
  const work = beginJobWork();
  cleanup = work;
  try {
    const ids = await reclaimStaleRunningSyncJobs();
    if (ids.length) logger.warn("reclaimed stale RUNNING sync jobs", { count: ids.length, ids });
  } catch (error) {
    logger.error("stale sync cleanup failed", { error: String(error) });
  } finally {
    if (cleanup === work) cleanup = undefined;
    work.finish();
  }
}

export async function runSyncScheduleWorkerOnce(reason = "manual"): Promise<number> {
  const count = await runIntervalTick(
    syncScheduleWorker.getState(),
    tick => dispatchDueJobs(reason, tick),
    () => logger.warn("sync schedule tick skipped (already running)", { reason }),
  );
  return count ?? 0;
}

async function dispatchDueJobs(reason: string, { canClaim, release, stopped }: IntervalTick) {
  void cleanStaleJobs();
  const dueJobs: DueJob[] = [];
  try {
    // Whether a job is due is decided here, not in SQL, so every scheduled
    // job is read: a fixed first page (oldest lastSyncAt, where PostgreSQL
    // sorts never-run jobs last) could hold back due jobs indefinitely.

    let cursor: string | undefined;
    do {
      const page = await prisma.syncJob.findMany({
        where: {
          status: { in: ["IDLE", "ERROR"] },
          schedule: { not: null },
          // A deleted customer's jobs wait for its restoration: they could
          // only fail (their owner can no longer act for it).
          ...liveCustomerRowsWhere(),
        },
        select: {
          id: true,
          schedule: true,
          lastSyncAt: true,
          createdAt: true,
          status: true,
          name: true,
          lastSyncResult: true,
        },
        orderBy: { id: "asc" },
        take: SCHEDULE_SCAN_PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (!canClaim()) return 0;
      const attempts = await lastFailedAttempts(page);
      if (!canClaim()) return 0;
      dueJobs.push(...page.filter(job => !queued.has(job.id) && dueAfterAttempt(job, attempts.get(job.id))));
      cursor = page.length === SCHEDULE_SCAN_PAGE ? page[page.length - 1]!.id : undefined;
    } while (cursor);
    // Never-run jobs first, then the longest waiting.
    dueJobs.sort((a, b) => (a.lastSyncAt?.getTime() ?? -Infinity) - (b.lastSyncAt?.getTime() ?? -Infinity));
    for (const job of dueJobs) queued.add(job.id);
  } finally {
    release();
  }

  const work: Promise<boolean>[] = [];
  const closed = Promise.withResolvers<void>();
  const wake = () => closed.resolve();
  stopped.addEventListener("abort", wake, { once: true });
  try {
    for (const job of dueJobs) {
      while (active.size >= DISPATCH_CONCURRENCY && canClaim()) {
        await Promise.race([...active.values(), closed.promise]);
      }
      if (!canClaim()) break;
      const transfer = dispatchOne(job, reason, canClaim).catch(error => {
        logger.error("sync dispatch failed", { jobId: job.id, error: String(error) });
        return false;
      }).finally(() => { active.delete(job.id); queued.delete(job.id); });
      active.set(job.id, transfer);
      work.push(transfer);
    }
  } finally {
    stopped.removeEventListener("abort", wake);
    // Dispatched transfers own their reservations until they settle.
    for (const job of dueJobs.slice(work.length)) queued.delete(job.id);
  }
  return (await Promise.all(work)).filter(Boolean).length;
}

export async function startSyncScheduleWorker() {
  return (await syncScheduleWorker.start()).state;
}

export function stopSyncScheduleWorkerForTests() {
  syncScheduleWorker.stopForTests();
}
