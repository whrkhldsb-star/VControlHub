import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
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
		where: { id, ...activeCustomerTeamWhere(session) },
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

export async function visibleScheduledTargets<T extends { serverIds: string[] }>(
	tasks: T[],
	session: SessionScope,
	ignoreReadPermission = false,
) {
	const ids = [...new Set(tasks.flatMap(task => task.serverIds))];
	if (!ids.length) return tasks;
	const readable = (ignoreReadPermission || sessionHasPermission(session, "server:read")) ? await prisma.server.findMany({
		where: { id: { in: ids }, AND: serverTeamWhere(session) }, select: { id: true },
	}) : [];
	const visible = new Set(readable.map(server => server.id));
	return tasks.map(task => ({ ...task, serverIds: task.serverIds.filter(id => visible.has(id)) }));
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
	return visibleScheduledTargets(tasks, session);
}

export type ScheduledTaskRunSummary = {
	id: string;
	commandRequestId: string;
	/** The command's own status while the run is in flight, else how the run settled (SUPERSEDED: expired unapproved). */
	status: string;
	manual: boolean;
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
					commandRequest: { select: { status: true } },
				},
			},
		},
	});
	for (const task of Array.isArray(tasks) ? tasks : []) {
		out[task.id] = (task.runs ?? []).map((run) => ({
			id: run.id,
			commandRequestId: run.commandRequestId,
			status: run.status === "DISPATCHED" ? run.commandRequest?.status ?? run.status : run.status,
			manual: run.manual,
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
