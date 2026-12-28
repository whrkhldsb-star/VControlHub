/** Read-only, credential-free inventory projection shared by REST and MCP. */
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

function serverSummary(server: InventoryServer, metric: Awaited<ReturnType<typeof readMetricRows>>[number] | undefined) {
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
    metrics: metric ? {
      online: metric.online,
      checkedAt: metric.checkedAt.toISOString(),
      sampledAt: metric.metricsAt?.toISOString() ?? null,
      cpuPercent: percent(metric.cpuUsage),
      memoryPercent: percent(metric.memUsage),
      diskPercent: percent(metric.diskUsage),
      load1: metric.load1,
    } : null,
  };
}

export async function serverSummaries(session: TeamSession, servers: InventoryServer[]) {
  const metrics = await latestMetrics(session, servers.map(server => server.id));
  return servers.map(server => serverSummary(server, metrics.get(server.id)));
}

export async function serverStatusSummary(session: TeamSession, server: InventoryServer, commandLink: (id: string) => string) {
  const [metrics, targets, watchedServices] = await Promise.all([latestMetrics(session, [server.id]), listCommandTargetOptions(session), watchedServicesOf(server.id)]);
  const metric = metrics.get(server.id);
  const target = targets.find((option) => option.id === server.id);
  const summary = serverSummary(server, metric);
  return {
    ...summary,
    description: server.description ?? null,
    metrics: metric ? {
      ...summary.metrics,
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
