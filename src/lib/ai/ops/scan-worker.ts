/**
 * Smart AI ops — daily scan worker.
 *
 * Schedules a `ai.ops.scan` durable job for the next 02:00 in APP_TIME_ZONE
 * (the deployment's wall clock, not the host's local zone — see
 * src/lib/datetime/time-zone.ts). The scan logic
 * (calling the AI provider, collecting findings) is intentionally
 * minimal for v1: it surfaces known system-health signals (CPU, memory,
 * disk, alert-rule noise) and writes a `AiOpsLog` row so the UI has
 * findings and optionally asks the configured AI provider to explain and
 * prioritize those facts. Provider output never expands the action allow-list.
 *
 *   - durable job type `ai.ops.scan`
 *   - claimNextJob / heartbeatJob / completeJob / failJob
 *   - next-local-time setTimeout + fire-once-on-startup
 *   - globalThis state mirror for re-entrancy
 */

import "../command-outcomes";
import { migrateLegacyProviderKeys } from "../service-crud";
import { recoverPendingKnowledgeDocuments } from "../knowledge";
import { prisma } from "@/lib/db";
import { APP_TIME_ZONE, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { getSingletonIntervalWorkerState } from "@/lib/workers/singleton-interval-worker";
import { AI_OPS_DEFAULT_SCHEDULE_HOUR, AI_OPS_SCAN_JOB_TYPE } from "./types";
import { acknowledgeableScan } from "./service";
import {
  logger,
  AI_OPS_SCAN_WORKER_ID,
  type AiOpsScanWorkerState,
  AI_OPS_SCAN_STATE_KEY,
  enqueueScanJob,
} from "./scan-queue";
import { runScanTick } from "./scan-job";

export { AI_OPS_SCAN_LEASE_MS, requestAiOpsScan } from "./scan-queue";
export { collectSystemHealthSignals, latestSnapshotPerServer } from "./scan-signals";
export { buildExplainableReport } from "./scan-analysis";

export async function runAiOpsScanWorkerOnce(
  reason = "manual",
  options?: { notes?: string | null; claimOnly?: boolean },
): Promise<boolean> {
  return runScanTick(scheduleNextAiOpsScan, reason, options);
}

export async function startAiOpsScanWorker() {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (state.started) return state;
  state.started = true;

  void migrateLegacyProviderKeys().catch(() => logger.warn("AI provider credential migration could not finish"));
  void recoverPendingKnowledgeDocuments().catch(() => logger.warn("Pending knowledge documents could not be indexed"));
  // A restart must not re-bill a provider call for a scan that just ran (the
  // worker used to fire a real scan on every boot). Skip when a scan already
  // completed within the guard window; the next scheduled slot still runs.
  void maybeRunStartupScan();
  scheduleNextAiOpsScan();

  logger.info("AI ops scan durable job worker started", {
    workerId: AI_OPS_SCAN_WORKER_ID,
    scheduleHourLocal: AI_OPS_DEFAULT_SCHEDULE_HOUR,
    timeZone: APP_TIME_ZONE,
  });
  return state;
}

/** How recently a successful scan may have completed for the startup run to skip. */
const AI_OPS_STARTUP_SKIP_WITHIN_MS = 6 * 60 * 60 * 1000;

async function maybeRunStartupScan() {
  try {
    const recent = await prisma.aiOpsLog.findFirst({
      where: {
        ...acknowledgeableScan,
        completedAt: { gte: new Date(Date.now() - AI_OPS_STARTUP_SKIP_WITHIN_MS) },
      },
      select: { id: true, completedAt: true },
      orderBy: { completedAt: "desc" },
    });
    if (recent) {
      logger.info("AI ops startup scan skipped; a scan completed recently", {
        lastCompletedAt: recent.completedAt?.toISOString() ?? null,
        withinMs: AI_OPS_STARTUP_SKIP_WITHIN_MS,
      });
      return;
    }
  } catch (error) {
    // A guard lookup failure must not suppress the scheduled scan cadence —
    // fall through and run the startup scan as before.
    logger.warn("AI ops startup-scan guard lookup failed; running startup scan", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await runAiOpsScanWorkerOnce("startup").catch((error) => {
    logger.error("AI ops scan worker tick failed", {
      reason: "startup",
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Wall-clock fields of `now` rendered in APP_TIME_ZONE, so the daily schedule
 * fires at the same civil hour regardless of the host's local zone (a UTC host
 * used to scan at 02:00 UTC = 10:00 Beijing).
 */
function wallClockInAppTimeZone(now: Date): {
  year: number;
  month: number;
  day: number;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const record: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") record[part.type] = Number(part.value);
  }
  return {
    year: record.year!,
    month: record.month!,
    day: record.day!,
  };
}

const APP_TIME_ZONE_WALL_CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

function instantOfWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
): Date | null {
  const value = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
  if (!APP_TIME_ZONE_WALL_CLOCK_RE.test(value)) return null;
  try {
    return zonedDateTimeToDate(value);
  } catch {
    // Nonexistent wall-clock time (DST spring-forward) — treat as unschedulable.
    return null;
  }
}

export function millisecondsUntilNextLocalHour(
  hour: number,
  now = new Date(),
): number {
  const { year, month, day } = wallClockInAppTimeZone(now);
  const today = instantOfWallClock(year, month, day, hour);
  if (today && today.getTime() > now.getTime()) {
    return today.getTime() - now.getTime();
  }
  // Tomorrow's wall-clock date in APP_TIME_ZONE (UTC-safe day arithmetic).
  const tomorrowUtc = new Date(Date.UTC(year, month - 1, day + 1));
  const tomorrow = instantOfWallClock(
    tomorrowUtc.getUTCFullYear(),
    tomorrowUtc.getUTCMonth() + 1,
    tomorrowUtc.getUTCDate(),
    hour,
  );
  if (tomorrow) return tomorrow.getTime() - now.getTime();
  // Unreachable for fixed-offset zones; kept so a DST edge can never wedge the
  // scheduler (a day of drift is better than no scan at all).
  return 24 * 60 * 60 * 1000;
}

/**
 * When a scan waiting for a retry becomes due. A failed scan goes back to the
 * queue for an hour later, but the worker only woke at the daily slot: the
 * retry the failure promised waited for the next day.
 */
async function nextPendingScanDelayMs(): Promise<number | null> {
  const pending = await prisma.job.findFirst({
    where: { type: AI_OPS_SCAN_JOB_TYPE, status: "PENDING" },
    orderBy: { availableAt: "asc" },
    select: { availableAt: true },
  });
  const at = pending?.availableAt instanceof Date ? pending.availableAt.getTime() : null;
  return at === null ? null : Math.max(1_000, at - Date.now());
}

function scheduleNextAiOpsScan() {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (!state.started) return;
  state.dailyDueAt ??= Date.now() + millisecondsUntilNextLocalHour(AI_OPS_DEFAULT_SCHEDULE_HOUR);
  void nextPendingScanDelayMs()
    .catch(() => null)
    .then((retryMs) => armAiOpsScanTimer(retryMs));
}

/**
 * How often the worker looks at the queue. "Scan now" queues its job from the
 * web process, which cannot wake this timer: armed once for the daily hour,
 * the worker ran a scan asked for in the morning at 02:00 the next day.
 */
const AI_OPS_SCAN_QUEUE_POLL_MS = 15_000;

function armAiOpsScanTimer(retryMs: number | null) {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (!state.started) return;
  if (state.timer) clearTimeout(state.timer);
  const dailyDueAt = state.dailyDueAt!;
  const retryDueAt = retryMs === null ? Infinity : Date.now() + retryMs;
  const delayMs = Math.max(1_000, Math.min(dailyDueAt - Date.now(), retryMs ?? Infinity, AI_OPS_SCAN_QUEUE_POLL_MS));
  state.timer = setTimeout(() => {
    state.timer = null;
    void (async () => {
      const now = Date.now();
      if (now >= dailyDueAt) {
        const { year, month, day } = wallClockInAppTimeZone(new Date(dailyDueAt));
        const scheduledDay = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        await enqueueScanJob("scheduled", undefined, undefined, undefined, scheduledDay);
        state.dailyDueAt = dailyDueAt + millisecondsUntilNextLocalHour(AI_OPS_DEFAULT_SCHEDULE_HOUR, new Date(dailyDueAt));
      } else if (now < retryDueAt) return;
      await runAiOpsScanWorkerOnce("scheduled", { claimOnly: true });
    })().catch((error) => logger.error("AI ops scan worker tick failed", { error: String(error) })).finally(scheduleNextAiOpsScan);
  }, delayMs);
  state.timer.unref?.();
}

export function stopAiOpsScanWorkerForTests() {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (state.timer) clearTimeout(state.timer);
  state.dailyDueAt = undefined;
  state.started = false;
  state.running = false;
  state.timer = null;
}
