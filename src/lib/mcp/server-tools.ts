/**
 * `list_servers` and `get_server_status`: the servers page's inventory query under the token's customer, plus the
 * newest stored metrics. Nothing here probes a host: a reading is what the hub last sampled, with its time.
 */
import { z } from "zod";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { listCommandTargetOptions } from "@/lib/command/service";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getServerInventory } from "@/lib/server/inventory";
import { watchedServicesOf } from "@/lib/server-services";
import { defineTool } from "./tool-types";

/** Inventory pages read per call (12 servers each): far above a fleet one person runs, and bounded. */
const MAX_INVENTORY_PAGES = 25;

type InventoryServer = Awaited<ReturnType<typeof getServerInventory>>["servers"][number];

const METRIC_SELECT = {
  serverId: true, checkedAt: true, online: true, offlineReason: true, metricsAt: true,
  cpuUsage: true, load1: true, load5: true, load15: true, memUsage: true, memUsedMb: true, memTotalMb: true,
  diskUsage: true, diskUsedBytes: true, diskTotalBytes: true, uptimeSeconds: true,
} as const;

/** Every inventory page for this filter, as the servers page counts and orders them. */
async function readInventory(session: TeamSession, filter: Record<string, unknown>) {
  const servers: InventoryServer[] = [];
  for (let page = 1; page <= MAX_INVENTORY_PAGES; page++) {
    const result = await getServerInventory(session, { ...filter, page });
    servers.push(...result.servers);
    const pages = Math.ceil(result.stats.matching / result.pageSize);
    if (page >= pages) return { servers, total: result.stats.matching, complete: true };
  }
  return { servers, total: servers.length, complete: false };
}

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

const listServersInput = z.object({
  query: z.string().trim().min(1).max(200).optional()
    .describe("Only servers whose name, host or one of whose tags contains this text (case-insensitive)."),
  operatingSystem: z.enum(["LINUX", "WINDOWS"]).optional().describe("Only servers with this operating system."),
}).strict();

const listServers = defineTool({
  name: "list_servers",
  description: [
    "List the servers this token may see in VControlHub, newest first: id, name, host, operating system, how the hub",
    "reaches it (`ssh`, or `agent` for the VControlHub Agent installed on the host, with whether the Agent is online and",
    "when it was last seen), whether it is enabled, its tags, and the newest stored metrics (CPU, memory and disk usage in",
    "percent, 1-minute load) with the time they were sampled. Metrics are what the hub last recorded, not a live probe;",
    "`metrics` is null for a server never sampled. Use a server's `id` or exact `name` with get_server_status for details",
    "and with run_command to run a command on it. A name is what the owner calls the server and may differ from its host",
    "name: to find the machine you run on, compare `host` with its address or run `hostname` on the likely one.",
  ].join(" "),
  input: listServersInput,
  access: { required: ["server:read"], readOnly: true },
  annotations: { title: "List servers", readOnlyHint: true, openWorldHint: false },
  async run(input, session) {
    const { servers, total, complete } = await readInventory(session, {
      ...(input.query ? { query: input.query } : {}),
      ...(input.operatingSystem ? { operatingSystem: input.operatingSystem } : {}),
    });
    const metrics = await latestMetrics(session, servers.map((server) => server.id));
    return {
      total,
      ...(complete ? {} : { truncated: true }),
      servers: servers.map((server) => serverSummary(server, metrics.get(server.id))),
    };
  },
});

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

const getServerStatus = defineTool({
  name: "get_server_status",
  description: [
    "Show one server by id or exact name: everything list_servers returns, plus the full newest stored sample (memory",
    "and disk used/total, load 1/5/15, uptime, and why the hub last found it offline), whether run_command can reach it",
    "now (and if not, why), its three most recent commands with their status and a link to each request in the",
    "website, and `watchedServices`: the services its owner marked to be told about when they stop, each with the state",
    "the newest check saw and since when it is down. Use get_command_result with a command's id to read its output, and",
    "list_services for all of the server's services.",
  ].join(" "),
  input: z.object({
    server: z.string().trim().min(1).max(200).describe("The server's id, or its exact name as list_servers shows it."),
  }).strict(),
  access: { required: ["server:read"], optional: ["command:read"], readOnly: true },
  annotations: { title: "Get server status", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    const server = await findServer(session, input.server);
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
        url: context.links.commandRequest(command.id),
      })),
    };
  },
});

export const serverTools = [listServers, getServerStatus];
