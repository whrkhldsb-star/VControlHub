import { Prisma, type CommandOrigin, type CommandRequestStatus, type MetricSnapshot } from "@prisma/client";
import { recentServerIncidents } from "@/lib/alert/incident-access";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { isOutcomeUnknown } from "@/lib/command/dispatch-evidence";
import { appTimeZoneDateKey, shiftAppTimeZoneDay } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

type Host = { id: string; teamId: string | null };
type Window = { gte: Date; lte: Date };
const EVIDENCE_LIMIT = 12;

// Approval and a reserved slot can both precede dispatch by hours. Prefer the transport receipt.
// compat(remove by 2027-06-30): completed targets from before transport markers still have a target start.
function targetDispatches(server: Host) {
  return Prisma.sql`
    SELECT r.id, r.origin, t.status, t."finishedAt", t."outcomeUnknown", t."exitCode",
      coalesce(t."sshDispatchedAt",
        CASE WHEN t."executionChannel" = 'AGENT' THEN (
          SELECT max(j."claimedAt") FROM server_agent_jobs j
          WHERE j."commandTargetId" = t.id AND j."serverId" = t."serverId"
        ) END,
        CASE WHEN t.status = 'COMPLETED' AND t."executionChannel" IS NULL THEN t."startedAt" END
      ) AS at
    FROM command_targets t JOIN command_requests r ON r.id = t."commandRequestId"
    WHERE t."serverId" = ${server.id} AND r."teamId" IS NOT DISTINCT FROM ${server.teamId}::text`;
}

async function executionEvidence(tx: Prisma.TransactionClient, server: Host, window: Window) {
  const targets = await tx.$queryRaw<Array<{
    id: string; origin: CommandOrigin; at: Date; finishedAt: Date | null;
    status: CommandRequestStatus; outcomeUnknown: boolean; exitCode: number | null;
  }>>`
    SELECT * FROM (${targetDispatches(server)}) dispatched
    WHERE at BETWEEN ${window.gte} AND ${window.lte}
    ORDER BY at DESC, id DESC LIMIT ${EVIDENCE_LIMIT}`;
  const logs = targets.length ? await tx.executionLog.groupBy({
    by: ["commandRequestId"],
    where: { serverId: server.id, commandRequestId: { in: targets.map(target => target.id) }, createdAt: window },
    _count: { _all: true }, _max: { createdAt: true },
  }) : [];
  const byCommand = new Map(logs.map(row => [row.commandRequestId, row]));
  return targets.map(({ id, origin, at, finishedAt, ...result }) => {
    const log = byCommand.get(id);
    return {
      id, origin, at: at.toISOString(),
      finishedAt: finishedAt?.toISOString() ?? null, status: result.status, outcomeUnknown: isOutcomeUnknown(result),
      exitCode: result.exitCode, logCount: log?._count._all ?? 0, lastLogAt: log?._max.createdAt?.toISOString() ?? null,
    };
  });
}

// Only read installed-service state already recorded by the hub. Do not contact a daemon during a history query.
async function containerEvidence(tx: Prisma.TransactionClient, session: TeamSession, serverId: string) {
  if (!sessionHasPermission(session, "docker:manage")) return undefined;
  const allowed = await tx.server.findFirst({ where: { id: serverId, ...serverTeamWhere(session, "connect") }, select: { id: true } });
  if (!allowed) return undefined;
  const services = await tx.quickService.findMany({
    where: { serverId, instanceKey: serverId, status: { not: "available" } },
    select: { slug: true, status: true, updatedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: EVIDENCE_LIMIT,
  });
  return services.map(({ slug, status, updatedAt }) => ({ slug, status, recordedAt: updatedAt.toISOString() }));
}

async function deploymentEvidence(tx: Prisma.TransactionClient, server: Host, window: Window, peakAt: Date | null) {
  // Keep the visible list in the current window. The closest earlier deployment can fall in
  // the comparison window, or outside the list when more than twelve ran after the peak.
  const runs = await tx.$queryRaw<Array<{
    id: string; status: string; at: Date; completedAt: Date | null; beforePeak: boolean;
  }>>`
    WITH deployed AS (
      SELECT d.id, t.status, t.at, t."finishedAt" AS "completedAt"
      FROM (${targetDispatches(server)}) t JOIN deployment_runs d ON d."commandRequestId" = t.id
      WHERE d."teamId" IS NOT DISTINCT FROM ${server.teamId}::text AND ${server.id} = ANY(d."serverIds")
        AND t.at BETWEEN ${previousWindowStart(window)} AND ${window.lte}
    )
    (SELECT *, false AS "beforePeak" FROM deployed WHERE at >= ${window.gte}
      ORDER BY at DESC, id DESC LIMIT ${EVIDENCE_LIMIT})
    UNION ALL
    (SELECT *, true AS "beforePeak" FROM deployed WHERE at < ${peakAt} ORDER BY at DESC, id DESC LIMIT 1)
    ORDER BY at DESC, id DESC`;
  const preceding = runs.find(run => run.beforePeak);
  return {
    deployments: runs.filter(run => !run.beforePeak).map(({ id, status, at, completedAt }) => ({
      id, status, at: at.toISOString(), completedAt: completedAt?.toISOString() ?? null,
    })),
    ...(preceding && peakAt && { deploymentBeforePeak: {
      id: preceding.id, secondsBefore: Math.floor((peakAt.getTime() - preceding.at.getTime()) / 1000),
    } }),
  };
}

function previousWindowStart(window: Window) {
  return new Date(2 * window.gte.getTime() - window.lte.getTime());
}

type Summary = {
  current: boolean;
  samples: number;
  offline: number;
  cpuAverage: number | null;
  cpuPeak: number | null;
  memoryPeak: number | null;
  diskPeak: number | null;
  loadPeak: number | null;
  processPeak: number | null;
  lastSample: Date;
};

/** Two adjacent windows on the same server. Offline placeholders must never lower the baseline. */
async function resourceEvidence(tx: Prisma.TransactionClient, server: Host, window: Window) {
  const previous = previousWindowStart(window);
  // Bound the scan by the indexed insertion time. A slow fleet collection can commit a
  // sample in the next window, so use its observation time for both the aggregate and peak.
  const measuredAt = Prisma.sql`coalesce("observedAt", "createdAt")`;
  const history = Prisma.sql`
    FROM metric_snapshots
    WHERE "serverId" = ${server.id} AND "teamId" IS NOT DISTINCT FROM ${server.teamId}::text
      AND "createdAt" BETWEEN ${previous} AND ${window.lte}`;
  const rows = await tx.$queryRaw<Summary[]>`
    SELECT ${measuredAt} >= ${window.gte} AS current, count(*)::int AS samples,
      count(*) FILTER (WHERE NOT "isOnline")::int AS offline,
      avg("cpuUsage") FILTER (WHERE "isOnline") AS "cpuAverage",
      max("cpuUsage") FILTER (WHERE "isOnline") AS "cpuPeak",
      max("memUsage") FILTER (WHERE "isOnline") AS "memoryPeak",
      max("diskUsage") FILTER (WHERE "isOnline") AS "diskPeak",
      max(load1) FILTER (WHERE "isOnline") AS "loadPeak",
      max("processCount") FILTER (WHERE "isOnline") AS "processPeak", max(${measuredAt}) AS "lastSample"
    ${history} AND ${measuredAt} BETWEEN ${previous} AND ${window.lte}
    GROUP BY 1`;
  const [peak] = await tx.$queryRaw<Array<Pick<MetricSnapshot,
    "createdAt" | "cpuUsage" | "memUsage" | "diskUsage" | "load1" | "processCount" | "tcpConnections"
  >>>`
    SELECT ${measuredAt} AS "createdAt", "cpuUsage", "memUsage", "diskUsage", load1, "processCount", "tcpConnections"
    ${history} AND ${measuredAt} BETWEEN ${window.gte} AND ${window.lte} AND "isOnline" AND "cpuUsage" IS NOT NULL
    ORDER BY "cpuUsage" DESC, ${measuredAt} DESC, id DESC LIMIT 1`;
  const summarize = (current: boolean) => {
    const row = rows.find(item => item.current === current);
    if (!row) return null;
    const { current: _current, lastSample, ...values } = row;
    return { ...values, lastSample: lastSample.toISOString() };
  };
  return {
    current: summarize(true), previous: summarize(false),
    cpuPeakSample: peak ? { ...peak, createdAt: peak.createdAt.toISOString() } : null,
  };
}

/** The API, the server card and assistants all see this bounded, text-free projection. */
export async function getServerDiagnosis(session: TeamSession, serverId: string, hours = 24) {
  const asOf = new Date();
  const window = { gte: new Date(asOf.getTime() - hours * 3_600_000), lte: asOf };
  return prisma.$transaction(async tx => {
    const server = await tx.server.findFirst({
      where: { id: serverId, ...serverTeamWhere(session) }, select: { id: true, teamId: true },
    });
    if (!server) throw new NotFoundError(t("backend.server.nodeNotFound"));
    const resources = await resourceEvidence(tx, server, window);
    const days = await tx.serverUptimeSnapshot.findMany({
      where: { serverId, date: { gte: shiftAppTimeZoneDay(asOf, -7), lt: shiftAppTimeZoneDay(asOf, 0) } },
      select: { date: true, cpuAverage: true, cpuPeak: true, memoryPeak: true, diskPeak: true, checkCount: true },
      orderBy: { date: "asc" },
    });
    const containers = await containerEvidence(tx, session, server.id);
    const peakAt = resources.cpuPeakSample?.createdAt;
    const deployment = sessionHasPermission(session, "deploy:read")
      ? await deploymentEvidence(tx, server, window, peakAt ? new Date(peakAt) : null) : undefined;
    const executions = sessionHasPermission(session, "command:read") ? await executionEvidence(tx, server, window) : undefined;
    const incidents = sessionHasPermission(session, "notification:manage")
      ? (await recentServerIncidents(tx, session, server, false, EVIDENCE_LIMIT))
        .filter(row => row.createdAt >= window.gte && row.createdAt <= asOf)
        .map(({ id, createdAt, status, metric }) => ({ id, status, metric, at: createdAt.toISOString() }))
      : undefined;
    return {
      serverId, asOf: asOf.toISOString(), since: window.gte.toISOString(), hours, ...resources,
      lastSevenDays: days.map(day => ({ ...day, date: appTimeZoneDateKey(day.date) })),
      ...(containers && { containers }),
      ...deployment, ...(executions && { executions }), ...(incidents && { incidents }),
    };
  }, { isolationLevel: "RepeatableRead" });
}

export type ServerDiagnosis = Awaited<ReturnType<typeof getServerDiagnosis>>;
