import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { config } from "@/lib/config/env";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { hasActiveJob } from "@/lib/job/active-job";
import { jobClaimsAllowed } from "@/lib/job/drain";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { enqueueJob } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { OPERATION_TASK_RETENTION_JOB_TYPE, pruneOperationTaskHistory } from "./retention";

const logger = createLogger("operation-task-retention-worker");
const workerId = `${config.app.hostname || "vcontrolhub"}:operation-task-retention:${process.pid}`;

// Keep the inserted id for the same-tick retry and its diagnostic.
async function enqueueRetention(reason: string) {
  const release = await acquireAdvisoryLock("operation-task-retention-enqueue", "global");
  try {
    if (await hasActiveJob(OPERATION_TASK_RETENTION_JOB_TYPE) || !jobClaimsAllowed()) return;
    const job = await enqueueJob({
      type: OPERATION_TASK_RETENTION_JOB_TYPE,
      title: "Operation task cross-source retention policy pruning",
      payload: { reason, requestedAt: new Date().toISOString() },
      priority: -5,
      maxAttempts: 2,
    });
    return job.id;
  } finally {
    await release();
  }
}

const worker = defineJob({
  type: OPERATION_TASK_RETENTION_JOB_TYPE,
  workerId,
  globalKey: "__vcontrolhubOperationTaskRetentionWorker",
  intervalMs: 6 * 60 * 60_000,
  leaseMs: computeLeaseMs("operation-task-retention"),
  retryAfterMs: 60 * 60_000,
  keepLatest: 25,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.taskRetention" }),
  beforePoll: enqueueRetention,
  async retryOnIdle(enqueuedJobId) {
    // A missed claim after insertion would otherwise wait for the next six-hour tick.
    if (!enqueuedJobId) return false;
    await new Promise(resolve => setTimeout(resolve, 1_500));
    return true;
  },
  async onIdle(reason, enqueuedJobId) {
    if (enqueuedJobId) {
      logger.warn(
        "Retention job enqueued but not claimed in the same tick; it will be picked up by the next tick",
        { reason, enqueuedJobId },
      );
    }
  },
  async run({ signal }) {
    const { failedSources, totalDeleted, perSource, durationMs, olderThan, keepLatest } =
      await pruneOperationTaskHistory({ signal });
    // Pruning isolates each source. Any failed source still requires a retry.
    if (failedSources.length) {
      return { retryError: encodeStructuredMessage({ code: "backend.stored.pruneFailed", params: { sources: failedSources.join(", ") } }) };
    }
    return { result: { totalDeleted, perSource, durationMs, olderThan, keepLatest } };
  },
  afterFailure(job, error, reason) {
    logger.error("Operation task retention failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping operation-task retention tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("operation-task retention durable job worker started", { workerId, intervalMs });
  },
});

export function runOperationTaskRetentionJobWorkerOnce(reason = "manual") {
  return worker.runNext(reason);
}

export async function startOperationTaskRetentionWorker() {
  return (await worker.startWorker()).state;
}

export const stopOperationTaskRetentionWorkerForTests = worker.stop;
