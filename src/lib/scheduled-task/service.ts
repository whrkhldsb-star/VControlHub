import { manualRunKey } from "@/lib/command/approval-identity";
import { canReadCommandBody } from "@/lib/command/visibility";
import { apiCopy } from "@/lib/i18n/api-copy";
import { CronExpressionParser } from "cron-parser";
import { prisma } from "@/lib/db";
import type { CommandRequestStatus, Prisma, ScheduledTask } from "@prisma/client";
import { createCommandRequest } from "@/lib/command/service";
import { commandTemplateScopeWhere } from "@/lib/command-template/service";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { createCommandSchema, commandRequestTitle } from "@/lib/command/schema";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { notifyTaskConsecutiveFailed } from "@/lib/notification/service";
import { createLogger } from "@/lib/logging";
import type { SessionPayload } from "@/lib/auth/session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, serverTeamWhere, isGlobalTeamManager, teamCreateData } from "@/lib/auth/team-scope";
import { t } from "@/lib/i18n/service-translations";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { lockScheduledEndpoints, reviewedScheduleEndpoints, ScheduledTaskDispatchChangedError } from "./dispatch-guard";
import { SUPERSEDED_RUN_STATUS } from "./supersede";
import { HOSTED_ENDPOINT_SELECT, hostedEndpointChangedError, hostedEndpointFingerprint, hostedEndpointMatches } from "@/lib/ai/hosted-endpoint";

const taskLogger = createLogger("scheduled-task");

/* ── Types ────────────────────────────────────────────────── */

// `permissions` is what the identity template grants; without it the role defaults apply, so callers that hold a
// full session should pass it on.
export type SessionScope = Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & Partial<Pick<SessionPayload, "permissions">>;

export type CreateScheduledTaskInput = {
	name: string;
	cronExpression?: string;
	scheduleType?: "CRON" | "ONCE";
	runAt?: Date | string | null;
	command: string;
	reason?: string;
	plan?: string;
	verificationCommand?: string;
	rollbackCommand?: string;
	approvalRequired?: boolean;
	source?: string;
	templateId?: string | null;
	serverIds: string[];
	expectedOperatingSystem?: "LINUX" | "WINDOWS" | null;
	expectedEndpointFingerprints?: string[];
	createdById?: string;
	/** Optional explicit team; defaults to session.currentTeamId when session is provided. */
	teamId?: string | null;
};

export type UpdateScheduledTaskInput = Partial<Omit<CreateScheduledTaskInput, "expectedEndpointFingerprints" | "source">> & {
	status?: "ACTIVE" | "PAUSED" | "DISABLED";
};

const ONCE_CRON_PLACEHOLDER = "0 0 1 1 *";

function assertUnattendedAuthority(session: SessionScope) {
	if (!sessionHasPermission(session, "command:approve")) throw new ForbiddenError(t("backend.scheduled-task.disableApprovalRequiresApprover"));
	if (!sessionHasPermission(session, "command:execute")) throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
}

function resolveSchedule(input: Pick<CreateScheduledTaskInput, "scheduleType" | "cronExpression" | "runAt">) {
	const scheduleType = input.scheduleType ?? "CRON";
	if (scheduleType === "ONCE") {
		const runAt = input.runAt instanceof Date ? input.runAt : new Date(input.runAt ?? "");
		if (Number.isNaN(runAt.getTime()) || runAt.getTime() <= Date.now()) {
			throw new ValidationError(t("backend.scheduled-task.futureOnce"));
		}
		return { scheduleType, cronExpression: ONCE_CRON_PLACEHOLDER, runAt, nextRunAt: runAt } as const;
	}
	if (!input.cronExpression?.trim()) throw new ValidationError(t("backend.scheduled-task.invalidCronExpression"));
	// The documented format has five fields. cron-parser also takes six (seconds) and macros such as "@daily"; the
	// minute tick turned a per-second expression into "every minute", and only the form checked this. Rows saved
	// earlier are not touched: computeNextRun still accepts whatever they hold.
	if (input.cronExpression.trim().split(/\s+/).length !== 5) throw new ValidationError(t("backend.scheduled-task.invalidCronExpression"));
	return {
		scheduleType,
		cronExpression: input.cronExpression.trim(),
		runAt: null,
		nextRunAt: computeNextRun(input.cronExpression),
	} as const;
}

/* ── Compute next run time ────────────────────────────────── */

export function computeNextRun(cronExpression: string, from: Date = new Date()): Date {
	try {
		const interval = CronExpressionParser.parse(cronExpression, {
			currentDate: from,
			tz: APP_TIME_ZONE,
		});
		return interval.next().toDate();
	} catch {
		throw new ValidationError(t("backend.scheduled-task.invalidCronExpression"));
	}
}

/* ── Helpers ──────────────────────────────────────────────── */

function normalizeServerIds(serverIds: string[]) {
	return Array.from(new Set(serverIds.map((id) => id.trim()).filter(Boolean)));
}

/**
 * Prevent scheduling commands against servers outside the caller's team.
 * Server roots use strict scope: legacy teamId=null rows are quarantined.
 */
async function assertScheduledTaskServersInScope(
	serverIds: string[],
	session: SessionScope,
	teamId: string | null,
	ScopeError = ValidationError,
	withPolicyFields = false,
): Promise<Array<{ id: string; operatingSystem?: string | null; teamId?: string | null; policyTags?: string[] | null }>> {
	const ids = normalizeServerIds(serverIds);
	if (ids.length === 0) return [];
	const scope = serverTeamWhere(session, "connect");
	const servers = await prisma.server.findMany({
		where: { id: { in: ids }, teamId, AND: scope },
		select: withPolicyFields
			? { id: true, operatingSystem: true, teamId: true, policyTags: true }
			: { id: true },
	});
	if (servers.length !== ids.length) {
		throw new ScopeError(
			apiCopy("apiCopy.one.or.more.target.servers.were.not.found.or.are.outside.your.te.8f5645a2"),
		);
	}
	return servers;
}

async function assertTemplateInScope(id: string | null | undefined, teamId: string | null, session: SessionScope) {
	if (!id) return;
	const template = await prisma.commandTemplate.findFirst({
		where: { id, AND: [commandTemplateScopeWhere(session), { OR: [{ isBuiltin: true }, { teamId }] }] },
		select: { id: true, isBuiltin: true, createdById: true },
	});
	if (!template) throw new NotFoundError(t("backend.command-template.commandTemplateNotFound"));
	if (template.createdById !== undefined && !canReadTemplateBody(template, session)) {
		throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
	}
}

/**
 * Load a scheduled task by id under optional team scope.
 * Used by mutate paths so cross-team IDs resolve as not-found (no IDOR).
 */
async function getScheduledTaskForSession(id: string, session: SessionScope) {
	return prisma.scheduledTask.findFirst({
		where: { id, ...activeCustomerTeamWhere(session) },
	});
}

/* ── CRUD ─────────────────────────────────────────────────── */

export async function createScheduledTask(
	input: CreateScheduledTaskInput,
	session: SessionScope,
	id?: string,
) {
	const schedule = resolveSchedule(input);
	if (input.approvalRequired === false) assertUnattendedAuthority(session);
	// An explicit teamId (the AI automation passes the target server's) wins; only without one does the caller
	// need a selected customer. teamCreateData throws in "all customers" mode, which failed those confirmations.
	const teamId =
		input.teamId !== undefined ? input.teamId : ((session ? teamCreateData(session).teamId : undefined) ?? null);
	const serverIds = normalizeServerIds(input.serverIds);
	if (serverIds.length === 0) {
		throw new ValidationError(t("backend.scheduled-task.atLeastOneTargetServer"));
	}
	await assertScheduledTaskServersInScope(serverIds, session, teamId);
	await assertTemplateInScope(input.templateId, teamId, session);
	const reviewed = reviewedScheduleEndpoints({ ...input, serverIds });
	const insert = (db: Prisma.TransactionClient) => db.scheduledTask.create({
		data: {
			id,
			name: input.name,
			cronExpression: schedule.cronExpression,
			scheduleType: schedule.scheduleType,
			runAt: schedule.runAt,
			command: createCommandSchema.shape.command.parse(input.command),
			reason: input.reason ?? null,
			plan: input.plan ?? null,
			verificationCommand: input.verificationCommand ?? null,
			rollbackCommand: input.rollbackCommand ?? null,
			approvalRequired: input.approvalRequired ?? true,
			source: input.source ?? "MANUAL",
			templateId: input.templateId ?? null,
			serverIds,
			expectedOperatingSystem: input.expectedOperatingSystem ?? null,
			...(reviewed && { expectedEndpointFingerprints: reviewed }),
			createdById: input.createdById ?? session?.userId ?? null,
			nextRunAt: schedule.nextRunAt,
			teamId,
		},
	});
	return reviewed ? prisma.$transaction(async tx => {
		await lockScheduledEndpoints(tx, { ...input, serverIds });
		return insert(tx);
	}) : insert(prisma);
}

async function visibleScheduledTargets<T extends { serverIds: string[] }>(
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
) {
	const tasks = await prisma.scheduledTask.findMany({
		where: activeCustomerTeamWhere(session),
		orderBy: { createdAt: "desc" },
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

async function requireScheduledTask(
	id: string,
	session: SessionScope,
) {
	const task = await getScheduledTaskForSession(id, session);
	if (!task) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
	return task;
}

export async function getScheduledTask(id: string, session: SessionScope) {
	const task = await requireScheduledTask(id, session);
	return (await visibleScheduledTargets([task], session))[0]!;
}

async function assertScheduledTaskEditAllowed(
	existing: ScheduledTask,
	input: UpdateScheduledTaskInput,
	session: SessionScope,
) {
	// R5-03-01: A non-owner without command:approve must not take over createdById by changing
	// serverIds/approvalRequired alone while leaving the original owner's redacted command body intact.
	const isOwnerOrApprover = canReadCommandBody(
		session.userId,
		existing.createdById,
		sessionHasPermission(session, "command:approve"),
	);
	if (changesWhatRuns(existing, input) && !isOwnerOrApprover && input.command === undefined) {
		throw new ForbiddenError(t("backend.scheduled-task.editUnattendedRequiresApprover"));
	}
	// An unattended task (approvalRequired=false) runs, as its creator and with nobody approving each run, what an
	// approver signed off on. Changing the command or its targets is that same decision, so it takes the same
	// permission: creating one and switching approval off already do. Without this a member who may only create
	// requests could rewrite the command of a task an approver set up and have it run unreviewed.
	if (!existing.approvalRequired && changesWhatRuns(existing, input) && !sessionHasPermission(session, "command:approve")) {
		throw new ForbiddenError(t("backend.scheduled-task.editUnattendedRequiresApprover"));
	}
	if (input.approvalRequired === false && existing.approvalRequired && !sessionHasPermission(session, "command:approve")) {
		throw new ForbiddenError(t("backend.scheduled-task.disableApprovalRequiresApprover"));
	}
	// Resuming, pausing or rescheduling an unattended task decides when it runs unreviewed: the toggle and delete
	// paths already require command:execute for that (A6-09), and this path must not be the way around them.
	const changesSchedule = changesScheduleDefinition(existing, input) || (input.status !== undefined && input.status !== existing.status);
	if (!existing.approvalRequired && changesSchedule && !sessionHasPermission(session, "command:execute")) {
		throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
	}
	const teamId = input.teamId === undefined ? existing.teamId : input.teamId;
	if (input.teamId !== undefined || input.templateId !== undefined) {
		await assertTemplateInScope(input.templateId === undefined ? existing.templateId : input.templateId, teamId, session);
	}
	const effectiveApprovalRequired = input.approvalRequired ?? existing.approvalRequired;
	if (!effectiveApprovalRequired && (existing.approvalRequired || changesWhatRuns(existing, input) || input.teamId !== undefined || input.expectedOperatingSystem !== undefined)) assertUnattendedAuthority(session);
	const needsUnattendedPolicyCheck = !effectiveApprovalRequired && (existing.approvalRequired || changesWhatRuns(existing, input));
	let scopedServers: Array<{ id: string; operatingSystem?: string | null; teamId?: string | null; policyTags?: string[] | null }> | null = null;
	if (!effectiveApprovalRequired && (changesSchedule || existing.approvalRequired)) {
		scopedServers = await assertScheduledTaskServersInScope(input.serverIds ?? existing.serverIds, session, teamId, ForbiddenError, needsUnattendedPolicyCheck);
	} else if (input.serverIds !== undefined || input.teamId !== undefined) {
		scopedServers = await assertScheduledTaskServersInScope(input.serverIds ?? existing.serverIds, session, teamId, ValidationError, needsUnattendedPolicyCheck);
	} else if (input.command !== undefined && input.command !== existing.command) {
		scopedServers = await assertScheduledTaskServersInScope(existing.serverIds, session, teamId, ValidationError, needsUnattendedPolicyCheck);
	}
	if (needsUnattendedPolicyCheck) {
		const [
			{ getScopedApprovalPolicies },
			{ decideCommandApproval },
			{ classifyCommandRiskForTargets },
			{ maySelfReviewCommands },
		] = await Promise.all([
			import("@/lib/command/approval-policy-settings"),
			import("@/lib/command/approval-policy"),
			import("@/lib/command/risk-classifier"),
			import("@/lib/command/review-scope"),
		]);
		const effectiveServerIds = input.serverIds ?? existing.serverIds;
		const effectiveCommand = input.command ?? existing.command;
		const targetRows =
			scopedServers ??
			(await assertScheduledTaskServersInScope(effectiveServerIds, session, teamId, ForbiddenError));
		const resolution = await getScopedApprovalPolicies({
			targets: targetRows.map((row) => ({
				serverId: row.id,
				teamId: row.teamId !== undefined ? row.teamId : teamId,
				policyTags: Array.isArray(row.policyTags) ? row.policyTags : [],
			})),
			fresh: true,
		});
		const policies = resolution.policies;
		const assessment = classifyCommandRiskForTargets(
			effectiveCommand,
			targetRows.map((row) => row.operatingSystem),
		);
		const decision = decideCommandApproval({
			policies,
			origin: "SCHEDULED_TASK",
			riskLevel: assessment.level,
			denylisted: assessment.denylisted,
			submitterMayExecute: true,
			requestedReview: false,
		});
		if (
			policies.commandApprovalPolicy === "always" ||
			(decision.requiresApproval && !maySelfReviewCommands(session, policies.commandSelfReview))
		) {
			throw new ForbiddenError(t("backend.scheduled-task.disableApprovalRequiresApprover"));
		}
	}
	if (input.teamId !== undefined && !isGlobalTeamManager(session) && input.teamId !== session.currentTeamId) {
		throw new ValidationError(t("backend.scheduled-task.teamChangeRequiresManager"));
	}
}

export async function updateScheduledTask(
	id: string,
	input: UpdateScheduledTaskInput,
	session: SessionScope,
) {
	const existing = await requireScheduledTask(id, session);
	if (input.serverIds) {
		const supplied = normalizeServerIds(input.serverIds);
		const omitted = existing.serverIds.filter(id => !supplied.includes(id));
		if (omitted.length) {
			const [readable] = await visibleScheduledTargets([{ serverIds: omitted }], session, true);
			const hidden = omitted.filter(id => !readable!.serverIds.includes(id));
			const serverIds = [...supplied, ...hidden];
			if (hidden.length && !changesWhatRuns(existing, { ...input, serverIds })) {
				input = { ...input, serverIds: undefined };
			} else if (hidden.length) {
				input = { ...input, serverIds };
			}
		}
	}
	await assertScheduledTaskEditAllowed(existing, input, session);
	const data: Record<string, unknown> = {};
	// Every run files its request as the task's creator. Whoever rewrites the command must reach the servers it
	// runs on and becomes that creator: approvers then see who wrote it, and the self-review rule applies to them.
	if (changesWhatRuns(existing, input) && session.userId !== existing.createdById) {
		data.createdById = session.userId;
		// R5-03-01: When a non-approver takes over createdById by supplying a replacement command,
		// clear any prior owner's redacted metadata/output that was not explicitly replaced.
		if (!canReadCommandBody(session.userId, existing.createdById, sessionHasPermission(session, "command:approve"))) {
			if (existing.reason != null && input.reason === undefined) data.reason = null;
			if (existing.plan != null && input.plan === undefined) data.plan = null;
			if (existing.verificationCommand != null && input.verificationCommand === undefined) data.verificationCommand = null;
			if (existing.rollbackCommand != null && input.rollbackCommand === undefined) data.rollbackCommand = null;
			if (existing.lastResult != null) data.lastResult = null;
		}
	}
	if (input.name !== undefined) data.name = input.name;
	if (changesScheduleDefinition(existing, input)) {
		const schedule = resolveSchedule({
			scheduleType: input.scheduleType ?? existing.scheduleType,
			cronExpression: input.cronExpression ?? existing.cronExpression,
			runAt: input.runAt === undefined ? existing.runAt : input.runAt,
		});
		data.scheduleType = schedule.scheduleType;
		data.cronExpression = schedule.cronExpression;
		data.runAt = schedule.runAt;
		data.nextRunAt = schedule.nextRunAt;
		// A pending claim belongs to the old schedule's occurrence.
		data.claimedOccurrenceAt = null;
	}
	if (input.command !== undefined) data.command = createCommandSchema.shape.command.parse(input.command);
	if (input.reason !== undefined) data.reason = input.reason;
	if (input.plan !== undefined) data.plan = input.plan;
	if (input.verificationCommand !== undefined) data.verificationCommand = input.verificationCommand;
	if (input.rollbackCommand !== undefined) data.rollbackCommand = input.rollbackCommand;
	if (input.approvalRequired !== undefined) data.approvalRequired = input.approvalRequired;
	if (input.templateId !== undefined) data.templateId = input.templateId;
	if (input.expectedOperatingSystem !== undefined) data.expectedOperatingSystem = input.expectedOperatingSystem;
	if (input.serverIds !== undefined) {
		const serverIds = normalizeServerIds(input.serverIds);
		if (serverIds.length === 0) {
			throw new ValidationError(
				t("backend.scheduled-task.atLeastOneTargetServer"),
			);
		}
		if (existing.expectedEndpointFingerprints != null) {
			// The fingerprints are parallel to the saved order, and they are what a reviewer signed off on.
			if (changesWhatRuns(existing, { serverIds })) {
				// An approver choosing other targets is that review, made again: the new endpoints are frozen in place of
				// the old ones. Anyone else still needs a new proposal (every save used to fail with "endpoint changed",
				// approver or not, so the targets of an AI-created schedule could never be corrected).
				if (!sessionHasPermission(session, "command:approve")) throw hostedEndpointChangedError();
				data.serverIds = serverIds;
				data.expectedEndpointFingerprints = await freezeScheduledEndpoints(
					serverIds,
					input.teamId === undefined ? existing.teamId : input.teamId,
					input.expectedOperatingSystem === undefined ? existing.expectedOperatingSystem : input.expectedOperatingSystem,
				);
			}
		} else data.serverIds = serverIds;
	}
	if (input.status !== undefined && input.status !== existing.status) {
		// The same transition as the toggle: resuming schedules the next run
		// (a resumed task kept nextRunAt null and never ran again), pausing
		// clears it; a pending claim belongs to the state before.
		Object.assign(data, statusTransitionData({
			status: input.status,
			scheduleType: (data.scheduleType as typeof existing.scheduleType | undefined) ?? existing.scheduleType,
			cronExpression: (data.cronExpression as string | undefined) ?? existing.cronExpression,
			runAt: data.runAt !== undefined ? (data.runAt as Date | null) : existing.runAt,
		}));
	} else if (input.status !== undefined) {
		data.status = input.status;
	}
	if (input.teamId !== undefined) data.teamId = input.teamId;
	if (!Object.keys(data).length) return getScheduledTask(id, session);
	data.definitionVersion = { increment: 1 };
	const updated = await prisma.scheduledTask.updateMany({
		where: { id, ...activeCustomerTeamWhere(session), approvalRequired: existing.approvalRequired, updatedAt: existing.updatedAt },
		data,
	});
	if (updated.count === 0) {
		const latest = await requireScheduledTask(id, session);
		await assertScheduledTaskEditAllowed(latest, input, session);
		throw new ConflictError(t("backend.scheduled-task.taskChangedRetry"));
	}
	return getScheduledTask(id, session);
}

/**
 * One fingerprint per ordered target, from the rows as they are now: what a later dispatch compares the servers
 * against (lockScheduledEndpoints). Only enabled servers of the task's customer can be frozen, and each must be the
 * operating system the task was written for.
 */
async function freezeScheduledEndpoints(serverIds: string[], teamId: string | null, expectedOperatingSystem: string | null | undefined): Promise<string[]> {
	const rows = await prisma.server.findMany({
		where: { id: { in: serverIds }, teamId, enabled: true },
		select: HOSTED_ENDPOINT_SELECT,
	});
	const byId = new Map(rows.map((row) => [row.id, row]));
	const expectedOs = expectedOperatingSystem?.trim().toUpperCase() || null;
	return serverIds.map((id) => {
		const row = byId.get(id);
		if (!row) throw new ValidationError(t("backend.command.targetsDisabled"));
		const os = (row.operatingSystem || "LINUX").toUpperCase();
		if (expectedOs && os !== expectedOs) {
			throw new ValidationError(t("backend.scheduled-task.osDriftDetected", { serverId: row.id, os, expectedOs }));
		}
		return hostedEndpointFingerprint(row);
	});
}

function changesScheduleDefinition(
	existing: { scheduleType: string; cronExpression: string; runAt: Date | null },
	input: Pick<UpdateScheduledTaskInput, "scheduleType" | "cronExpression" | "runAt">,
) {
	if (input.scheduleType !== undefined && input.scheduleType !== existing.scheduleType) return true;
	if (existing.scheduleType === "CRON") {
		const normalize = (value: string) => value.trim().replace(/\s+/g, " ");
		return input.cronExpression !== undefined && normalize(input.cronExpression) !== normalize(existing.cronExpression);
	}
	if (input.runAt !== undefined) {
		const next = input.runAt === null ? null : new Date(input.runAt).getTime();
		const current = existing.runAt ? existing.runAt.getTime() : null;
		if (next !== current) return true;
	}
	return false;
}

/** Whether an edit changes what an unattended task runs, or where: the command and its target servers. */
function changesWhatRuns(
	existing: { command: string; serverIds: string[] },
	input: Pick<UpdateScheduledTaskInput, "command" | "serverIds">,
) {
	if (input.command !== undefined && input.command !== existing.command) return true;
	if (input.serverIds === undefined) return false;
	const next = normalizeServerIds(input.serverIds).sort();
	const current = [...existing.serverIds].sort();
	return next.length !== current.length || next.some((serverId, index) => serverId !== current[index]);
}

export async function deleteScheduledTask(
	id: string,
	session: SessionScope,
) {
	const existing = await getScheduledTaskForSession(id, session);
	if (!existing) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
	// Stopping or removing a task that runs without per-run approval is as much
	// a decision about what runs unreviewed as retrying it (A6-09); the page
	// shows these controls by the same rule.
	if (!existing.approvalRequired && !sessionHasPermission(session, "command:execute")) {
		throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
	}
	const deleted = await prisma.scheduledTask.deleteMany({
		where: { id, ...activeCustomerTeamWhere(session), approvalRequired: existing.approvalRequired, updatedAt: existing.updatedAt },
	});
	if (deleted.count === 0) {
		const latest = await requireScheduledTask(id, session);
		if (!latest.approvalRequired && !sessionHasPermission(session, "command:execute")) {
			throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
		}
		throw new ConflictError(t("backend.scheduled-task.taskChangedRetry"));
	}
	return existing;
}

/**
 * The fields a status change sets. Resuming computes the next run (a ONCE
 * task whose time has passed cannot resume); pausing or disabling clears it.
 * Either way a pending claim belongs to the state before.
 */
function statusTransitionData(task: {
	status: "ACTIVE" | "PAUSED" | "DISABLED";
	scheduleType: string;
	cronExpression: string;
	runAt: Date | null;
}) {
	if (task.status !== "ACTIVE") return { status: task.status, nextRunAt: null, claimedOccurrenceAt: null };
	if (task.scheduleType === "ONCE" && (!task.runAt || task.runAt.getTime() <= Date.now())) {
		throw new BusinessError(t("backend.scheduled-task.completedCannotResume"));
	}
	return {
		status: task.status,
		nextRunAt: task.scheduleType === "ONCE" ? task.runAt : computeNextRun(task.cronExpression),
		claimedOccurrenceAt: null,
	};
}

export async function toggleScheduledTask(
	id: string,
	session: SessionScope,
	desiredStatus?: "ACTIVE" | "PAUSED",
) {
	const current = await getScheduledTaskForSession(id, session);
	if (!current) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
	// Stopping or removing a task that runs without per-run approval is as much
	// a decision about what runs unreviewed as retrying it (A6-09); the page
	// shows these controls by the same rule.
	if (!current.approvalRequired && !sessionHasPermission(session, "command:execute")) {
		throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
	}
	if (desiredStatus && current.status === desiredStatus) return (await visibleScheduledTargets([current], session))[0]!;
	if (desiredStatus && current.status !== "ACTIVE" && current.status !== "PAUSED") {
		throw new BusinessError(t(desiredStatus === "PAUSED" ? "backend.ai.cron.cannotPauseStatus" : "backend.ai.cron.cannotResumeStatus", { status: current.status }));
	}
	const newStatus = desiredStatus ?? (current.status === "ACTIVE" ? "PAUSED" : "ACTIVE");
	if (newStatus === "ACTIVE" && !current.approvalRequired) {
		await assertScheduledTaskServersInScope(current.serverIds, session, current.teamId, ForbiddenError);
	}
	const updated = await prisma.scheduledTask.updateMany({
		where: { id, ...activeCustomerTeamWhere(session), status: current.status, updatedAt: current.updatedAt, approvalRequired: current.approvalRequired },
		data: { ...statusTransitionData({ ...current, status: newStatus }), definitionVersion: { increment: 1 } },
	});
	if (updated.count === 0) {
		const latest = await requireScheduledTask(id, session);
		if (latest.status === newStatus) return (await visibleScheduledTargets([latest], session))[0]!;
		throw new ConflictError(t("backend.scheduled-task.taskChangedRetry"));
	}
	return getScheduledTask(id, session);
}

/**
 * Verify target servers still match `expectedOperatingSystem` (and Agent mode
 * for Windows tasks) before dispatching automatic or manual runs (R20 Item 2).
 */
export async function assertScheduledTaskOperatingSystem(task: {
	serverIds: string[];
	teamId: string | null;
	expectedOperatingSystem?: string | null;
	expectedEndpointFingerprints?: unknown;
	source?: string;
	approvalRequired?: boolean;
}): Promise<void> {
	const reviewed = reviewedScheduleEndpoints(task);
	if (task.serverIds.length === 0) return;
	const expectedOs = task.expectedOperatingSystem?.trim().toUpperCase() || null;
	const servers = await prisma.server.findMany({
		where: { id: { in: task.serverIds }, teamId: task.teamId, ...(reviewed && { enabled: true }) },
		select: HOSTED_ENDPOINT_SELECT,
	});
	if (reviewed) {
		const byId = new Map(servers.map(server => [server.id, server]));
		if (!task.serverIds.every((id, i) => byId.has(id) && hostedEndpointMatches(reviewed[i]!, byId.get(id)!))) throw hostedEndpointChangedError();
	}
	if (servers.length !== new Set(task.serverIds).size) {
		throw new BusinessError(
			expectedOs ? t("backend.scheduled-task.osTargetUnavailable", { expectedOs }) : apiCopy("apiCopy.one.or.more.target.servers.were.not.found.or.are.outside.your.te.8f5645a2"),
		);
	}
	const seenOs = new Set<string>();
	for (const server of servers) {
		const os = (server.operatingSystem || "LINUX").toUpperCase();
		seenOs.add(os);
		if (expectedOs && os !== expectedOs) {
			throw new BusinessError(
				t("backend.scheduled-task.osDriftDetected", { serverId: server.id, os, expectedOs }),
			);
		}
		if (os === "WINDOWS" && server.managementMode !== "AGENT") {
			throw new BusinessError(
				t("backend.scheduled-task.windowsRequiresAgent", { serverId: server.id }),
			);
		}
	}
	if (!expectedOs && seenOs.size > 1) {
		throw new BusinessError(t("backend.ai.automationMixedOs"));
	}
}

export async function retryScheduledTask(
	id: string,
	session: SessionScope,
) {
	const task = await getScheduledTaskForSession(id, session);
	if (!task) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
	// A retry of an unattended task runs at once, nobody approving it: starting that is executing a command.
	// Checked before anything is written about the task.
	if (!task.approvalRequired && !sessionHasPermission(session, "command:execute")) {
		throw new ForbiddenError(t("backend.scheduled-task.retryUnattendedRequiresExecutor"));
	}
	await assertScheduledTaskServersInScope(task.serverIds, session, task.teamId, ForbiddenError);
	await assertScheduledTaskOperatingSystem(task);
	if (task.serverIds.length === 0 || !task.createdById) {
		// Only the outcome is written. recordTaskRun closes a scheduled occurrence (it sets the next run, and
		// disables a one-time task): called for a retry, it gave a paused task a next run it would not keep and
		// cancelled a one-time task that was still to come.
		await prisma.scheduledTask.updateMany({
			where: { id: task.id, ...activeCustomerTeamWhere(session), updatedAt: task.updatedAt },
			data: { lastRunAt: new Date(), lastResult: t("backend.scheduled-task.manualRetryMissingTargetOrCreator") },
		});
		throw new BusinessError(t("backend.scheduled-task.scheduledTaskMissingTargetServerOrCreatorCannot"));
	}

	// System path (no session on createCommandRequest): stamp teamId from the parent task.
	let dispatchedTask = task;
	await createCommandRequest({
		title: commandRequestTitle("Scheduled task retry: ", task.name),
		command: task.command,
		reason: task.reason ?? `Manually retry scheduled task ${task.name}`,
		submissionMode: "user",
		requesterId: task.createdById,
		idempotencyKey: manualRunKey(session.userId),
		serverIds: task.serverIds,
		teamId: task.teamId ?? null,
		approvalRequired: task.approvalRequired,
	}, undefined, undefined, async (tx, commandRequestId) => {
		const dispatchedAt = new Date();
		const changed = await tx.scheduledTask.updateMany({
			where: { id, ...activeCustomerTeamWhere(session), updatedAt: task.updatedAt, approvalRequired: task.approvalRequired },
			data: { lastRunAt: dispatchedAt, runCount: { increment: 1 }, lastResult: t("backend.scheduled-task.manualRetryDispatched", { id: commandRequestId }) },
		});
		if (!changed.count) throw new ConflictError(t("backend.scheduled-task.taskChangedRetry"));
		await tx.scheduledTaskRun.create({ data: { scheduledTaskId: id, commandRequestId, dispatchedAt, manual: true } });
		dispatchedTask = await tx.scheduledTask.findUniqueOrThrow({ where: { id } });
	}, ...(task.source === "AI" || reviewedScheduleEndpoints(task) ? [{ origin: "SCHEDULED_TASK", scheduledTaskGuard: async (tx: Prisma.TransactionClient) => ({
		approvalRequired: task.approvalRequired, aiSchedule: task.source === "AI", recordEndpointReceipts: await lockScheduledEndpoints(tx, task),
	}) }] as const : []));
	return (await visibleScheduledTargets([dispatchedTask], session))[0]!;
}

/**
 * The worker's claim on one occurrence: `nextRunAt` holds the lease and
 * `claimedOccurrenceAt` the occurrence. Editing the schedule replaces both.
 */
export interface ScheduledTaskClaim {
	definitionVersion?: number;
	occurrence: Date | null;
	lease: Date;
}

/**
 * Record a dispatched occurrence. Given `tx`, it runs inside the transaction that creates the request: a task gone by
 * then rolls that request back instead of leaving it to run without its task. Without `tx` it links a request that
 * already committed (the idempotent recovery path), which a deleted task simply no longer needs.
 */
export async function recordTaskDispatch(id: string, commandRequestId: string, manual = false, claim?: ScheduledTaskClaim, tx?: Prisma.TransactionClient) {
	if (!tx) return prisma.$transaction(db => recordDispatch(db, id, commandRequestId, manual, claim, false));
	return recordDispatch(tx, id, commandRequestId, manual, claim, true);
}

async function recordDispatch(tx: Prisma.TransactionClient, id: string, commandRequestId: string, manual: boolean, claim: ScheduledTaskClaim | undefined, creating: boolean) {
	const task = await tx.scheduledTask.findUnique({
		where: { id },
		select: { cronExpression: true, scheduleType: true },
	});
	if (!task) {
		if (creating) throw new ScheduledTaskDispatchChangedError(id, "deleted");
		return null;
	}
	const dispatchedAt = new Date();
	const recorded = await tx.scheduledTaskRun.createMany({
		data: { scheduledTaskId: id, commandRequestId, manual, dispatchedAt },
		skipDuplicates: true,
	});
	if (recorded.count) {
		await tx.scheduledTask.update({
			where: { id },
			data: {
				lastRunAt: dispatchedAt,
				lastResult: t(manual ? "backend.scheduled-task.manualRetryDispatched" : "backend.scheduled-task.dispatched", { id: commandRequestId }),
				runCount: { increment: 1 },
			},
		});
	}
	// A predecessor may have linked the request after losing the lease. Only
	// the current holder advances the occurrence, even if it was already linked.
	if (!manual && claim) {
		await tx.scheduledTask.updateMany({
			where: { id, status: "ACTIVE", nextRunAt: claim.lease, claimedOccurrenceAt: claim.occurrence, definitionVersion: claim.definitionVersion },
			data: {
				claimedOccurrenceAt: null,
				nextRunAt: task.scheduleType === "ONCE" ? null : computeNextRun(task.cronExpression),
				...(task.scheduleType === "ONCE" ? { status: "DISABLED" as const } : {}),
			},
		});
	}
	return tx.scheduledTaskRun.findUniqueOrThrow({ where: { commandRequestId } });
}

const TERMINAL_COMMAND_STATUSES = new Set(["COMPLETED", "FAILED", "REJECTED", "CANCELLED"]);

export async function reconcileScheduledTaskRuns(limit = 500, signal?: AbortSignal) {
	// Only runs whose request has finished: reading the oldest DISPATCHED
	// first let 500 requests waiting for approval hide every finished one.
	const pendingRuns = await prisma.scheduledTaskRun.findMany({
		where: { status: "DISPATCHED", commandRequest: { status: { in: [...TERMINAL_COMMAND_STATUSES] as CommandRequestStatus[] } } },
		orderBy: { dispatchedAt: "asc" },
		take: limit,
		include: {
			commandRequest: { select: { status: true } },
			scheduledTask: { select: { name: true, createdById: true, teamId: true } },
		},
	});
	let reconciled = 0;
	for (const run of pendingRuns) {
		signal?.throwIfAborted();
		const status = run.commandRequest.status;
		if (!TERMINAL_COMMAND_STATUSES.has(status)) continue;
		const failed = status !== "COMPLETED";
		const result = failed
			? `Execution failed: command request ${run.commandRequestId} ended as ${status}`
			: `Completed command request ${run.commandRequestId}`;
		const completedAt = new Date();
		// The run's outcome and the task's summary commit together: written
		// one after the other, a failed summary left the run finished and out
		// of this DISPATCHED scan for good, the task saying "awaiting result".
		let claimed: boolean;
		try {
			claimed = await prisma.$transaction(async (tx) => {
				const won = await tx.scheduledTaskRun.updateMany({
					where: { id: run.id, status: "DISPATCHED" },
					data: { status, result, completedAt },
				});
				if (won.count === 0) return false;
				await tx.scheduledTask.updateMany({
					where: {
						id: run.scheduledTaskId,
						OR: [{ lastRunAt: null }, { lastRunAt: { lte: run.dispatchedAt } }],
					},
					data: { lastResult: result },
				});
				return true;
			});
		} catch (error) {
			// Rolled back: the run stays DISPATCHED and the next pass retries it.
			taskLogger.warn("scheduled run outcome could not be recorded; retrying next pass", {
				runId: run.id,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (!claimed) continue;
		if (failed && run.scheduledTask.createdById) {
			const previous = await prisma.scheduledTaskRun.findFirst({
				where: {
					scheduledTaskId: run.scheduledTaskId,
					dispatchedAt: { lt: run.dispatchedAt },
					completedAt: { not: null },
					// An expired, never-approved request is not a run that failed.
					status: { not: SUPERSEDED_RUN_STATUS },
				},
				orderBy: { dispatchedAt: "desc" },
				select: { status: true },
			});
			if (previous && previous.status !== "COMPLETED") {
				notifyTaskConsecutiveFailed(
					run.scheduledTask.createdById,
					run.scheduledTask.name,
					2,
					result.slice(0, 200),
					run.scheduledTask.teamId,
				).catch((err) => taskLogger.warn("notifyTaskConsecutiveFailed failed", { error: err instanceof Error ? err.message : String(err) }));
			}
		}
		reconciled += 1;
	}
	return { inspected: pendingRuns.length, reconciled };
}

/**
 * Structured outcome for {@link recordTaskRun}. The human-readable `result`
 * string is localised and must never be parsed back to detect failure — the
 * old `startsWith("Execution failed")` checks silently stopped matching the
 * moment the copy changed language or wording.
 */
export type ScheduledTaskRunOutcome = "completed" | "failed" | "skipped";

/**
 * Whether the previous *recorded* run of a task failed, from the structured
 * ScheduledTaskRun.status column (the same source reconcile uses). Returns
 * false when no run row exists — a task that only ever failed at dispatch
 * (no CommandRequest → no run row) cannot have "two consecutive" failures.
 */
async function wasPreviousRunFailed(taskId: string): Promise<boolean> {
	const previous = await prisma.scheduledTaskRun.findFirst({
		where: { scheduledTaskId: taskId, completedAt: { not: null }, status: { not: SUPERSEDED_RUN_STATUS } },
		orderBy: { dispatchedAt: "desc" },
		select: { status: true },
	});
	if (!previous) return false;
	return previous.status !== "COMPLETED";
}

export async function recordTaskRun(
	id: string,
	result: string,
	outcome: ScheduledTaskRunOutcome = "completed",
	expected?: { nextRunAt: Date | null; claimedOccurrenceAt: Date | null; definitionVersion?: number },
) {
	const task = await prisma.scheduledTask.findUnique({
		where: { id },
		select: { name: true, cronExpression: true, scheduleType: true, runCount: true, createdById: true, teamId: true },
	});
	if (!task) return;

	const data = {
		lastRunAt: new Date(),
		lastResult: result,
		runCount: { increment: 1 },
		claimedOccurrenceAt: null,
		nextRunAt: task.scheduleType === "ONCE" ? null : computeNextRun(task.cronExpression),
		...(task.scheduleType === "ONCE" ? { status: "DISABLED" as const } : {}),
	};
	const recorded = expected
		? await prisma.scheduledTask.updateMany({ where: { id, status: "ACTIVE", ...expected }, data })
		: await prisma.scheduledTask.update({ where: { id }, data });
	if ("count" in recorded && !recorded.count) return;
	// Detect consecutive failures and notify the creator. Failure comes from
	// the structured `outcome` (current run) + ScheduledTaskRun.status
	// (previous run) — not from parsing the localised result string.
	if (outcome === "failed" && task.createdById) {
		const prevWasFailure = await wasPreviousRunFailed(id);
		if (prevWasFailure) {
			// At least 2 consecutive failures (current + previous) — fire alert
			notifyTaskConsecutiveFailed(task.createdById, task.name, 2, result.slice(0, 200), task.teamId).catch((err) => { taskLogger.warn("notifyTaskConsecutiveFailed failed", { error: err instanceof Error ? err.message : String(err) }); });
		}
	}

	return recorded;
}
