/**
 * `list_servers` and `get_server_status`: the servers page's inventory query under the token's customer, plus the
 * newest stored metrics. Nothing here probes a host: a reading is what the hub last sampled, with its time.
 */
import { z } from "zod";
import type { TeamSession } from "@/lib/auth/team-scope";
import { serverStatusSummary, serverSummaries } from "@/lib/operations/server-inventory";
import { bearerAccess, serverRead, serverStatusRead } from "@/lib/operations/access";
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
    "Find servers by name, host, tag or OS. Returns id, name, host, management channel, Agent connectivity",
    "and latest stored CPU, memory, disk and load samples. Missing metrics means no sample yet. Use id or exact name for status.",
  ].join(" "),
  input: listServersInput,
  access: bearerAccess(serverRead, true),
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
    "Read a server's last stored sample, timestamps, uptime, connectivity, watched services and up to three visible recent commands.",
    "Use services for live service state and commands with action result for command output.",
  ].join(" "),
  input: z.object({
    server: z.string().trim().min(1).max(200).describe("The server's id, or its exact name as servers (list) shows it."),
  }).strict(),
  access: bearerAccess(serverStatusRead, true),
  annotations: { title: "Get server status", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    const server = await findServer(session, input.server);
    return serverStatusSummary(session, server, context.links.commandRequest);
  },
});

export const serverTools = [listServers, getServerStatus];
