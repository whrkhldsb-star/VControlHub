import { counterDto, trafficBytes, type CounterDto } from "@/lib/monitoring/counters";
import { createRateBaselines, sampledEndpoint, sampledServerScope, type HealthEndpoint, type ServerMetrics } from "@/lib/monitoring";
import { SSH_ENDPOINT_IDENTITY_SELECT } from "@/lib/ssh/server-connection-select";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import type { SamplingClaim } from "@/lib/monitoring/sampling-claim";
/**
 * Health service — collection / aggregation.
 *
 * `collectAllHealth` fans out SSH-metric collection in parallel, classifies
 * each server via the pure `evaluateHealth` reducer, and rolls the per-server
 * results into a `HealthOverview`. Heavy I/O (parallel SSH) lives here; the
 * alert evaluation logic lives in `./service-alerts`.
 */
import { Prisma } from "@prisma/client";
import { startOfMonthInAppTimeZone } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";
import { collectServerMetrics } from "@/lib/server/monitor";
import { probeBeforeSample } from "@/lib/server/sample-probe";
import type { HealthOverview } from "./service-types";
import type { ServerHealth } from "@/lib/monitoring";
import { evaluateHealth } from "./service-types";
import { liveCustomerRowsWhere, rawServerScope, serverTeamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { persistServerTrafficFromMetrics } from "@/lib/monitoring/server-traffic-snapshot";
import { fullestDisk, parseUptimeSeconds } from "@/lib/public-status/normalize";
import { createLimiter } from "@/lib/concurrency/limiter";
import { withSampleTiming } from "./fleet-sample-timing";

const SERVER_PAGE_SIZE = 200;
/** At most this many servers are probed and collected at once (the sibling fan-outs cap at 5). */
const HEALTH_CHECK_CONCURRENCY = 8;

/**
 * Process-local last-sample cache so network_in/out can be expressed as
 * kbps between consecutive collections. Without this, network counters were
 * absolute cumulative bytes / 1024 — which falsely looks like multi-Gbps load
 * and would fire any reasonable network_* alert rule after a few hours of uptime.
 */
type NetSample = { atMs: number; interfaces: Map<string, { rx: bigint; tx: bigint }>; rates: { inKbps?: number; outKbps?: number } };
const lastNetSampleByServer = createRateBaselines<NetSample>();

/**
 * Rates between consecutive samples, timed by when each sample was taken
 * (`sampledAtMs`), not when it was read. An Agent reports once a minute while
 * the dashboard and alerts read its last report far more often: re-reading
 * one sample used to move the baseline to "now", so the next sample's
 * minute of bytes was divided by a few seconds. A sample read again (or one
 * older than the baseline) keeps the rates it produced and the baseline.
 */
function networkRatesKbps(
  serverId: string,
  network: ServerMetrics["network"],
  sampledAtMs: number,
): { inKbps?: number; outKbps?: number } {
  const prev = lastNetSampleByServer.get(serverId, sampledAtMs);
  if (prev && sampledAtMs <= prev.atMs) return prev.rates;
  const interfaces: NetSample["interfaces"] = new Map();
  let rx: bigint | undefined;
  let tx: bigint | undefined;
  for (const nic of network) {
    const current = { rx: trafficBytes(nic.rxBytes), tx: trafficBytes(nic.txBytes) };
    interfaces.set(nic.iface, current);
    const before = prev?.interfaces.get(nic.iface);
    if (!before) continue;
    if (current.rx >= before.rx) rx = (rx ?? BigInt(0)) + current.rx - before.rx;
    if (current.tx >= before.tx) tx = (tx ?? BigInt(0)) + current.tx - before.tx;
  }
  const elapsed = prev ? (sampledAtMs - prev.atMs) / 1000 : 0;
  const rate = (bytes?: bigint) => bytes === undefined || !elapsed ? undefined : Math.round(Number(bytes) / 1024 / elapsed);
  const rates = { inKbps: rate(rx), outKbps: rate(tx) };
  lastNetSampleByServer.set(serverId, sampledAtMs, { atMs: sampledAtMs, interfaces, rates });
  return rates;
}

/**
 * Bytes each server moved since `since`: the sum of every step between
 * consecutive samples of one interface (a counter that went down was reset,
 * so its new value is what accrued since). First-vs-last lost all traffic
 * before a reboot in the month.
 */
/** Samples starting this long after the month began still count as the whole month. */
const MONTHLY_TRAFFIC_GRACE_MS = 60 * 60 * 1000;

export async function sumTrafficSince(serverIds: string[], since: Date): Promise<Map<string, { rx: CounterDto; tx: CounterDto; firstSampleAt: Date }>> {
  if (serverIds.length === 0) return new Map();
  // One aggregate in SQL: the previous `take: 5000` scan lost the end of the month.
  const rows = await prisma.$queryRaw<Array<{ serverId: string; rx: string; tx: string; first_sample_at: Date }>>(Prisma.sql`
    SELECT "serverId", MIN("sampledAt") AS first_sample_at,
      COALESCE(SUM(CASE WHEN prev_rx IS NULL THEN 0 WHEN "rxBytes" >= prev_rx THEN "rxBytes" - prev_rx ELSE "rxBytes" END), 0)::text AS rx,
      COALESCE(SUM(CASE WHEN prev_tx IS NULL THEN 0 WHEN "txBytes" >= prev_tx THEN "txBytes" - prev_tx ELSE "txBytes" END), 0)::text AS tx
    FROM (
      SELECT "serverId", "sampledAt", "rxBytes", "txBytes",
        LAG("rxBytes") OVER w AS prev_rx,
        LAG("txBytes") OVER w AS prev_tx
      FROM traffic_snapshots
      WHERE source = 'server' AND "serverId" IN (${Prisma.join(serverIds)}) AND "sampledAt" >= ${since}
      WINDOW w AS (PARTITION BY "serverId", iface ORDER BY "sampledAt", id)
    ) steps
    GROUP BY "serverId"
  `);
  return new Map(rows.map((row) => [row.serverId, { rx: counterDto(BigInt(row.rx)), tx: counterDto(BigInt(row.tx)), firstSampleAt: row.first_sample_at }]));
}

type CollectionOptions = {
  persistTraffic?: boolean;
  /** The fleet page shows month-to-date totals. Sampling and alert rules use the current reading only. */
  includeMonthlyTraffic?: boolean;
  claim?: SamplingClaim;
  serverWhere?: Prisma.ServerWhereInput;
};
type HealthServer = HealthEndpoint & {
  id: string;
  origin: string;
  name: string;
  agentLastSeenAt: Date | null;
  operatingSystem: string;
};

async function collectServerHealth(server: HealthServer, endpoint: HealthEndpoint, options: CollectionOptions) {
  options.claim?.signal.throwIfAborted();
  if (!server.enabled) {
    return {
      serverId: server.id,
      serverName: server.name,
      host: server.host,
      enabled: false,
      status: "offline" as const,
      lastCheck: new Date().toISOString(),
    };
  }

  // Lightweight TCP probe before the heavy SSH pull. A failed
  // probe means the host is unreachable on the network — mark offline
  // with a clear "网络不可达" reason instead of the generic SSH error.
  const probe = await probeBeforeSample(server);
  const { probeStatus } = probe;
  if (!probe.ok) {
    return {
      serverId: server.id,
      serverName: server.name,
      host: server.host,
      enabled: true,
      status: "offline" as const,
      lastCheck: new Date().toISOString(),
      probeStatus,
      error: `Network unreachable: ${probe.error ?? "unknown reason"}`,
      errorKind: "network" as const,
      errorDetail: probe.error ?? undefined,
    };
  }

  // A Windows server without the agent has no metrics channel, so the
  // probe is its whole check. It used to fall through to a collection that
  // can only fail: a reachable server in daily use read as a warning here,
  // offline on the status board and 0% uptime every day.
  if (server.operatingSystem === "WINDOWS" && server.managementMode === "DIRECT") {
    return {
      serverId: server.id,
      serverName: server.name,
      host: server.host,
      enabled: true,
      status: "healthy" as const,
      lastCheck: new Date().toISOString(),
      latencyMs: probe.latencyMs,
      probeStatus,
      metricsUnavailable: true,
    };
  }

  try {
    const result = await collectServerMetrics(server.id, options.claim?.signal, endpoint);
    options.claim?.signal.throwIfAborted();
    if ("error" in result && result.connected) {
      // The login works and the script ran: a reduced or foreign system without readings, not one out of reach.
      return {
        serverId: server.id,
        serverName: server.name,
        host: server.host,
        enabled: true,
        status: "warning" as const,
        lastCheck: new Date().toISOString(),
        latencyMs: probe.latencyMs,
        probeStatus,
        error: result.error,
      };
    }
    if ("error" in result) {
      // TCP succeeded but SSH failed — host is up, but the daemon
      // is hung / misconfigured / refusing our key. Mark warning
      // (not offline) so dashboards show a yellow chip rather than
      // the red "host down" chip.
      const rtt = probe.latencyMs;
      return {
        serverId: server.id,
        serverName: server.name,
        host: server.host,
        enabled: true,
        status: "warning" as const,
        lastCheck: new Date().toISOString(),
        latencyMs: rtt,
        probeStatus,
        error: `SSH unreachable (host online, RTT ${rtt ?? "?"}ms): ${result.error}`,
        errorKind: "ssh" as const,
        errorDetail: result.error,
      };
    }
    const metrics = result as ServerMetrics;
    // Durable per-server traffic snapshots are the periodic sampler's job:
    // the traffic-sampling worker samples the local NIC and delegates remote
    // counters to "the health collector ... per interval" (see its docstring).
    // But collectAllHealth is *also* invoked on every /api/health dashboard
    // poll and every alert evaluation — many times a minute. Writing a
    // TrafficSnapshot row on each of those amplified the table far past the
    // intended 5-min cadence, skewed the stored rxRateBps/txRateBps (computed
    // over the few-second gap between two polls rather than the sample
    // interval), and flooded the monthly rollup. Only the sampling worker
    // opts in via persistTraffic.
    if (options.persistTraffic) {
      await persistServerTrafficFromMetrics(server.id, metrics, options.claim, endpoint).catch((error) => {
        if (error instanceof LeaseLostError) throw error;
      });
      options.claim?.signal.throwIfAborted();
    }
    const health = evaluateHealth(metrics);
    // Size labels from the same (fullest) partition as diskMax, never "/"
    // sizes beside another mount's percentage.
    const labelDisk = fullestDisk(metrics.disk);
    const totalNetRx = metrics.network.reduce((sum, nic) => sum + trafficBytes(nic.rxBytes), BigInt(0));
    const totalNetTx = metrics.network.reduce((sum, nic) => sum + trafficBytes(nic.txBytes), BigInt(0));
    const sampledAtMs = Date.parse(metrics.timestamp);
    const rates = networkRatesKbps(JSON.stringify([server.id, endpoint]), metrics.network, Number.isFinite(sampledAtMs) ? sampledAtMs : Date.now());
    return {
      serverId: server.id,
      serverName: server.name,
      host: server.host,
      enabled: true,
      status: health,
      cpu: metrics.cpu.usagePercent ?? undefined,
      mem: metrics.memory.usagePercent,
      memUsedMb: metrics.memory.usedMb,
      memTotalMb: metrics.memory.totalMb,
      diskMax: labelDisk?.usagePercent,
      diskUsedLabel: labelDisk?.usedGb,
      diskTotalLabel: labelDisk?.totalGb,
      loadAvg1m: metrics.cpu.loadAvg?.[0],
      networkInKbps: rates.inKbps,
      networkOutKbps: rates.outKbps,
      networkRxBytes: metrics.network.length ? counterDto(totalNetRx) : undefined,
      networkTxBytes: metrics.network.length ? counterDto(totalNetTx) : undefined,
      swapUsagePercent: metrics.swapUsagePercent,
      uptime: metrics.uptime,
      uptimeSeconds: parseUptimeSeconds(metrics.uptime) ?? undefined,
      lastCheck: metrics.timestamp,
      latencyMs: probe.latencyMs,
      probeStatus,
      metrics,
    };
  } catch (err) {
    options.claim?.signal.throwIfAborted();
    if (err instanceof LeaseLostError) throw err;
    // The TCP probe succeeded but collectServerMetrics threw before
    // returning — treat that as a host-up-but-collect-failed warning
    // (same shape as the "error" branch above).
    const rtt = probe.latencyMs;
    return {
      serverId: server.id,
      serverName: server.name,
      host: server.host,
      enabled: true,
      status: "warning" as const,
      lastCheck: new Date().toISOString(),
      latencyMs: rtt,
      probeStatus,
      error: `Collection failed (host online, RTT ${rtt ?? "?"}ms): ${err instanceof Error ? err.message : String(err)}`,
      errorKind: "collection" as const,
      errorDetail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function collectAllHealth(
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
  options: CollectionOptions = {},
): Promise<HealthOverview> {
  const servers: HealthServer[] = [];
  let cursorId: string | undefined;
  for (;;) {
    options.claim?.signal.throwIfAborted();
    const page = await prisma.server.findMany({
      // The background sweep (no session) probes live customers' servers
      // only: a deleted customer's servers are kept for its history, not
      // probed over SSH, alerted on or counted.
      where: options.serverWhere ? {
        AND: [options.serverWhere, liveCustomerRowsWhere(), ...(session ? [serverTeamWhere(session)] : [])],
      } : session ? serverTeamWhere(session) : liveCustomerRowsWhere(),
      select: { id: true, teamId: true, name: true, ...SSH_ENDPOINT_IDENTITY_SELECT, origin: true, enabled: true, agentLastSeenAt: true, operatingSystem: true },
      orderBy: { id: "asc" },
      take: SERVER_PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
    servers.push(...page);
    if (page.length < SERVER_PAGE_SIZE) break;
    cursorId = page[page.length - 1]!.id;
  }

  const endpoints = servers.map(({ teamId, enabled, host, port, username, hostKeySha256, managementMode, agentTokenHash }) =>
    ({ teamId, enabled, host, port, username, hostKeySha256, managementMode, agentTokenHash }));
  // Health checks run in parallel up to a cap — SSH connections can take seconds each
  const limited = createLimiter(HEALTH_CHECK_CONCURRENCY);
  const checks = servers.map((server, index) => limited(() => collectServerHealth(server, endpoints[index]!, options)));
  const settled = await Promise.allSettled(checks);
  for (const result of settled) {
    if (result.status === "rejected" && result.reason instanceof LeaseLostError) throw result.reason;
  }
  const results: ServerHealth[] = settled.flatMap((result, index) => {
    if (result.status !== "fulfilled") return [];
    return [{ ...result.value, [sampledEndpoint]: endpoints[index],
      ...((options.claim || options.serverWhere) && { sampledTeamId: servers[index]!.teamId }) }];
  });

  options.claim?.signal.throwIfAborted();
  // Best-effort monthly traffic from durable samples (if worker has been running).
  try {
    if (options.includeMonthlyTraffic !== false && results.length > 0) {
      const monthStart = startOfMonthInAppTimeZone();
      const monthly = await sumTrafficSince(results.map((r) => r.serverId), monthStart);
      for (const r of results) {
        const row = monthly.get(r.serverId);
        if (!row) continue;
        r.monthlyRxBytes = row.rx;
        r.monthlyTxBytes = row.tx;
        // Counting began after the month did (server added mid-month, or
        // samples lost): say so rather than pass a partial sum off as the month.
        if (row.firstSampleAt.getTime() - monthStart.getTime() > MONTHLY_TRAFFIC_GRACE_MS) {
          r.monthlyTrafficSince = row.firstSampleAt.toISOString();
        }
      }
    }
  } catch {
    // Traffic table may be empty / unavailable — leave monthly fields unset.
  }

  return summarizeHealth(results, servers.length);
}

export function summarizeHealth(results: ServerHealth[], total = results.length): HealthOverview {
  // "online" = SSH-reachable (healthy + warning + critical). Disabled/offline
  // stay out. Matches product "在线" filter on /vps-status (reachable fleet).
  return {
    total,
    online: results.filter(
      (r) =>
        r.enabled &&
        (r.status === "healthy" ||
          r.status === "warning" ||
          r.status === "critical" ||
          r.status === "unknown"),
    ).length,
    warning: results.filter((r) => r.status === "warning").length,
    critical: results.filter((r) => r.status === "critical").length,
    offline: results.filter((r) => r.status === "offline" || !r.enabled).length,
    servers: results,
  };
}

/** A cached or in-flight sweep may predate a transfer, endpoint edit, or grant change. */
export async function visibleHealthOverview(session: SessionPayload, overview: HealthOverview) {
  const ids = overview.servers.map(server => server.serverId);
  const rows = await prisma.$queryRaw<{ id: string; metricsAt: Date | null; intervalSeconds: number | null }[]>`
    SELECT s.id, l."metricsAt", l."intervalSeconds" FROM servers s
    LEFT JOIN server_metric_latest l ON s.id = l."serverId"
    WHERE s.id = ANY(${ids}::text[]) AND ${rawServerScope(session, "canRead")} ${sampledServerScope(overview.servers)}`;
  const visible = rows.map(row => ({ id: row.id, metricLatest: row }));
  return summarizeHealth(await withSampleTiming(session, overview.servers, visible));
}
