import { prisma } from "@/lib/db";
import { config } from "@/lib/config/env";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { hasActiveJob } from "@/lib/job/active-job";
import { computeLeaseMs } from "@/lib/job/lease";
import { enqueueJob } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import type { SingletonIntervalWorkerState } from "@/lib/workers/singleton-interval-worker";
import { AI_OPS_SCAN_JOB_TYPE, type AiOpsMode } from "./types";

export const logger = createLogger("ai-ops-scan-worker");

export const AI_OPS_SCAN_LEASE_MS = computeLeaseMs("ai-ops-scan");
export const AI_OPS_SCAN_QUEUE_POLL_MS = 15_000;
export const AI_OPS_SCAN_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:ai-ops-scan:${process.pid}`;

export type AiOpsScanWorkerState = SingletonIntervalWorkerState & { dailyDueAt?: number };
// Same singleton state as the interval workers, but driven by a setTimeout chain toward the next daily slot (scheduleNextAiOpsScan).
export const AI_OPS_SCAN_STATE_KEY = "__vcontrolhubAiOpsScanWorker";

export async function readScanJobStatus(id: string) {
  const job = await prisma.job.findFirst({
    where: { id, type: AI_OPS_SCAN_JOB_TYPE },
    select: { status: true, result: true },
  });
  const result = job?.result;
  const logId = result && typeof result === "object" && !Array.isArray(result) && typeof result.logId === "string"
    ? result.logId : null;
  return { jobStatus: job?.status ?? null, logId };
}

/** Queue a scan for the worker; null when one is already pending or running. */
export async function requestAiOpsScan(reason: string, notes?: string | null, triggeredById?: string, mode?: AiOpsMode) {
  return enqueueScanJob(reason, notes, triggeredById, mode);
}

export async function enqueueScanJob(reason: string, notes?: string | null, triggeredById?: string, mode?: AiOpsMode, scheduledDay?: string) {
  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "ai-ops-scan-enqueue", "global");
    if (scheduledDay) {
      const key = "ai.ops.lastScheduledDay";
      const previous = await tx.setting.findUnique({ where: { key }, select: { value: true } });
      if (previous && previous.value >= scheduledDay) return null;
      await tx.setting.upsert({ where: { key }, create: { key, value: scheduledDay }, update: { value: scheduledDay } });
    } else if (await hasActiveJob(AI_OPS_SCAN_JOB_TYPE, tx)) return null;
    return await enqueueJob({
      type: AI_OPS_SCAN_JOB_TYPE,
      title: "AI ops daily scan",
      createdBy: triggeredById,
      payload: {
        reason,
        ...(scheduledDay && { scheduledDay }),
        ...(mode && { mode }),
        requestedAt: new Date().toISOString(),
        ...(notes ? { notes } : {}),
      },
      priority: -2, // Below user-triggered scans but above nightly snapshots
      maxAttempts: 2,
    }, tx);
  });
}
