import { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { getReadableStorageScope } from "@/lib/storage/readable-scope";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config/env";
import { isGlobalTeamManager, rawServerProfileScope, rawServerScope, serverProfileTeamWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { serverCommandCounts } from "./service-profile-includes";
import { inventoryRows } from "./inventory-projection";
import { countFleetStates, FLEET_VERDICT_COLUMNS, fleetStateOf, type FleetVerdictRow } from "./fleet-state";
import { FLEET_STATES, type FleetState } from "./fleet-state-types";
import { isLocalHostLiteral } from "./host-address";
import { enrichServer } from "./service-internals";
import { OPERATION_TARGET_SELECT, operationTargetAvailability } from "@/lib/command/target-availability";

export const SERVER_PAGE_SIZE = 12;
/** `disabled` and `enabled` filter by the switch; the others by what an enabled server is now (`fleetStateOf`). */
export type InventoryStatus = "all" | FleetState | "disabled" | "enabled";
export type InventoryQuery = { query: string; operatingSystem: "all" | "LINUX" | "WINDOWS"; status: InventoryStatus; mode: "all" | "DIRECT" | "AGENT"; page: number };
// compat(remove by 2027-06-30): "enabled" is what the status filter offered before it named states; bookmarks from then still carry it.
const STATUS_FILTERS: ReadonlySet<unknown> = new Set<InventoryStatus>([...FLEET_STATES, "disabled", "enabled"]);
export function normalizeInventoryQuery(input: Record<string, unknown> = {}): InventoryQuery {
  const page = Number(input.page);
  return {
    operatingSystem: input.operatingSystem === "LINUX" || input.operatingSystem === "WINDOWS" ? input.operatingSystem : "all",
    query: typeof input.query === "string" ? input.query.trim().slice(0, 200) : "",
    status: STATUS_FILTERS.has(input.status) ? input.status as InventoryStatus : "all",
    mode: input.mode === "DIRECT" || input.mode === "AGENT" ? input.mode : "all",
    page: Number.isSafeInteger(page) && page > 0 ? Math.min(page, 1_000_000) : 1,
  };
}

function statusMatches(status: InventoryStatus, row: { enabled: boolean; state: FleetState | null }) {
  if (status === "all") return true;
  if (status === "disabled") return !row.enabled;
  if (status === "enabled") return row.enabled;
  return row.state === status;
}

/** A bound drive is visible under the same node and path grants as file listings. */
export async function readableBoundDriveIds(session: TeamSession) {
  const scope = await getReadableStorageScope(session);
  return scope && new Set([...scope.nodesWithoutGrants, ...scope.grantRules.map(rule => rule.storageNodeId)]);
}

/** Show the installer's configured destination, without URL credentials, path, or query. */
export function windowsAgentHub(address: string | undefined) {
  if (!address || !URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return { origin: url.origin, local: isLocalHostLiteral(url.hostname) };
}

/**
 * Count and select from one snapshot: one statement reads every server in the reader's scope with its stored verdict,
 * so the counts, the filter by state and the page agree. Relations are hydrated only for the visible page.
 */
export async function getServerInventory(session: TeamSession, input: Record<string, unknown> = {}) {
  const query = normalizeInventoryQuery(input);
  const serverId = typeof input.serverId === "string" ? input.serverId.trim().slice(0, 128) : "";
  const scope = rawServerScope(session, "canRead");
  const readable = await readableBoundDriveIds(session);
  const manageStorage = sessionHasPermission(session, "storage:manage-node");
  const pattern = `%${query.query.replace(/[\\%_]/g, "\\$&")}%`;
  const search = serverId ? Prisma.sql`s.id = ${serverId}` : query.query ? Prisma.sql`(s.name ILIKE ${pattern} OR s.host ILIKE ${pattern}
    OR EXISTS (SELECT 1 FROM unnest(s.tags) AS tag WHERE tag ILIKE ${pattern}))` : Prisma.sql`TRUE`;
  const mode = query.mode === "all" ? Prisma.sql`TRUE` : Prisma.sql`s."managementMode"::text = ${query.mode}`;
  const os = query.operatingSystem === "all" ? Prisma.sql`TRUE` : Prisma.sql`s."operatingSystem"::text = ${query.operatingSystem}`;
  const fleet = await prisma.$queryRaw<Array<FleetVerdictRow & { id: string; enabled: boolean; matches: boolean }>>(Prisma.sql`
    SELECT s.id, s.enabled, ${FLEET_VERDICT_COLUMNS}, (${search} AND ${mode} AND ${os}) AS matches
    FROM servers s LEFT JOIN server_metric_latest m ON m."serverId" = s.id
    WHERE ${scope} ORDER BY s."createdAt" DESC, s.id DESC`);
  const now = new Date();
  const classified = fleet.map((row) => ({ id: row.id, enabled: row.enabled, matches: row.matches, state: row.enabled ? fleetStateOf(row, now) : null }));
  const matching = classified.filter((row) => row.matches && statusMatches(query.status, row));
  const stats = {
    total: classified.length,
    matching: matching.length,
    ...countFleetStates(classified.flatMap((row) => row.state ?? [])),
  };
  const page = Math.min(query.page, Math.max(1, Math.ceil(stats.matching / SERVER_PAGE_SIZE)));
  const ids = matching.slice((page - 1) * SERVER_PAGE_SIZE, page * SERVER_PAGE_SIZE);
  // Hydrated after the snapshot: a server deleted in between is simply not shown.
  const rows = await inventoryRows(ids.map(({ id }) => id), session);
  // Customer accounts may not edit servers the platform assigned to them.
  const customerAccount = !isGlobalTeamManager(session);
  const canInstall = sessionHasPermission(session, "server:write");
  const counts = await serverCommandCounts(rows, session);
  const servers = rows.map((row) => {
    const node = row.storageNode;
    const storageNode = node && node.teamId === row.teamId && (!readable || readable.has(node.id))
      ? manageStorage ? node : { ...node, host: null, port: null, username: null, hostKeySha256: null, basePath: "", publicBaseUrl: null }
      : null;
    const server = enrichServer({ ...row, storageNode, agentFileShares: row.agentFileShares?.filter(share => share.teamId === row.teamId && share.node.teamId === row.teamId && (!readable || readable.has(share.node.id))) }, counts.get(row.id));
    return {
      ...server,
      ...(canInstall && row.operatingSystem === "WINDOWS" && row.managementMode === "AGENT"
        && !(customerAccount && server.origin === "PLATFORM") ? { windowsAgentHub: windowsAgentHub(config.app.baseUrl) } : {}),
      windowsSshAvailable: Boolean(row.operatingSystem === "WINDOWS" && row.hasPassword && node?.username
        && findStorageDriverCapabilities(node.driver)?.serverBinding === "ssh"
        && node.teamId === row.teamId && (node.hostKeySha256 || row.hostKeySha256)
        && (!row.hostKeySha256 || !node.hostKeySha256 || row.hostKeySha256 === node.hostKeySha256)
        && (!node.host || node.host.toLowerCase() === row.host.toLowerCase())),
      // The server also stores a copy of its file gateway's public endpoint.
      directGateway: manageStorage && (!node || storageNode) ? server.directGateway
        : { ...server.directGateway, publicUrl: null, port: 0 },
      // Customer accounts only ever see their own customer; name it for administrators.
      teamName: customerAccount ? null : server.teamName,
      // Admin-only policy selector tags are hidden from non-global-admin viewers.
      policyTags: customerAccount ? [] : server.policyTags,
      profileLocked: customerAccount && server.origin === "PLATFORM",
      canTransfer: !customerAccount,
    };
  });
  return { servers, stats, query: { ...query, page }, serverId, pageSize: SERVER_PAGE_SIZE, loadedAt: Date.now() };
}
export type ServerInventoryData = Awaited<ReturnType<typeof getServerInventory>>;

/** Only requested when an operation panel opens; no profiles, keys or history sent. */
export async function getServerOperationTargets(session: TeamSession, kind: "command" | "batch", input: Record<string, unknown> = {}) {
  const query = normalizeInventoryQuery(input);
  const pageSize = 24;
  // A batch changes server profiles; a command only connects. Each scope comes with its SQL twin.
  const [scope, where] = kind === "batch"
    ? [rawServerProfileScope(session), serverProfileTeamWhere(session)]
    : [rawServerScope(session, "canConnect"), serverTeamWhere(session, "connect")];
  const pattern = `%${query.query.replace(/[\\%_]/g, "\\$&")}%`;
  const search = query.query ? Prisma.sql`(s.name ILIKE ${pattern} OR s.host ILIKE ${pattern}
    OR EXISTS (SELECT 1 FROM unnest(s.tags) AS tag WHERE tag ILIKE ${pattern}))` : Prisma.sql`TRUE`;
  return prisma.$transaction(async (tx) => {
  const [stats] = await tx.$queryRaw<{ matching: number; enabled: number }[]>(Prisma.sql`
    SELECT count(*) FILTER (WHERE ${search} AND s.enabled)::int AS matching,
      count(*) FILTER (WHERE s.enabled)::int AS enabled FROM servers s WHERE ${scope}`);
  const page = Math.min(query.page, Math.max(1, Math.ceil(stats!.matching / pageSize)));
  const ids = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT s.id FROM servers s
    WHERE ${scope} AND ${search} AND s.enabled ORDER BY s.name ASC, s.id ASC
    LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`);
  const rows = ids.length ? await tx.server.findMany({
    where: { AND: [where, { enabled: true, id: { in: ids.map(({ id }) => id) } }] },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, host: true, enabled: true, ...OPERATION_TARGET_SELECT },
  }) : [];
  const targets = rows.map((server) => {
    const availability = operationTargetAvailability(server);
    return {
      id: server.id,
      name: server.name,
      host: server.host,
      enabled: server.enabled,
      operatingSystem: server.operatingSystem,
      available: availability.available,
      reason: availability.reason,
    };
  });
  return { rows: targets, total: stats!.matching, enabledCount: stats!.enabled, page, pageSize };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
