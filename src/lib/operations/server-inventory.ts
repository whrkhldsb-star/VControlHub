/** Read-only inventory projections shared by REST, MCP and web chat. */
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { listCommandTargetOptions } from "@/lib/command/service";
import { prisma } from "@/lib/db";
import type { getServerInventory } from "@/lib/server/inventory";
import { watchedServicesOf } from "@/lib/server-services";

type InventoryServer = Awaited<ReturnType<typeof getServerInventory>>["servers"][number];

const METRIC_SELECT = {
  serverId: true, checkedAt: true, online: true, offlineReason: true, metricsAt: true,
  cpuUsage: true, load1: true, load5: true, load15: true, memUsage: true, memUsedMb: true, memTotalMb: true,
  diskUsage: true, diskUsedBytes: true, diskTotalBytes: true, uptimeSeconds: true,
} as const;

/** The newest stored sample of each server, read under the same server scope as the inventory. */
async function latestMetrics(session: TeamSession, serverIds: string[]) {
  if (!serverIds.length) return new Map<string, Awaited<ReturnType<typeof readMetricRows>>[number]>();
  const rows = await readMetricRows(session, serverIds);
  return new Map(rows.map((row) => [row.serverId, row]));
}

function readMetricRows(session: TeamSession, serverIds: string[]) {
  return prisma.serverMetricLatest.findMany({
    where: { serverId: { in: serverIds }, server: serverTeamWhere(session) },
    select: METRIC_SELECT,
  });
}

const percent = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

function metricSummary(metric: Awaited<ReturnType<typeof readMetricRows>>[number]) {
  return {
    online: metric.online,
    checkedAt: metric.checkedAt.toISOString(),
    sampledAt: metric.metricsAt?.toISOString() ?? null,
    cpuPercent: percent(metric.cpuUsage),
    memoryPercent: percent(metric.memUsage),
    diskPercent: percent(metric.diskUsage),
    load1: metric.load1,
  };
}

/** Attach a single batch of samples to already projected, caller-visible inventory rows. */
export async function withInventoryMetrics<T extends { id: string }>(session: TeamSession, servers: T[]) {
  const metrics = await latestMetrics(session, servers.map(server => server.id));
  return servers.map(server => {
    const metric = metrics.get(server.id);
    return { ...server, metrics: metric ? metricSummary(metric) : null };
  });
}

function serverSummary(server: InventoryServer) {
  const agent = server.managementMode === "AGENT";
  return {
    id: server.id,
    name: server.name,
    host: server.host,
    operatingSystem: server.operatingSystem,
    management: agent ? "agent" : "ssh",
    enabled: server.enabled,
    tags: server.tags,
    agent: agent ? { online: server.agent.online, lastSeenAt: server.agent.lastSeenAt } : null,
  };
}

export function serverSummaries(session: TeamSession, servers: InventoryServer[]) {
  return withInventoryMetrics(session, servers.map(serverSummary));
}

export async function serverStatusSummary(session: TeamSession, server: InventoryServer, commandLink: (id: string) => string) {
  const [metrics, targets, watchedServices] = await Promise.all([latestMetrics(session, [server.id]), listCommandTargetOptions(session), watchedServicesOf(server.id)]);
  const metric = metrics.get(server.id);
  const target = targets.find((option) => option.id === server.id);
  return {
    ...serverSummary(server),
    description: server.description ?? null,
    metrics: metric ? {
      ...metricSummary(metric),
      offlineReason: metric.offlineReason,
      load5: metric.load5,
      load15: metric.load15,
      memoryUsedMb: metric.memUsedMb,
      memoryTotalMb: metric.memTotalMb,
      diskUsedBytes: metric.diskUsedBytes,
      diskTotalBytes: metric.diskTotalBytes,
      uptimeSeconds: metric.uptimeSeconds,
    } : null,
    // The services marked "tell me when it stops" on the services page, as the newest check saw them.
    watchedServices,
    // Not offered at all: the token's owner may see this server but not connect to it.
    commandTarget: target ? { available: target.available, reason: target.reason } : { available: false, reason: "no-access" },
    recentCommands: server.latestCommands.map((command) => ({
      id: command.id,
      title: command.title,
      status: command.requestStatus,
      targetStatus: command.targetStatus,
      createdAt: command.createdAt,
      url: commandLink(command.id),
    })),
  };
}
