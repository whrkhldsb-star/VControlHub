/**
 * `list_servers` and `get_server_status`: the servers page's inventory query under the token's customer, plus the
 * newest stored metrics. Nothing here probes a host: a reading is what the hub last sampled, with its time.
 */
import { z } from "zod";
import type { TeamSession } from "@/lib/auth/team-scope";
import { serverStatusSummary, serverSummaries } from "@/lib/operations/server-inventory";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getServerInventory } from "@/lib/server/inventory";
import { defineTool } from "./tool-types";

/** Inventory pages read per call (12 servers each): far above a fleet one person runs, and bounded. */
const MAX_INVENTORY_PAGES = 25;

type InventoryServer = Awaited<ReturnType<typeof getServerInventory>>["servers"][number];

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
    return {
      total,
      ...(complete ? {} : { truncated: true }),
      servers: await serverSummaries(session, servers),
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
    return serverStatusSummary(session, server, context.links.commandRequest);
  },
});

export const serverTools = [listServers, getServerStatus];
