import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { ensureDefaultAlertRules } from "@/lib/alert/service";
import { config } from "@/lib/config/env";
import { enqueueTickIfIdle } from "@/lib/job/active-job";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { pruneCompletedJobsByType } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { evaluateAlerts } from "./service";

const logger = createLogger("alert-evaluation-worker");
export const ALERT_EVALUATION_JOB_TYPE = "alert.evaluate";
const ALERT_EVALUATION_RETENTION_KEEP_LATEST = 25;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:alert:${process.pid}`;

async function pruneCompletedAlertEvaluationJobs() {
  try {
    const result = await pruneCompletedJobsByType({
      type: ALERT_EVALUATION_JOB_TYPE,
      keepLatest: ALERT_EVALUATION_RETENTION_KEEP_LATEST,
      // An evaluation AI Ops queued (ai/ops/action-executor) is linked from its action receipt.
      retainReason: "ai.ops",
    });
    if (result.count > 0) {
      logger.info("Pruned completed alert evaluation jobs", {
        count: result.count,
        keepLatest: ALERT_EVALUATION_RETENTION_KEEP_LATEST,
      });
    }
  } catch (error) {
    logger.warn("Failed to prune completed alert evaluation jobs", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const worker = defineJob({
  type: ALERT_EVALUATION_JOB_TYPE,
  workerId: WORKER_ID,
  globalKey: "__vcontrolhubAlertEvaluationWorker",
  intervalMs: 60_000,
  leaseMs: computeLeaseMs("alert-evaluation"),
  retryAfterMs: 60_000,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.defaultAlertRules" }),
  beforePoll: reason => enqueueTickIfIdle({
    type: ALERT_EVALUATION_JOB_TYPE,
    title: "Alert rule evaluation",
    lockNamespace: "alert-evaluate-enqueue",
    waitForLock: true,
    priority: -10,
    maxAttempts: 3,
  }, reason),
  async run({ claim, signal, reportProgress }) {
    const evaluation = { jobId: claim.id, workerId: claim.workerId, attempts: claim.attempts, signal };
    // A fresh installation may have no rules until its first evaluation.
    try {
      await ensureDefaultAlertRules(null, evaluation);
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      signal.throwIfAborted();
      logger.warn("Failed to ensure default alert rules before evaluation", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await reportProgress(encodeStructuredMessage({ code: "backend.stored.progress.alertEvaluation" }));
    const result = await evaluateAlerts({ claim: evaluation });
    return { result: result ?? { evaluated: true }, afterComplete: pruneCompletedAlertEvaluationJobs };
  },
  afterFailure(job, error, reason) {
    logger.error("Alert evaluation failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping alert evaluation tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("alert evaluation durable job worker started", { workerId: WORKER_ID, intervalMs });
  },
});

export function runAlertEvaluationJobWorkerOnce(reason = "manual") {
  return worker.runNext(reason);
}

export async function startAlertEvaluationWorker() {
  return (await worker.startWorker()).state;
}

export const stopAlertEvaluationWorkerForTests = worker.stop;
