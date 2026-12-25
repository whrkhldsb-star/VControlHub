/**
 * The durable job that checks the marked services every few minutes (`monitoring.serviceWatchIntervalMinutes`): one
 * tick at a time over all processes, under a lease, its old runs pruned like the samplers'. It records what it saw and
 * alerts nobody: the alert evaluation reads the marks as it reads samples.
 */
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { config } from "@/lib/config/env";
import { enqueueTickIfIdle } from "@/lib/job/active-job";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { createLogger } from "@/lib/logging";
import { withPlatformCopyLocale } from "@/lib/settings/background-locale";
import { checkWatchedServices } from "./watch-check";
import { serviceWatchIntervalMs } from "./watch-store";

export const SERVICE_WATCH_JOB_TYPE = "services.watch";
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:service-watch:${process.pid}`;
const DEFAULT_INTERVAL_MS = 3 * 60_000;
const logger = createLogger("service-watch-worker");

const worker = defineJob({
  type: SERVICE_WATCH_JOB_TYPE,
  workerId: WORKER_ID,
  globalKey: "__vcontrolhubServiceWatchWorker",
  intervalMs: () => serviceWatchIntervalMs().catch(() => DEFAULT_INTERVAL_MS),
  leaseMs: computeLeaseMs("service-watch"),
  retryAfterMs: 60_000,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.serviceWatch" }),
  keepLatest: 50,
  beforePoll: (reason) => enqueueTickIfIdle({
    type: SERVICE_WATCH_JOB_TYPE,
    title: "Check watched services",
    lockNamespace: "service-watch-enqueue",
    waitForLock: true,
    priority: -10,
    // The next tick is the retry: a failed one is not repeated within the interval.
    maxAttempts: 1,
  }, reason),
  async run({ signal }) {
    try {
      // Why a server could not be read is kept for whoever opens its page.
      return { result: await withPlatformCopyLocale(() => checkWatchedServices(signal)) };
    } catch (error) {
      if (error instanceof LeaseLostError || signal.aborted) throw error;
      return { terminalError: error instanceof Error ? error.message : String(error) };
    }
  },
  afterFailure(job, error) {
    logger.error("watched services check failed", { jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onStarted(intervalMs) {
    logger.info("watched services worker started", { workerId: WORKER_ID, intervalMs });
  },
});

export function runServiceWatchOnce(reason = "manual"): Promise<boolean> {
  return worker.runNext(reason);
}

export async function startServiceWatchWorker() {
  return (await worker.startWorker()).state;
}

export const stopServiceWatchWorkerForTests = worker.stop;
