import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { calculateTrafficRate, persistTrafficSample, selectPrimaryInterface, type NetworkDeviceStats, type TrafficCounterSample } from "./traffic";
import { formatBytes, formatBytesPerSecond } from "@/lib/format/bytes";
import { readLocalNetworkDeviceStats } from "./local-network";
import { createRateBaselines } from "./rate-baselines";

const previousSamples = createRateBaselines<TrafficCounterSample>();

/**
 * The durable `traffic.sample` worker owns traffic_snapshots and writes one row
 * per primary interface every 5 minutes. This route wrote a row on *every*
 * request as well, so a single open tab produced thousands of rows a day against
 * the worker's 288 — and each extra row carried a rate diffed against whatever
 * poll happened milliseconds earlier through the shared `previousSamples` slot.
 *
 * The write stays as a fallback for deployments running with workers disabled,
 * but it is held to the worker's own cadence and skips samples whose interval is
 * too short to mean anything.
 */
const REQUEST_PERSIST_MIN_INTERVAL_MS = 5 * 60_000;
const MIN_PERSIST_INTERVAL_SECONDS = 1;
const lastPersistedAt = new Map<string, number>();

function shouldPersistLocalSample(iface: string, intervalSeconds: number) {
  if (intervalSeconds < MIN_PERSIST_INTERVAL_SECONDS) return false;
  const now = Date.now();
  if (now - (lastPersistedAt.get(iface) ?? 0) < REQUEST_PERSIST_MIN_INTERVAL_MS) {
    return false;
  }
  // Claim the slot synchronously: two concurrent polls must not both pass.
  lastPersistedAt.set(iface, now);
  return true;
}

function summarizeInterface(sample: NetworkDeviceStats) {
  const now = Date.now();
  const current = {
    rxBytes: sample.rxBytes,
    txBytes: sample.txBytes,
    sampledAt: new Date(now).toISOString(),
  };
  const previous = previousSamples.get(sample.iface, now) ?? null;
  previousSamples.set(sample.iface, now, current);
  const rate = calculateTrafficRate(previous, current);
  return {
    iface: sample.iface,
    rxBytes: sample.rxBytes,
    txBytes: sample.txBytes,
    rxLabel: formatBytes(sample.rxBytes),
    txLabel: formatBytes(sample.txBytes),
    rxRateBytesPerSecond: rate.rxBytesPerSecond,
    txRateBytesPerSecond: rate.txBytesPerSecond,
    rxRateLabel: formatBytesPerSecond(rate.rxBytesPerSecond),
    txRateLabel: formatBytesPerSecond(rate.txBytesPerSecond),
    intervalSeconds: rate.intervalSeconds,
  };
}

async function persistLocalInterfaceSample(sample: ReturnType<typeof summarizeInterface>) {
  try {
    await persistTrafficSample({
      source: "local",
      serverId: null,
      iface: sample.iface,
      rxBytes: sample.rxBytes,
      txBytes: sample.txBytes,
      rxRateBps: sample.rxRateBytesPerSecond,
      txRateBps: sample.txRateBytesPerSecond,
    });
  } catch {
    // Best-effort history only; live response must not fail because the DB write failed.
  }
}

/** The hub host's own interfaces belong to the platform, like /api/monitoring/stats: a customer sees its servers (server-traffic.ts). */
export async function getTrafficSummary(session: SessionPayload, selectedIface: string) {
  const counters = isGlobalTeamManager(session) ? await readLocalNetworkDeviceStats() : [];
  // Each interface once per request: a second reading advanced the previousSamples cache mid-request and made
  // primary rates nearly always 0 after the first poll.
  const interfaces = counters.map(summarizeInterface);
  const primary = interfaces.find((item) => item.iface === selectedIface) ?? selectPrimaryInterface(interfaces);
  if (primary && shouldPersistLocalSample(primary.iface, primary.intervalSeconds)) void persistLocalInterfaceSample(primary);
  return { timestamp: new Date().toISOString(), currentServer: { primaryInterface: primary, interfaces } };
}
