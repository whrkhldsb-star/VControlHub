import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { manualRunInitiator } from "@/lib/command/approval-identity";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

// `permissions` is what the identity template grants; without it the role defaults apply, so callers that hold a
// full session should pass it on.
export type SessionScope = Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & Partial<Pick<SessionPayload, "permissions">>;

/**
 * Load a scheduled task by id under optional team scope.
 * Used by mutate paths so cross-team IDs resolve as not-found (no IDOR).
 */
export async function getScheduledTaskForSession(id: string, session: SessionScope) {
  return prisma.scheduledTask.findFirst({
    // A standing approval is the original approver's decision. A token can only maintain reviewed schedules.
    where: { id, ...activeCustomerTeamWhere(session), ...(verifiedBearerTokenId(session) && { approvalRequired: true }) },
  });
}

export async function requireScheduledTask(
  id: string,
  session: SessionScope,
) {
  const task = await getScheduledTaskForSession(id, session);
  if (!task) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
  return task;
}

async function scheduledTargets<T extends { serverIds: string[] }>(
  tasks: T[],
  session: SessionScope,
  ignoreReadPermission = false,
) {
  const ids = [...new Set(tasks.flatMap(task => task.serverIds))];
  const readable = ids.length && (ignoreReadPermission || sessionHasPermission(session, "server:read")) ? await prisma.server.findMany({
    where: { id: { in: ids }, AND: serverTeamWhere(session) }, select: { id: true, name: true, host: true, port: true },
  }) : [];
  const visible = new Map(readable.map(server => [server.id, server]));
  return tasks.map(task => {
    const targets = task.serverIds.flatMap(id => visible.get(id) ?? []);
    return { task, targets, serverIds: targets.map(target => target.id) };
  });
}

export async function visibleScheduledTargets<T extends { serverIds: string[] }>(
  tasks: T[], session: SessionScope, ignoreReadPermission = false,
) {
  const rows = await scheduledTargets(tasks, session, ignoreReadPermission);
  return rows.map(({ task, serverIds }) => ({ ...task, serverIds }));
}

export async function listScheduledTasks(
  limit = 200,
  session: SessionScope,
  offset = 0,
) {
  const tasks = await prisma.scheduledTask.findMany({
    where: activeCustomerTeamWhere(session),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(offset && { skip: offset }),
    take: limit,
    include: { creator: { select: { username: true, displayName: true } } },
  });
  const rows = await scheduledTargets(tasks, session);
  return rows.map(({ task, serverIds, targets }) => ({ ...task, serverIds, targets }));
}

/** The operating system of every server these tasks run on: the system a command's risk is weighed on. */
export async function scheduledTargetSystems(tasks: readonly { serverIds: readonly string[] }[]) {
  const ids = [...new Set(tasks.flatMap(task => task.serverIds))];
  const rows = ids.length ? await prisma.server.findMany({ where: { id: { in: ids } }, select: { id: true, operatingSystem: true } }) : [];
  return new Map(rows.map(row => [row.id, row.operatingSystem]));
}

export type ScheduledTaskRunSummary = {
  id: string;
  commandRequestId: string;
  /** The command's own status while the run is in flight, else how the run settled (SUPERSEDED: expired unapproved). */
  status: string;
  manual: boolean;
  creatorName: string | null;
  triggeredBy: string | null;
  dispatchedAt: Date;
  completedAt: Date | null;
};

/**
 * The latest runs of each task, newest first: what a card lists under the task so a run's command request (and its
 * output) is one click away, instead of the single `lastResult` sentence. Scoped like the task list itself.
 */
export async function listRecentScheduledTaskRuns(
  taskIds: readonly string[],
  session: SessionScope,
  perTask = 5,
): Promise<Record<string, ScheduledTaskRunSummary[]>> {
  const out: Record<string, ScheduledTaskRunSummary[]> = {};
  const ids = [...new Set(taskIds)];
  if (ids.length === 0) return out;
  const tasks = await prisma.scheduledTask.findMany({
    where: { id: { in: ids }, ...activeCustomerTeamWhere(session) },
    select: {
      id: true,
      runs: {
        orderBy: [{ dispatchedAt: "desc" }, { id: "desc" }],
        take: Math.max(1, Math.min(20, Math.trunc(perTask))),
        select: {
          id: true, commandRequestId: true, status: true, manual: true, dispatchedAt: true, completedAt: true,
          commandRequest: { select: {
            status: true, idempotencyKey: true,
            requester: { select: { username: true, displayName: true } },
          } },
        },
      },
    },
  });
  // The request preserves both identities even after another editor takes over the schedule.
  const initiatorIds = new Map<string, string>();
  for (const task of tasks ?? []) {
    for (const run of task.runs ?? []) {
      const id = run.manual && manualRunInitiator(run.commandRequest?.idempotencyKey);
      if (id) initiatorIds.set(run.id, id);
    }
  }
  const users = initiatorIds.size ? await prisma.user.findMany({
    where: { id: { in: [...new Set(initiatorIds.values())] } },
    select: { id: true, username: true, displayName: true },
  }) : [];
  const names = new Map(users.map(user => [user.id, user.displayName || user.username]));
  for (const task of tasks ?? []) {
    out[task.id] = (task.runs ?? []).map((run) => ({
      id: run.id,
      commandRequestId: run.commandRequestId,
      status: run.status === "DISPATCHED" ? run.commandRequest?.status ?? run.status : run.status,
      manual: run.manual,
      creatorName: run.commandRequest?.requester?.displayName || run.commandRequest?.requester?.username || null,
      triggeredBy: names.get(initiatorIds.get(run.id) ?? "") ?? null,
      dispatchedAt: run.dispatchedAt,
      completedAt: run.completedAt,
    }));
  }
  return out;
}

export async function getScheduledTask(id: string, session: SessionScope) {
  const task = await requireScheduledTask(id, session);
  return (await visibleScheduledTargets([task], session))[0]!;
}
