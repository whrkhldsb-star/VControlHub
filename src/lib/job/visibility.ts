import { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverAccessWhere } from "@/lib/auth/server-access";
import { activeCustomerTeamWhere, isGlobalTeamManager, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { isRecord } from "@/lib/type-guards";
import { HUB_HOST_INSTANCE_KEY, QUICK_SERVICE_JOB_TYPE, quickServiceJobServerId } from "./quick-service-target";

const downloadJob = "download.execute";
const vpsPrefixes = ["vps-backup.", "vps_backup."];

function visibleServer(session: TeamSession, quickService: boolean): Prisma.ServerWhereInput {
  const read = serverTeamWhere(session);
  if (!quickService || isGlobalTeamManager(session)) return read;
  return { AND: [read, serverAccessWhere(session.userId, "connect")] };
}

/** Service status can be shared by peers. The journal and task list require ownership. */
export function jobVisibilityWhere(session: TeamSession, audience: "owner" | "service" = "owner"): Prisma.JobWhereInput {
  const customer = activeCustomerTeamWhere(session);
  const service = audience === "service";
  const admin = isGlobalTeamManager(session);
  const scope = service && admin && session.currentTeamId ? { OR: [customer, { teamId: null }] } : customer;
  const conditions: Prisma.JobWhereInput[] = [scope];
  if (!service && !sessionHasPermission(session, "team:manage")) conditions.push({ createdBy: session.userId });
  if (!admin || session.currentTeamId) {
    const read = visibleServer(session, false);
    conditions.push({ OR: [
      // Only the current download attempt can rely on the detail's server grant.
      { targetServerId: null, OR: [
        { downloadTask: { is: { ...customer, server: read } } },
        { downloadTask: null, OR: [
          { type: { not: downloadJob } },
          { payload: { path: ["serverId"], not: Prisma.AnyNull } },
        ] },
      ] },
      { type: QUICK_SERVICE_JOB_TYPE, targetServer: { is: visibleServer(session, true) } },
      { type: { not: QUICK_SERVICE_JOB_TYPE }, targetServer: { is: read } },
    ] });
  }
  return conditions.length === 1 ? scope : { AND: conditions };
}

// Older writers can still enqueue during rollout. A deleted server also leaves
// a null FK. Never treat a payload naming an inaccessible host as a local job.
// compat(remove by 2027-03-31): jobs older writers enqueue with the target only in their payload.
export const legacyServerTarget = {
  targetServerId: null, OR: [
    { payload: { path: ["serverId"], not: Prisma.AnyNull } },
    { type: QUICK_SERVICE_JOB_TYPE },
    ...vpsPrefixes.map(startsWith => ({ type: { startsWith } })),
  ],
} satisfies Prisma.JobWhereInput;

export async function filterLegacyJobTargets<T extends { type: string; targetServerId: string | null; payload: Prisma.JsonValue }>(
  rows: T[], session: TeamSession,
): Promise<T[]> {
  if (isGlobalTeamManager(session) && !session.currentTeamId) return rows;
  const legacy = new Map<T, string>();
  const hidden = new Set<T>();
  for (const row of rows) {
    if (row.targetServerId) continue;
    const payload = isRecord(row.payload) ? row.payload : {};
    const quick = row.type === QUICK_SERVICE_JOB_TYPE;
    const id = quick ? quickServiceJobServerId(payload) : payload.serverId;
    if (typeof id === "string" && id.trim()) {
      legacy.set(row, id);
      continue;
    }
    const unresolvedQuickService = quick && payload.instanceKey !== HUB_HOST_INSTANCE_KEY;
    if (payload.serverId != null || unresolvedQuickService || vpsPrefixes.some(prefix => row.type?.startsWith(prefix))) hidden.add(row);
  }
  for (const quickService of [true, false]) {
    const targets = [...legacy].filter(([row]) => (row.type === QUICK_SERVICE_JOB_TYPE) === quickService);
    if (!targets.length) continue;
    const servers = await prisma.server.findMany({
      where: { id: { in: targets.map(([, id]) => id) }, ...visibleServer(session, quickService) },
      select: { id: true },
    });
    const visible = new Set(servers.map(server => server.id));
    for (const [row, id] of targets) if (!visible.has(id)) hidden.add(row);
  }
  return rows.filter(row => !hidden.has(row));
}
