import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { deploymentRunTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { OPERATION_TARGET_SELECT, operationTargetAvailability } from "@/lib/command/target-availability";
import type { DeploymentShell } from "./variables";

export type SessionScope = Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & Partial<Pick<SessionPayload, "permissions">>;

/**
 * Scope for `DeploymentRun` queries. Strict, not the loose `teamWhere`: a run
 * holds the rendered command, its rollback snapshot and the target server ids,
 * and `createDeploymentRollbackRun` replays that snapshot as a real command
 * request. A `teamId: null` row is quarantined legacy data, so it stays
 * invisible to every tenant instead of being readable (and roll-back-able) by
 * all of them.
 */
export async function getDeploymentRunForSession(id: string, session: SessionScope) {
  return prisma.deploymentRun.findFirst({
    where: { id, ...deploymentRunTeamWhere(session) },
    include: { snapshot: true, template: true, commandRequest: { select: { status: true } } },
  });
}

/**
 * Load the targets, refusing any that the caller cannot see.
 *
 * Both launch and rollback need this: a snapshot stores raw server ids, so a
 * server that has since moved to another customer must not be reachable by
 * replaying an old run.
 */
export async function loadDeploymentServersInScope(
  serverIds: string[],
  session: SessionScope,
) {
  const scope = serverTeamWhere(session, "connect");
  const servers = await prisma.server.findMany({
    where: { id: { in: serverIds }, ...scope },
    select: {
      id: true,
      name: true, host: true, port: true,
      enabled: true,
      ...OPERATION_TARGET_SELECT,
    },
  });
  if (servers.length !== serverIds.length) {
    throw new ValidationError(
      apiCopy("apiCopy.one.or.more.target.servers.were.not.found.or.are.outside.your.te.8f5645a2"),
    );
  }
  return servers;
}

export async function prepareDeploymentTargets(
  serverIds: string[],
  session: SessionScope,
) {
  const servers = await loadDeploymentServersInScope(serverIds, session);
  const unavailable = servers.filter(server => server.enabled === false || !operationTargetAvailability(server).available);
  if (unavailable.length) {
    const names = sessionHasPermission(session, "server:read")
      ? unavailable.map(server => server.name).join(apiCopy("apiCopy.validation.listSeparator")) : "";
    const reason = t("backend.deployment.targetUnavailable");
    throw new ValidationError(names ? `${names} — ${reason}` : reason);
  }
  const windows = servers.filter(server => server.operatingSystem === "WINDOWS").length;
  const shell: DeploymentShell = windows === 0 ? "posix" : windows === servers.length ? "cmd" : "mixed";
  const byId = new Map(servers.map(({ id, name, host, port }) => [id, { id, name, host, port }]));
  const targets = sessionHasPermission(session, "server:read") ? serverIds.map(id => byId.get(id)!) : [];
  return { shell, targets };
}

type DeploymentTargetLists = {
  teamId: string | null;
  serverIds: string[];
  snapshot?: { serverIds: string[] } | null;
  rollbackAttempts?: Array<{ serverIds: string[] }>;
};

/**
 * A run, its snapshot and its rollback attempts keep the raw server ids frozen at launch. History lists only the
 * servers this viewer may read now (server:read and its server scope) that still belong to the run's customer: a
 * server since moved to another customer, or hidden from this user by a per-server grant, is left out of every list.
 * Without server:read none are listed. Done after the bookkeeping above, which compares the full lists.
 */
export async function withVisibleDeploymentTargets<Run extends DeploymentTargetLists>(runs: Run[], session: SessionScope): Promise<Run[]> {
  const listed = (serverIds: string[] | null | undefined) => (Array.isArray(serverIds) ? serverIds : []);
  const ids = [...new Set(runs.flatMap((run) => [
    ...listed(run.serverIds),
    ...listed(run.snapshot?.serverIds),
    ...(run.rollbackAttempts ?? []).flatMap((attempt) => listed(attempt.serverIds)),
  ]))];
  const readable = ids.length > 0 && sessionHasPermission(session, "server:read")
    ? await prisma.server.findMany({ where: { id: { in: ids }, AND: serverTeamWhere(session) }, select: { id: true, teamId: true } })
    : [];
  const teamOfServer = new Map(readable.map((server) => [server.id, server.teamId ?? null]));
  return runs.map((run) => {
    const visible = (serverIds: string[]) => (Array.isArray(serverIds)
      ? serverIds.filter((id) => teamOfServer.has(id) && teamOfServer.get(id) === (run.teamId ?? null))
      : serverIds);
    return {
      ...run,
      serverIds: visible(run.serverIds),
      ...(run.snapshot ? { snapshot: { ...run.snapshot, serverIds: visible(run.snapshot.serverIds) } } : {}),
      ...(run.rollbackAttempts ? { rollbackAttempts: run.rollbackAttempts.map((attempt) => ({ ...attempt, serverIds: visible(attempt.serverIds) })) } : {}),
    };
  });
}
