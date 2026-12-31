import type { Prisma } from "@prisma/client";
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

async function executionEvidence(tx: Prisma.TransactionClient, server: Host, window: Window) {
  const targets = await tx.commandTarget.findMany({
    where: { serverId: server.id, commandRequest: { teamId: server.teamId, createdAt: window } },
    select: {
      commandRequestId: true, startedAt: true, finishedAt: true, status: true, outcomeUnknown: true, exitCode: true,
      commandRequest: { select: { createdAt: true, origin: true } },
    },
    orderBy: [{ commandRequest: { createdAt: "desc" } }, { id: "desc" }],
    take: EVIDENCE_LIMIT,
  });
  const logs = targets.length ? await tx.executionLog.groupBy({
    by: ["commandRequestId"],
    where: { serverId: server.id, commandRequestId: { in: targets.map(target => target.commandRequestId) }, createdAt: window },
    _count: { _all: true }, _max: { createdAt: true },
  }) : [];
  const byCommand = new Map(logs.map(row => [row.commandRequestId, row]));
  return targets.map(({ commandRequestId, commandRequest, startedAt, finishedAt, ...result }) => {
    const log = byCommand.get(commandRequestId);
    return {
      id: commandRequestId, origin: commandRequest.origin, at: (startedAt ?? commandRequest.createdAt).toISOString(),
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

async function deploymentEvidence(tx: Prisma.TransactionClient, server: Host, window: Window) {
  const runs = await tx.deploymentRun.findMany({
    where: { teamId: server.teamId, serverIds: { has: server.id }, createdAt: window },
    select: { id: true, status: true, createdAt: true, completedAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: EVIDENCE_LIMIT,
  });
  return runs.map(({ id, status, createdAt, completedAt }) => ({
    id, status, at: createdAt.toISOString(), completedAt: completedAt?.toISOString() ?? null,
  }));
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
  const previous = new Date(2 * window.gte.getTime() - window.lte.getTime());
  const rows = await tx.$queryRaw<Summary[]>`
    SELECT "createdAt" >= ${window.gte} AS current, count(*)::int AS samples,
      count(*) FILTER (WHERE NOT "isOnline")::int AS offline,
      avg("cpuUsage") FILTER (WHERE "isOnline") AS "cpuAverage",
      max("cpuUsage") FILTER (WHERE "isOnline") AS "cpuPeak",
      max("memUsage") FILTER (WHERE "isOnline") AS "memoryPeak",
      max("diskUsage") FILTER (WHERE "isOnline") AS "diskPeak",
      max(load1) FILTER (WHERE "isOnline") AS "loadPeak",
      max("processCount") FILTER (WHERE "isOnline") AS "processPeak", max("createdAt") AS "lastSample"
    FROM metric_snapshots
    WHERE "serverId" = ${server.id} AND "teamId" IS NOT DISTINCT FROM ${server.teamId}::text
      AND "createdAt" BETWEEN ${previous} AND ${window.lte}
    GROUP BY 1`;
  const peak = await tx.metricSnapshot.findFirst({
    where: { serverId: server.id, teamId: server.teamId, createdAt: window, isOnline: true, cpuUsage: { not: null } },
    orderBy: [{ cpuUsage: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true, cpuUsage: true, memUsage: true, diskUsage: true, load1: true, processCount: true, tcpConnections: true },
  });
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
    const deployments = sessionHasPermission(session, "deploy:read") ? await deploymentEvidence(tx, server, {
      gte: new Date(window.gte.getTime() - hours * 3_600_000), lte: asOf,
    }) : undefined;
    const peakAt = resources.cpuPeakSample?.createdAt;
    const preceding = peakAt && deployments?.find(run => run.at <= peakAt);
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
      ...(preceding && peakAt && { deploymentBeforePeak: {
        id: preceding.id, secondsBefore: Math.floor((Date.parse(peakAt) - Date.parse(preceding.at)) / 1000),
      } }),
      ...(deployments && { deployments }), ...(executions && { executions }), ...(incidents && { incidents }),
    };
  }, { isolationLevel: "RepeatableRead" });
}

export type ServerDiagnosis = Awaited<ReturnType<typeof getServerDiagnosis>>;
