import { rawServerScope, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { sampledServerScope, type ServerHealth } from "@/lib/monitoring";
import { HEALTH_SAMPLE_INTERVAL_MINUTES } from "@/lib/uptime/sample-interval";

type SampleRun = {
  id: string;
  lastSuccess: Date | null;
  firstFailure: Date | null;
  lastFailure: Date | null;
  intervalSeconds: number | null;
};

// Allow scheduling jitter, but a missed sample breaks the evidence for a continuous run.
const MAX_GAP_MS_PER_SECOND = 1_500;

async function failureRuns(session: TeamSession, servers: ServerHealth[]) {
  if (!servers.length) return new Map<string, SampleRun>();
  const ids = servers.map(server => server.serverId);
  // Only read the tail after the most recent success. The latest row keeps
  // the host's sample time even when its history has already been pruned.
  const rows = await prisma.$queryRaw<SampleRun[]>`
    SELECT s.id, CASE WHEN ok.measured THEN ok."createdAt" END AS "lastSuccess", failures.*
    FROM servers s
    LEFT JOIN server_metric_latest l ON l."serverId" = s.id
    LEFT JOIN LATERAL (
      SELECT "createdAt", ("cpuUsage" IS NOT NULL OR "memUsage" IS NOT NULL OR "diskUsage" IS NOT NULL) AS measured
      FROM metric_snapshots
      WHERE "serverId" = s.id AND "isOnline"
      ORDER BY "createdAt" DESC LIMIT 1
    ) ok ON true
    LEFT JOIN LATERAL (
      SELECT MAX(at) FILTER (WHERE prev IS NULL OR extract(epoch FROM at - prev) * 1000 >= cadence * ${MAX_GAP_MS_PER_SECOND}) AS "firstFailure",
        MAX(at) AS "lastFailure", (array_agg(cadence ORDER BY at DESC))[1] AS "intervalSeconds"
      FROM (
        SELECT "createdAt" AS at, lag("createdAt") OVER (ORDER BY "createdAt", id) AS prev,
          COALESCE("intervalSeconds", ${HEALTH_SAMPLE_INTERVAL_MINUTES * 60}::int) AS cadence
        FROM metric_snapshots
        WHERE "serverId" = s.id AND NOT "isOnline"
          AND "createdAt" > COALESCE(GREATEST(ok."createdAt", l."metricsAt"), '-infinity'::timestamp)
      ) tail
    ) failures ON true
    WHERE s.id = ANY(${ids}::text[]) AND ${rawServerScope(session, "canRead")}
      ${sampledServerScope(servers)}`;
  return new Map(rows.map(row => [row.id, row]));
}

type VisibleServer = { id: string; metricLatest: { metricsAt: Date | null; intervalSeconds: number | null } | null };

export async function withSampleTiming(session: TeamSession, servers: ServerHealth[], visible: VisibleServer[]) {
  const byId = new Map(visible.map(row => [row.id, row]));
  const current = servers.filter(server => byId.has(server.serverId));
  const runs = await failureRuns(session, current.filter(server => server.status === "offline" || server.error));
  return current.map(server => {
    const latest = byId.get(server.serverId)?.metricLatest;
    const run = runs.get(server.serverId);
    const interval = run?.intervalSeconds ?? latest?.intervalSeconds;
    const sinceLastFailure = run?.lastFailure ? Date.parse(server.lastCheck) - run.lastFailure.getTime() : Infinity;
    const continuous = interval && sinceLastFailure >= 0 && sinceLastFailure < interval * MAX_GAP_MS_PER_SECOND;
    return {
      ...server,
      lastSampleAt: server.metrics?.timestamp ?? latest?.metricsAt?.toISOString() ?? run?.lastSuccess?.toISOString() ?? null,
      failedSince: server.enabled && continuous ? run?.firstFailure?.toISOString() : undefined,
      samplingIntervalSeconds: interval,
    };
  });
}
