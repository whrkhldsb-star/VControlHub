/** Read-only inventory projections shared by REST, MCP and web chat. */
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { listCommandTargetOptions } from "@/lib/command/service";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getServerInventory } from "@/lib/server/inventory";
import { watchedServicesOf } from "@/lib/server-services";

/** Inventory pages read per call (12 servers each): far above a fleet one person runs, and bounded. */
const MAX_INVENTORY_PAGES = 25;

type InventoryServer = Awaited<ReturnType<typeof getServerInventory>>["servers"][number];

/** Every inventory page for this filter, as the servers page counts and orders them. */
export async function readInventory(session: TeamSession, filter: Record<string, unknown>) {
  const servers: InventoryServer[] = [];
  for (let page = 1; page <= MAX_INVENTORY_PAGES; page++) {
    const result = await getServerInventory(session, { ...filter, page });
    servers.push(...result.servers);
    const pages = Math.ceil(result.stats.matching / result.pageSize);
    if (page >= pages) return { servers, total: result.stats.matching, complete: true };
  }
  return { servers, total: servers.length, complete: false };
}

/** The one of `candidates` named `reference`: exactly, else regardless of case; refused when none or several fit. */
export function pickNamedServer<T extends { id: string; name: string }>(candidates: readonly T[], reference: string): T {
  const exact = candidates.filter((server) => server.name === reference);
  const matches = exact.length ? exact : candidates.filter((server) => server.name.toLowerCase() === reference.toLowerCase());
  if (matches.length > 1) {
    throw new ValidationError(t("backend.mcp.serverAmbiguous", { count: matches.length, server: reference, ids: matches.map((server) => server.id).join(", ") }));
  }
  if (!matches[0]) throw new NotFoundError(t("backend.mcp.serverNotFound", { server: reference }));
  return matches[0];
}

/** The one server `reference` names: an id, else an exact name (case-sensitive first), under the read scope. */
export async function findServer(session: TeamSession, reference: string) {
  const byId = await getServerInventory(session, { serverId: reference });
  if (byId.servers[0]?.id === reference) return byId.servers[0];
  const { servers } = await readInventory(session, { query: reference });
  return pickNamedServer(servers, reference);
}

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

/** Safe for an inventory-only chat transcript: no command titles, server notes or target information. */
export async function serverSnapshot(session: TeamSession, server: InventoryServer, includeReason = false) {
  const [metrics, watchedServices] = await Promise.all([latestMetrics(session, [server.id]), watchedServicesOf(server.id)]);
  const metric = metrics.get(server.id);
  return {
    ...serverSummary(server),
    metrics: metric ? {
      ...metricSummary(metric),
      ...(includeReason && { offlineReason: metric.offlineReason }),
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
  };
}

export async function serverStatusSummary(session: TeamSession, server: InventoryServer, commandLink: (id: string) => string) {
  const [snapshot, targets] = await Promise.all([serverSnapshot(session, server, true), listCommandTargetOptions(session)]);
  const target = targets.find((option) => option.id === server.id);
  return {
    ...snapshot,
    description: server.description ?? null,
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
