import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { samplePruneStatus, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { JobStatus } from "@prisma/client";

import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { defineJob } from "@/lib/job/runner";
import { enqueueJob } from "@/lib/job/service";
import { computeLeaseMs } from "@/lib/job/lease";
import { createLogger } from "@/lib/logging";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { collectAllHealth } from "./service-collect";
import { HEALTH_SAMPLE_INTERVAL_MINUTES } from "@/lib/monitoring/sample-interval";
import { getRuntimeSettingNumber, getRuntimeSettingNumberStrict } from "@/lib/settings/runtime";
import {
  pruneMetricSnapshots,
  snapshotHealthOverview,
} from "./service-metrics";
import { rollupRecentServerUptime } from "@/lib/uptime/rollup";
import { metricSnapshotPruneCutoff } from "@/lib/uptime/coverage";
import { dispatchMetricPlaybooksForHealthOverview } from "@/lib/playbook/trigger-service";

export const HEALTH_SAMPLING_JOB_TYPE = "health.sample";
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:health-sampling:${process.pid}`;
const LEASE_MS = computeLeaseMs("health-sampling");
const DEFAULT_INTERVAL_MS = HEALTH_SAMPLE_INTERVAL_MINUTES * 60_000;
const HEALTH_SAMPLE_JOB_KEEP_LATEST = 50;
const logger = createLogger("health-sampling-worker");

/** Cadence of the running timer; each sample row records it (see uptime rollup). */
let activeIntervalMs = DEFAULT_INTERVAL_MS;

export async function enqueueHealthSampleIfIdle(
  reason: string,
): Promise<boolean> {
  const release = await acquireAdvisoryLock("health-sample-enqueue", "global");
  try {
    const active = await prisma.job.findFirst({
      where: {
        type: HEALTH_SAMPLING_JOB_TYPE,
        status: { in: [JobStatus.PENDING, JobStatus.RUNNING] },
      },
      select: { id: true },
    });
    if (active) return false;
    await enqueueJob({
      type: HEALTH_SAMPLING_JOB_TYPE,
      title: "Sample fleet health",
      payload: { reason },
      maxAttempts: 3,
    });
    return true;
  } finally {
    await release();
  }
}

async function processSample(claim: SamplingClaim) {
  const { signal } = claim;
  signal.throwIfAborted();
  // This is the one caller on the intended 5-min cadence, so it is the only
  // path that persists durable per-server TrafficSnapshot rows (dashboard
  // polls and alert evals call collectAllHealth without persistTraffic).
  const overview = await collectAllHealth(undefined, { persistTraffic: true, includeMonthlyTraffic: false, claim });
  signal.throwIfAborted();
  const sampled = await snapshotHealthOverview(overview, { intervalSeconds: Math.round(activeIntervalMs / 1000), claim });
  // Metric-trigger Playbooks consume exactly the fresh health reading that
  // was just persisted. Their own edge state prevents a sustained breach from
  // re-running remediation on every sampling interval.
  let playbookTriggers = { dispatched: 0, evaluated: 0 };
  try {
    playbookTriggers = await dispatchMetricPlaybooksForHealthOverview(overview.servers, new Date(), claim);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof LeaseLostError) throw error;
    // A failed automation dispatch must not discard otherwise healthy metric
    // sampling; the next fresh sample retries the threshold evaluation.
    logger.warn("metric Playbook trigger evaluation failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const retentionDays = await getRuntimeSettingNumberStrict("retention.healthSamplesDays").catch((error) => {
    logger.warn("Skipping snapshot cleanup because the retention policy could not be read", { error: String(error) });
    return null;
  });
  // At one day's retention the first tick after midnight still needs yesterday's earliest
  // samples to close its final interval. Freeze the cutoff before rolling both days up.
  const cutoff = retentionDays === null ? null : metricSnapshotPruneCutoff(new Date(), retentionDays);
  signal.throwIfAborted();
  const uptime = await rollupRecentServerUptime(claim);
  const pruned = cutoff ? await pruneMetricSnapshots(cutoff, claim) : null;
  return {
    sampled: sampled.count,
    online: overview.online,
    warning: overview.warning,
    critical: overview.critical,
    offline: overview.offline,
    metricPlaybooksDispatched: playbookTriggers.dispatched,
    metricPlaybooksEvaluated: playbookTriggers.evaluated,
    pruned: pruned?.count ?? 0,
    ...samplePruneStatus(pruned),
    uptimeUpserted: uptime.upserted,
  };
}

const worker = defineJob({
  type: HEALTH_SAMPLING_JOB_TYPE,
  workerId: WORKER_ID,
  globalKey: "__vcontrolhubHealthSamplingWorker",
  intervalMs: () => getRuntimeSettingNumber("monitoring.healthSampleIntervalMinutes")
    .then((minutes) => minutes * 60_000)
    .catch(() => DEFAULT_INTERVAL_MS),
  leaseMs: LEASE_MS,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.fleetMetrics" }),
  retryAfterMs: 60_000,
  keepLatest: HEALTH_SAMPLE_JOB_KEEP_LATEST,
  beforePoll: (reason) => enqueueHealthSampleIfIdle(reason),
  async run({ claim, signal }) {
    try {
      return { result: await processSample({ jobId: claim.id, workerId: claim.workerId, attempts: claim.attempts, signal }) };
    } catch (error) {
      if (error instanceof LeaseLostError || signal.aborted) throw error;
      // The stored failure reason is bounded; the sample is retried within the job's attempts.
      return { retryError: error instanceof Error ? error.message : String(error) };
    }
  },
  afterFailure(job, error) {
    logger.error("fleet health sample failed", { jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onStarted(intervalMs) {
    activeIntervalMs = intervalMs;
    logger.info("health sampling worker started", { workerId: WORKER_ID, intervalMs });
  },
});

/** Whether a sample job was claimed, including one that then failed or lost its lease. */
export function runHealthSamplingWorkerOnce(reason = "interval"): Promise<boolean> {
  return worker.runNext(reason);
}

export async function startHealthSamplingWorker(options: { intervalMs?: number } = {}) {
  return (await worker.startWorker(options)).state;
}

export const stopHealthSamplingWorkerForTests = worker.stop;
