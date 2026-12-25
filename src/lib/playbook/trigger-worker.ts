/**
 * Durable Cron-trigger dispatcher for Playbooks.
 *
 * The executor worker consumes `playbook.run`; this worker only turns due
 * Cron occurrences into those durable runs. Metric edges are dispatched by
 * the health sampling worker immediately after a fresh fleet sample.
 */
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { config } from "@/lib/config/env";
import { enqueueTickIfIdle } from "@/lib/job/active-job";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { createLogger } from "@/lib/logging";
import { dispatchDueCronPlaybooks, initializeUnscheduledCronPlaybooks } from "./trigger-service";

export const PLAYBOOK_TRIGGER_TICK_JOB_TYPE = "playbook.trigger.tick";
const INTERVAL_MS = 60_000;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:playbook-trigger:${process.pid}`;
const logger = createLogger("playbook-trigger-worker");

const worker = defineJob({
  type: PLAYBOOK_TRIGGER_TICK_JOB_TYPE,
  workerId: WORKER_ID,
  globalKey: "__vcontrolhubPlaybookTriggerWorker",
  intervalMs: INTERVAL_MS,
  leaseMs: computeLeaseMs("playbook-trigger"),
  retryAfterMs: INTERVAL_MS,
  keepLatest: 50,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.playbookTriggers" }),
  beforePoll: reason => enqueueTickIfIdle({
    type: PLAYBOOK_TRIGGER_TICK_JOB_TYPE,
    lockNamespace: "playbook-trigger-enqueue",
    title: "Playbook Cron trigger dispatch tick",
    priority: -5,
    maxAttempts: 3,
  }, reason),
  async run({ claim, signal }) {
    const now = new Date();
    const tick = { jobId: claim.id, attempts: claim.attempts, workerId: claim.workerId, signal };
    const initialized = await initializeUnscheduledCronPlaybooks(now, tick);
    signal.throwIfAborted();
    const due = await dispatchDueCronPlaybooks(now, tick);
    return { result: { initialized, ...due } };
  },
  afterFailure(job, error, reason) {
    logger.error("Playbook trigger tick job failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onStarted(intervalMs) {
    logger.info("Playbook trigger worker started", { workerId: WORKER_ID, intervalMs });
  },
});

export function runPlaybookTriggerTickJobWorkerOnce(reason = "manual") {
  return worker.runNext(reason).catch(error => {
    logger.error("Playbook trigger tick failed", error, { reason });
    return false;
  });
}

export async function startPlaybookTriggerWorker(options: { intervalMs?: number } = {}) {
  return (await worker.startWorker(options)).state;
}

export const stopPlaybookTriggerWorkerForTests = worker.stop;
