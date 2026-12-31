import { sampledEndpoint, sampledServerScope } from "@/lib/monitoring";
import { pruneSampleBatches, sampleId, withSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { Prisma } from "@prisma/client";
import { rawServerScope, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { shiftAppTimeZoneDay } from "@/lib/datetime/time-zone";
import { formatUptimeDay } from "@/lib/uptime/internal";
import { createLogger } from "@/lib/logging";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { normalizeServerMetrics, pgNonnegativeInt } from "@/lib/public-status/normalize";
import { writeLatestMetrics, type LatestMetricInput } from "@/lib/public-status/latest-writer";
import type { HealthOverview } from "./service-types";
import type { ServerHealth } from "@/lib/monitoring";
import { HEALTH_SAMPLE_INTERVAL_MINUTES } from "@/lib/monitoring/sample-interval";

const logger = createLogger("health-metrics");

async function teamIdByServerIds(serverIds: string[], db: Prisma.TransactionClient): Promise<Map<string, string | null>> {
  if (serverIds.length === 0) return new Map();
  const rows = await db.server.findMany({
    where: { id: { in: serverIds } },
    select: { id: true, teamId: true },
  });
  return new Map(rows.map((r) => [r.id, r.teamId ?? null]));
}

function probeColumns(server: ServerHealth) {
  if (server.probeStatus === "ok") {
    return { probeStatus: "ok", probeLatencyMs: typeof server.latencyMs === "number" ? server.latencyMs : null };
  }
  if (server.probeStatus === "failed") return { probeStatus: "failed", probeLatencyMs: null };
  return { probeStatus: null, probeLatencyMs: null };
}

/** The normalised "latest" row for one checked server (see server_metric_latest). */
export function latestMetricInput(server: ServerHealth, checkedAt: Date, intervalSeconds: number): LatestMetricInput | null {
  if (!server.enabled) return null;
  const probe = server.probeStatus
    ? { at: checkedAt, ok: server.probeStatus === "ok", latencyMs: server.probeStatus === "ok" && typeof server.latencyMs === "number" ? server.latencyMs : null }
    : null;
  // Reachable without a metrics channel: online, nothing measured.
  if (server.metricsUnavailable) return { serverId: server.serverId, checkedAt, online: true, intervalSeconds, probe };
  const sampledAt = server.metrics ? new Date(server.metrics.timestamp) : null;
  if (server.metrics && sampledAt && Number.isFinite(sampledAt.getTime())) {
    return {
      serverId: server.serverId,
      checkedAt,
      online: true,
      intervalSeconds,
      metrics: { sampledAt, source: server.metrics.source ?? "ssh", values: normalizeServerMetrics(server.metrics) },
      probe,
    };
  }
  if (server.status === "offline" || server.status === "warning" || server.status === "unknown") {
    return {
      serverId: server.serverId,
      checkedAt,
      online: false,
      offlineReason: server.probeStatus === "failed" || server.status === "offline" ? "unreachable" : "collect_failed",
      intervalSeconds,
      probe,
    };
  }
  return null;
}

/**
 * Persist one fleet sample in a single batch.
 *
 * Offline nodes are explicit discontinuities (`isOnline=false`).
 * Warning nodes without metrics (TCP up, SSH auth/command failed) are also
 * recorded as offline samples — otherwise the chart/status page looks like
 * the host "vanished" after the last successful poll, even though health
 * collection still runs every few minutes.
 *
 * Each row records the sampler interval it was taken at and the TCP probe
 * outcome, and every checked server's normalised latest numbers are upserted
 * for the status board (readers never probe hosts themselves).
 */
export async function snapshotHealthOverview(
  overview: HealthOverview,
  options: { intervalSeconds?: number; checkedAt?: Date; claim?: SamplingClaim } = {},
) {
  const intervalSeconds = Math.max(1, Math.round(options.intervalSeconds ?? HEALTH_SAMPLE_INTERVAL_MINUTES * 60));
  const checkedAt = options.checkedAt ?? new Date();
  const base = overview.servers.flatMap((server): Array<Omit<Prisma.MetricSnapshotCreateManyInput, "teamId">> => {
    if (!server.enabled) return [];
    // The entire fleet is persisted together. An Agent report can also be reused across passes.
    // Preserve the actual measurement time separately from the history bucket's insertion time.
    const at = Date.parse(server.metrics?.timestamp ?? server.lastCheck);
    const observedAt = Number.isFinite(at) ? new Date(at) : null;
    const extra = { intervalSeconds, observedAt, ...probeColumns(server) };
    if (server.status === "offline") {
      return [{ serverId: server.serverId, cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, ...extra }];
    }
    // Online with nothing measured: no values, so no reader averages zeros.
    if (server.metricsUnavailable) {
      return [{ serverId: server.serverId, cpuUsage: null, memUsage: null, diskUsage: null, isOnline: true, ...extra }];
    }
    // SSH auth / collect failure still means "not online for metrics".
    if (server.cpu === undefined && server.mem === undefined && server.diskMax === undefined) {
      if (server.status === "warning" || server.status === "unknown") {
        return [{ serverId: server.serverId, cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, ...extra }];
      }
      return [];
    }
    const load1 = server.loadAvg1m ?? server.metrics?.cpu.loadAvg?.[0];
    return [{
      serverId: server.serverId,
      cpuUsage: server.cpu ?? null,
      memUsage: server.mem ?? null,
      diskUsage: server.diskMax ?? null,
      isOnline: true,
      load1: typeof load1 === "number" && Number.isFinite(load1) ? load1 : null,
      processCount: pgNonnegativeInt(server.metrics?.system?.processes),
      tcpConnections: pgNonnegativeInt(server.metrics?.system?.tcpConnections),
      udpConnections: pgNonnegativeInt(server.metrics?.system?.udpConnections),
      ...extra,
    }];
  });
  const latest = overview.servers
    .map((server) => {
      const input = latestMetricInput(server, checkedAt, intervalSeconds);
      if (input) input[sampledEndpoint] = server[sampledEndpoint];
      return input;
    })
    .filter((row): row is LatestMetricInput => row !== null);
  if (latest.length > 0) {
    // The status board's copy must not cost the durable history sample.
    await writeLatestMetrics(latest, options.claim).catch((error) => {
      options.claim?.signal.throwIfAborted();
      if (error instanceof LeaseLostError) throw error;
      logger.warn("latest metric upsert failed", { error: error instanceof Error ? error.message : String(error) });
    });
  }
  if (base.length === 0) return { count: 0 };
  return withSamplingClaim(options.claim, async (tx) => {
    const ids = base.map(row => row.serverId);
    const bound = overview.servers.some(server => server[sampledEndpoint]);
    const teamMap = bound ? new Map((await tx.$queryRaw<{ id: string; teamId: string | null }[]>`
      SELECT s.id, s."teamId" FROM servers s WHERE s.id = ANY(${ids}::text[])
      ${sampledServerScope(overview.servers)} ORDER BY s.id FOR SHARE OF s`).map(row => [row.id, row.teamId]))
      : await teamIdByServerIds(ids, tx);
    const data = base.filter(row => !bound || teamMap.has(row.serverId)).map((row) => ({
      ...row, teamId: teamMap.get(row.serverId) ?? null,
      ...(options.claim ? { id: sampleId("health", options.claim.jobId, row.serverId) } : {}),
    }));
    return tx.metricSnapshot.createMany({ data, ...(options.claim ? { skipDuplicates: true } : {}) });
  }, overview.servers.some(server => server[sampledEndpoint]));
}

export async function pruneMetricSnapshots(olderThan: Date, claim?: SamplingClaim) {
  const where = { createdAt: { lt: olderThan } };
  return pruneSampleBatches(
    claim,
    (tx, limit) => tx.metricSnapshot.deleteMany({ where, limit }),
    async tx => (await tx.metricSnapshot.findFirst({ where, orderBy: { createdAt: "asc" }, select: { createdAt: true } }))?.createdAt ?? null,
  );
}

export type MetricHistoryPoint = {
  cpuUsage: number | null;
  memUsage: number | null;
  diskUsage: number | null;
  isOnline: boolean;
  createdAt: Date;
  intervalSeconds: number;
};

/**
 * The window's samples, thinned evenly to at most the old 5-minute point
 * budget and always ending at the newest sample. The budget used to be a
 * `take` on the oldest rows: at a 1-minute cadence "24 hours" stopped 19
 * hours ago.
 */
export async function getMetricHistory(serverId: string, hours: number = 24, session?: TeamSession): Promise<MetricHistoryPoint[]> {
  const normalizedHours = Math.min(Math.max(Math.floor(hours), 1), 168);
  const since = new Date(Date.now() - normalizedHours * 3_600_000);
  const maxPoints = Math.min(2_100, normalizedHours * 12 + 12);
  return prisma.$queryRaw<MetricHistoryPoint[]>(Prisma.sql`
    SELECT "cpuUsage", "memUsage", "diskUsage", "isOnline", "createdAt", "intervalSeconds"
    FROM (
      SELECT "cpuUsage", "memUsage", "diskUsage", "isOnline", "createdAt", "intervalSeconds",
        row_number() OVER (ORDER BY "createdAt" DESC, id DESC) AS rn,
        count(*) OVER () AS total
      FROM metric_snapshots
      -- Rows without values (a server with no metrics channel) have nothing to chart.
      WHERE "serverId" = ${serverId} AND "createdAt" >= ${since}
        AND ("cpuUsage" IS NOT NULL OR "memUsage" IS NOT NULL OR "diskUsage" IS NOT NULL)
        ${session ? Prisma.sql`AND EXISTS (SELECT 1 FROM servers s WHERE s.id = "serverId" AND ${rawServerScope(session, "canRead")})` : Prisma.empty}
    ) window_rows
    WHERE (rn - 1) % GREATEST(1, CEIL(total::numeric / ${maxPoints}))::bigint = 0
    ORDER BY "createdAt" ASC
  `);
}

/** Match the rollup clock and include today in the 90-day window. */
export async function getServerUptime(serverId: string) {
  const snapshots = await prisma.serverUptimeSnapshot.findMany({
    where: { serverId, date: { gte: shiftAppTimeZoneDay(new Date(), -89) } },
    orderBy: { date: "asc" },
    take: 90,
  });
  return snapshots.map(formatUptimeDay);
}
