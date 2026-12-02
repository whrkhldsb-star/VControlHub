import type { CommandOrigin } from "@prisma/client";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";

export const RECENT_COMMAND_LOG_LIMIT = 3;

export function canReadCommandBody(viewerId: string, requesterId: string | null, canApprove: boolean) {
  return canApprove || requesterId === viewerId;
}

const DEPLOYMENT_ROLLBACK_KEY = "deployment-rollback:";

type BodyOwnerRow = {
  id: string;
  requesterId: string | null;
  origin?: CommandOrigin | null;
  idempotencyKey?: string | null;
};

function isDeploymentRollback(row: BodyOwnerRow) {
  return row.origin === "DEPLOYMENT_ROLLBACK" || (!row.origin && Boolean(row.idempotencyKey?.startsWith(DEPLOYMENT_ROLLBACK_KEY)));
}

/**
 * Whose command text each request carries, for {@link canReadCommandBody}: normally its requester. A deployment
 * rollback is requested by whoever started it, but its text is the deployment author's rendered rollback command,
 * with that author's variables. A teammate who may roll a deployment back must not read it that way, so the owner
 * of a rollback's text is the author of the snapshot it replays. When that can no longer be traced (the rollback
 * record is gone), the owner is null and only approvers read the text.
 */
export async function resolveCommandBodyOwners(rows: readonly BodyOwnerRow[]): Promise<Map<string, string | null>> {
  const owners = new Map<string, string | null>(rows.map((row) => [row.id, row.requesterId]));
  const rollbacks = rows.filter(isDeploymentRollback);
  if (rollbacks.length === 0) return owners;
  const rollbackIdOf = (row: BodyOwnerRow) =>
    row.idempotencyKey?.startsWith(DEPLOYMENT_ROLLBACK_KEY) ? row.idempotencyKey.slice(DEPLOYMENT_ROLLBACK_KEY.length) : null;
  const keyIds = rollbacks.map(rollbackIdOf).filter((id): id is string => Boolean(id));
  const runs = await prisma.deploymentRollbackRun.findMany({
    where: { OR: [{ commandRequestId: { in: rollbacks.map((row) => row.id) } }, ...(keyIds.length ? [{ id: { in: keyIds } }] : [])] },
    select: { id: true, commandRequestId: true, snapshot: { select: { createdBy: true } }, sourceRun: { select: { createdBy: true } } },
  });
  const byId = new Map(runs.map((run) => [run.id, run]));
  const byCommand = new Map(runs.flatMap((run) => (run.commandRequestId ? [[run.commandRequestId, run] as const] : [])));
  for (const row of rollbacks) {
    const keyId = rollbackIdOf(row);
    const run = (keyId ? byId.get(keyId) : undefined) ?? byCommand.get(row.id);
    owners.set(row.id, run ? (run.snapshot?.createdBy ?? run.sourceRun?.createdBy ?? null) : null);
  }
  return owners;
}

/** ExecutionLog stores a serverId without a Server relation. Check its target
 * in the original request's team, independently of the paginated target preview. */
export async function withVisibleCommandLogs<Request extends {
  id: string;
  teamId: string | null;
  executionLogs: { serverId: string | null }[];
}>(requests: Request[], session?: TeamSession | null): Promise<Request[]> {
  const candidates = requests.flatMap(({ id, teamId, executionLogs }) => {
    const serverIds = (executionLogs ?? []).flatMap(log => log.serverId ? [log.serverId] : []);
    if (executionLogs?.length === RECENT_COMMAND_LOG_LIMIT) return [{ commandRequestId: id, server: { teamId } }];
    return serverIds.length ? [{ commandRequestId: id, serverId: { in: serverIds }, server: { teamId } }] : [];
  });
  const targets = candidates.length ? await prisma.commandTarget.findMany({
    where: { OR: candidates, ...(session ? { server: serverTeamWhere(session) } : {}) },
    select: { commandRequestId: true, serverId: true },
  }) : [];
  const visibleServers = new Map<string, Set<string>>();
  for (const { commandRequestId, serverId } of targets) {
    const ids = visibleServers.get(commandRequestId) ?? new Set<string>();
    ids.add(serverId);
    visibleServers.set(commandRequestId, ids);
  }

  const allowUnboundLogs = !session || session.roles.includes("admin");
  return Promise.all(requests.map(async request => {
    const ids = visibleServers.get(request.id) ?? new Set<string>();
    const preview = (request.executionLogs ?? []).filter(log => log.serverId === null ? allowUnboundLogs : ids.has(log.serverId));
    if (request.executionLogs?.length === RECENT_COMMAND_LOG_LIMIT && preview.length < RECENT_COMMAND_LOG_LIMIT) {
      const visible = await prisma.executionLog.findMany({
        where: { commandRequestId: request.id, OR: [
          { serverId: { in: [...ids] } }, ...(allowUnboundLogs ? [{ serverId: null }] : []),
        ] },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: RECENT_COMMAND_LOG_LIMIT,
      });
      return { ...request, executionLogs: visible };
    }
    return { ...request, executionLogs: preview };
  }));
}
