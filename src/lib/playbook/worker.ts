import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { JobStatus, type Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { defineJob } from "@/lib/job/runner";
import { writeJobCheckpoint } from "@/lib/job/checkpoint";
import { pruneTerminalJobsByType } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import type { SingletonIntervalWorkerState } from "@/lib/workers/singleton-interval-worker";
import { reconcileTerminalPlaybookJobs } from "./service";
import {
  executePlaybookRun, LEASE_MS, PLAYBOOK_RUN_JOB_TYPE, PlaybookAuthorizationError, WORKER_ID,
} from "./worker-execution";

export { PLAYBOOK_RUN_JOB_TYPE, PlaybookAuthorizationError };
const logger = createLogger("playbook-run-worker");
// Durable playbook chains run frequently (every alert rule with playbooks can
// spawn one); keep only the newest COMPLETED rows so the jobs table stays
// bounded. FAILED/CANCELLED rows keep their 30d window via the job-maintenance
// terminal sweep (pruneTerminalJobs).
const PLAYBOOK_RUN_KEEP_LATEST = 25;

/**
 * How many playbook runs this process executes at once. A chain spends most of its time waiting for its command
 * steps, and one at a time meant a single slow playbook held every other one in the queue, including the
 * remediation an alert had just asked for. Runs of the SAME playbook still take turns: each holds that playbook's
 * `playbook-execute` advisory lock, and a second one is handed back to the queue until the first lets go.
 * Each run holds a lock connection for its lifetime, so the bound stays small.
 */
export const DEFAULT_PLAYBOOK_RUN_CONCURRENCY = 4;
const MAX_PLAYBOOK_RUN_CONCURRENCY = 16;

export function resolvePlaybookRunConcurrency(raw: string | undefined = process.env.PLAYBOOK_RUN_CONCURRENCY): number {
  const value = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isInteger(value) || value < 1) return DEFAULT_PLAYBOOK_RUN_CONCURRENCY;
  return Math.min(MAX_PLAYBOOK_RUN_CONCURRENCY, value);
}

type Payload = { runId: string };
type State = SingletonIntervalWorkerState;

function parsePayload(value: Prisma.JsonValue): Payload {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.runId !== "string" || !value.runId.trim()) {
    throw new Error(encodeStructuredMessage({ code: "backend.playbook.runNotFound" }));
  }
  return { runId: value.runId.trim() };
}

export async function processPlaybookRun(runId: string, jobId: string, signal?: AbortSignal, maxAttempts = 1, attempts?: number): Promise<{ status: "completed" | "failed"; summary: string }> {
  return executePlaybookRun({ runId, jobId, signal, maxAttempts, attempts });
}

const playbookRunWorker = defineJob({
  type: PLAYBOOK_RUN_JOB_TYPE,
  workerId: WORKER_ID,
  leaseMs: LEASE_MS,
  retryAfterMs: 5_000,
  globalKey: "__vcontrolhubPlaybookRunWorker",
  intervalMs: () => config.worker.playbookRunIntervalMs,
  concurrency: resolvePlaybookRunConcurrency,
  fillSlots: true,
  onStarted: intervalMs => logger.info("playbook run worker started", { workerId: WORKER_ID, intervalMs }),
  async run({ job, signal, reportProgress }) {
    const { runId } = parsePayload(job.payload);
    const result = await executePlaybookRun({
      runId, jobId: job.id, signal, maxAttempts: job.maxAttempts, attempts: job.attempts, renew: reportProgress,
    });
    if (result.status !== "completed") {
      return { terminalError: result.summary || encodeStructuredMessage({ code: "backend.stored.run.failed" }), result };
    }
    return { result };
  },
  async onError(error, job, claim, deadline) {
    if (error instanceof AdvisoryLockBusyError && error.namespace === "playbook-execute") {
      const { runId } = parsePayload(job.payload);
      return { settle: () => prisma.$transaction(async tx => {
        const now = new Date();
        const released = await tx.job.updateMany({
          where: { ...claim, status: "RUNNING", leaseExpiresAt: { gt: now } },
          data: {
            status: "PENDING", availableAt: new Date(now.getTime() + 5_000), attempts: { decrement: 1 },
            workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null,
          },
        });
        if (released.count) await tx.playbookRun.updateMany({ where: { id: runId, status: "running" }, data: { status: "queued" } });
        return released;
      }) };
    }
    const message = limitStoredMessage(error instanceof Error ? error.message : String(error));
    const isTerminal = error instanceof PlaybookAuthorizationError;
    let payload: Payload;
    try { payload = parsePayload(job.payload); }
    catch { return { retryError: message }; }

    // The executor owns stepResults. Preserve its last durable checkpoint.
    const willRetry = !isTerminal && job.attempts < job.maxAttempts;
    await writeJobCheckpoint(claim, deadline, tx => tx.playbookRun.updateMany({
      where: { id: payload.runId, status: { in: ["queued", "running"] } },
      data: {
        status: willRetry ? "queued" : "failed",
        errorMessage: message,
        completedAt: willRetry ? null : new Date(),
      },
    }));
    if (isTerminal) {
      logger.warn("playbook run terminally failed authorization", { jobId: job.id, error: localizeStoredSentence(message, "en") });
      return { terminalError: message };
    }
    logger.error("playbook run job failed", { jobId: job.id, error: localizeStoredSentence(message, "en") });
    return { retryError: message };
  },
  afterBatch: () => pruneTerminalJobsByType({
    type: PLAYBOOK_RUN_JOB_TYPE, statuses: [JobStatus.COMPLETED], keepLatest: PLAYBOOK_RUN_KEEP_LATEST,
  }),
});

export async function runPlaybookRunWorkerOnce(options: { concurrency?: number } = {}): Promise<boolean> {
  return playbookRunWorker.runNext("manual", false, options.concurrency);
}

export async function startPlaybookRunWorker(options: { intervalMs?: number } = {}): Promise<State> {
  await reconcileTerminalPlaybookJobs(prisma);
  return (await playbookRunWorker.startWorker(options)).state;
}

export function stopPlaybookRunWorkerForTests(): void {
  playbookRunWorker.stop();
}
