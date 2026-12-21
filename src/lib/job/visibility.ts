import { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverAccessWhere } from "@/lib/auth/server-access";
import { activeCustomerTeamWhere, isGlobalTeamManager, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { HUB_HOST_INSTANCE_KEY, QUICK_SERVICE_JOB_TYPE } from "./quick-service-target";

const vpsPrefixes = ["vps-backup.", "vps_backup."];

function visibleServer(session: TeamSession, quickService: boolean): Prisma.ServerWhereInput {
  const read = serverTeamWhere(session);
  if (!quickService || isGlobalTeamManager(session)) return read;
  return { AND: [read, serverAccessWhere(session.userId, "connect")] };
}

/**
 * Work on the hub itself: no target server, and none named in the payload or implied by the job type. Deleting a
 * server clears its jobs' target and leaves the server in their payload: such a job stays behind that server's
 * grant, which no longer exists, and never counts as hub work.
 */
const hubWork: Prisma.JobWhereInput = {
  targetServerId: null,
  payload: { path: ["serverId"], equals: Prisma.AnyNull },
  NOT: [{ type: "download.execute" }, ...vpsPrefixes.map(startsWith => ({ type: { startsWith } }))],
  OR: [{ type: { not: QUICK_SERVICE_JOB_TYPE } }, { payload: { path: ["instanceKey"], equals: HUB_HOST_INSTANCE_KEY } }],
};

/** Service status can be shared by peers. The journal and task list require ownership. */
export function jobVisibilityWhere(session: TeamSession, audience: "owner" | "service" = "owner"): Prisma.JobWhereInput {
  const customer = activeCustomerTeamWhere(session);
  const service = audience === "service";
  const admin = isGlobalTeamManager(session);
  const scope = service && admin && session.currentTeamId ? { OR: [customer, { teamId: null }] } : customer;
  const conditions: Prisma.JobWhereInput[] = [scope];
  if (!service && !sessionHasPermission(session, "team:manage")) conditions.push({ createdBy: session.userId });
  if (!admin || session.currentTeamId) {
    conditions.push({ OR: [
      hubWork,
      { type: QUICK_SERVICE_JOB_TYPE, targetServer: { is: visibleServer(session, true) } },
      { type: { not: QUICK_SERVICE_JOB_TYPE }, targetServer: { is: visibleServer(session, false) } },
    ] });
  }
  return conditions.length === 1 ? scope : { AND: conditions };
}
