/**
 * Background traffic sampling (local hub NIC + optional remote VPS NICs).
 *
 * Why this exists:
 * - /api/traffic/summary only wrote TrafficSnapshot when a user opened /traffic.
 * - History charts were empty on a quiet control plane even though health
 *   sampling was running.
 *
 * Design:
 * - Durable job type `traffic.sample`, every 5 minutes.
 * - Always sample the local primary interface (the reader the traffic page
 *   uses: /proc/net/dev, or PowerShell on a Windows hub).
 * - Remote counters are persisted by the health collector from the same
 *   metrics payload, avoiding a second SSH session per interval.
 * - Persist one row per primary interface sample into traffic_snapshots.
 * - Prune completed traffic.sample jobs after each successful tick.
 */
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { getRuntimeSettingNumberStrict } from "@/lib/settings/runtime";
import { startOfMonthInAppTimeZone } from "@/lib/datetime/time-zone";
import { config } from "@/lib/config/env";
import { enqueueTickIfIdle } from "@/lib/job/active-job";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { createLogger } from "@/lib/logging";
import { readLocalNetworkDeviceStats } from "@/lib/monitoring/local-network";
import { createRateBaselines } from "./rate-baselines";
import { pruneSampleBatches, samplePruneStatus, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import {
  calculateTrafficRate,
  persistTrafficSample,
  selectPrimaryInterface,
  type TrafficCounterSample,
} from "@/lib/monitoring/traffic";

export const TRAFFIC_SAMPLING_JOB_TYPE = "traffic.sample";

const TRAFFIC_SAMPLE_INTERVAL_MS = 5 * 60_000;
// Remote SSH sampling across many VPS can exceed the 5m preset; keep lease
// comfortably above interval and renew mid-flight via runWithLeaseHeartbeat.
const TRAFFIC_SAMPLE_LEASE_MS = Math.max(
  computeLeaseMs("traffic-sampling"),
  15 * 60_000,
);
const TRAFFIC_SAMPLE_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:traffic-sampling:${process.pid}`;
const TRAFFIC_SAMPLE_JOB_KEEP_LATEST = 50;
const logger = createLogger("traffic-sampling-worker");

const previousLocalSamples = createRateBaselines<TrafficCounterSample>();

async function sampleLocalPrimary(claim: SamplingClaim): Promise<{
  sampled: boolean;
  iface: string | null;
}> {
  // The shared reader, not /proc/net/dev read here: a Windows hub has none,
  // and its history was then written only while someone had the page open.
  const interfaces = await readLocalNetworkDeviceStats();
  const primary = selectPrimaryInterface(interfaces);
  if (!primary) return { sampled: false, iface: null };
  const sampledAt = new Date();
  const current = { ...primary, sampledAt: sampledAt.toISOString() };
  const rate = calculateTrafficRate(previousLocalSamples.get(primary.iface, sampledAt.getTime()) ?? null, current);
  const written = await persistTrafficSample({
    ...primary, source: "local", serverId: null, sampledAt,
    rxRateBps: rate.rxBytesPerSecond, txRateBps: rate.txBytesPerSecond,
  }, claim);
  if (written) previousLocalSamples.set(primary.iface, sampledAt.getTime(), current);
  return { sampled: true, iface: primary.iface };
}

/**
 * Snapshots older than this are pruned: the retention setting, but never this
 * month's samples. The VPS status page sums the month's traffic from them
 * (sumTrafficSince from the start of the month); with the 14-day default the
 * month's first days were gone from the 15th on and the monthly totals shrank.
 */
export function trafficSnapshotPruneCutoff(now: Date, retentionDays: number): Date {
  return new Date(Math.min(now.getTime() - retentionDays * 24 * 60 * 60 * 1000, startOfMonthInAppTimeZone(now).getTime()));
}

async function pruneOldTrafficSnapshots(claim: SamplingClaim) {
  const retentionDays = await getRuntimeSettingNumberStrict("retention.trafficSnapshotsDays").catch((error) => {
    logger.warn("Skipping snapshot cleanup because the retention policy could not be read", { error: String(error) });
    return null;
  });
  if (retentionDays === null) return null;
  const cutoff = trafficSnapshotPruneCutoff(new Date(), retentionDays);
  const where = { sampledAt: { lt: cutoff } };
  return pruneSampleBatches(
    claim,
    (tx, limit) => tx.trafficSnapshot.deleteMany({ where, limit }),
    async tx => (await tx.trafficSnapshot.findFirst({ where, orderBy: { sampledAt: "asc" }, select: { sampledAt: true } }))?.sampledAt ?? null,
  );
}

export function enqueueTrafficSampleIfIdle(reason: string) {
  return enqueueTickIfIdle({
    type: TRAFFIC_SAMPLING_JOB_TYPE,
    lockNamespace: "traffic-sample-enqueue",
    waitForLock: true,
    title: "Background traffic sampling",
    priority: -8,
    maxAttempts: 2,
  }, reason);
}

const worker = defineJob({
  type: TRAFFIC_SAMPLING_JOB_TYPE,
  workerId: TRAFFIC_SAMPLE_WORKER_ID,
  globalKey: "__vcontrolhubTrafficSamplingWorker",
  intervalMs: TRAFFIC_SAMPLE_INTERVAL_MS,
  leaseMs: TRAFFIC_SAMPLE_LEASE_MS,
  retryAfterMs: 60_000,
  keepLatest: TRAFFIC_SAMPLE_JOB_KEEP_LATEST,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.trafficAll" }),
  beforePoll: enqueueTrafficSampleIfIdle,
  async run({ claim, signal }) {
    const sample = { jobId: claim.id, workerId: claim.workerId, attempts: claim.attempts, signal };
    const local = await sampleLocalPrimary(sample);
    signal.throwIfAborted();
    const pruned = await pruneOldTrafficSnapshots(sample);
    // Remote counters are persisted by the health collector.
    return { result: {
      localSampled: local.sampled, localIface: local.iface, prunedSnapshots: pruned?.count ?? 0, ...samplePruneStatus(pruned),
    } };
  },
  afterFailure(job, error, reason) {
    logger.error("Traffic sample failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping traffic sample tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("traffic sampling durable job worker started", { workerId: TRAFFIC_SAMPLE_WORKER_ID, intervalMs });
  },
});

export function runTrafficSamplingWorkerOnce(reason = "manual") {
  return worker.runNext(reason);
}

export async function startTrafficSamplingWorker() {
  return (await worker.startWorker()).state;
}

export function stopTrafficSamplingWorkerForTests() {
  worker.stop();
  previousLocalSamples.clear();
}
