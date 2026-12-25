import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, teamCreateDataForServers } from "@/lib/auth/team-scope";
import { assertRunsOnServers, hostedEndpointChangedError } from "@/lib/command";
import { manualRunKey } from "@/lib/command/approval-identity";
import { createCommandSchema, commandRequestTitle } from "@/lib/command/schema";
import { createCommandRequest } from "@/lib/command/service";
import { canReadCommandBody } from "@/lib/command/visibility";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { t } from "@/lib/i18n/service-translations";
import { lockScheduledEndpoints, reviewedScheduleEndpoints } from "./dispatch-guard";
import { canReadScheduledTaskBody } from "./visibility";
import {
  changesScheduleDefinition,
  resolveSchedule,
  statusTransitionData,
  type CreateScheduledTaskInput,
  type UpdateScheduledTaskInput,
} from "./schedule";
import {
  assertScheduledTaskEditAllowed,
  assertScheduledTaskOperatingSystem,
  assertScheduledTaskServersInScope,
  assertTemplateInScope,
  assertMayRunUnattended,
  assertUnattendedAuthority,
  changesWhatRuns,
  freezeScheduledEndpoints,
  normalizeServerIds,
} from "./task-policy";
import {
  getScheduledTask,
  getScheduledTaskForSession,
  requireScheduledTask,
  visibleScheduledTargets,
  type SessionScope,
} from "./task-queries";

export {
  reconcileScheduledTaskRuns,
  recordScheduledRunOutcome,
  recordTaskDispatch,
  recordTaskRun,
  type ScheduledTaskClaim,
  type ScheduledTaskRunOutcome,
} from "./run-records";
export { computeNextRun, type CreateScheduledTaskInput, type UpdateScheduledTaskInput } from "./schedule";
export { assertScheduledTaskOperatingSystem } from "./task-policy";
export {
  getScheduledTask,
  listRecentScheduledTaskRuns,
  listScheduledTasks,
  type ScheduledTaskRunSummary,
  type SessionScope,
} from "./task-queries";

export async function createScheduledTask(
  input: CreateScheduledTaskInput,
  session: SessionScope,
  id?: string,
) {
  const schedule = resolveSchedule(input);
  if (input.approvalRequired === false) assertUnattendedAuthority(session);
  const serverIds = normalizeServerIds(input.serverIds);
  if (serverIds.length === 0) {
    throw new ValidationError(t("backend.scheduled-task.atLeastOneTargetServer"));
  }
  // An explicit teamId (the AI automation passes the target server's) wins.
  const teamId = input.teamId !== undefined ? input.teamId : ((session ? (await teamCreateDataForServers(session, serverIds)).teamId : undefined) ?? null);
  // AI proposals have already passed the AI_AUTOMATION policy at confirmation.
  const checkPolicy = input.approvalRequired === false && input.source !== "AI";
  const servers = await assertScheduledTaskServersInScope(serverIds, session, teamId, ValidationError, checkPolicy);
  const command = createCommandSchema.shape.command.parse(input.command);
  await assertRunsOnServers(command, serverIds);
  // The account may run tasks unattended; this command on these servers is one the approval policy still holds.
  if (checkPolicy) await assertMayRunUnattended(session, { command, servers, teamId, acknowledgeRisk: input.acknowledgeRisk });
  await assertTemplateInScope(input.templateId, teamId, session);
  const reviewed = reviewedScheduleEndpoints({ ...input, serverIds });
  const insert = (db: Prisma.TransactionClient) => db.scheduledTask.create({
    data: {
      id,
      name: input.name,
      cronExpression: schedule.cronExpression,
      scheduleType: schedule.scheduleType,
      runAt: schedule.runAt,
      command,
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

export async function updateScheduledTask(
  id: string,
  input: UpdateScheduledTaskInput,
  session: SessionScope,
) {
  const existing = await requireScheduledTask(id, session);
  if (input.command !== undefined) input = { ...input, command: createCommandSchema.shape.command.parse(input.command) };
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
    // When a non-approver takes over createdById by supplying a replacement command,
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
    data.nextRunAt = existing.status === "ACTIVE" ? schedule.nextRunAt : null;
    // A pending claim belongs to the old schedule's occurrence.
    data.claimedOccurrenceAt = null;
  }
  if (input.command !== undefined) data.command = input.command;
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
  if (data.command !== undefined || data.serverIds !== undefined) {
    await assertRunsOnServers((data.command as string | undefined) ?? existing.command, (data.serverIds as string[] | undefined) ?? existing.serverIds);
  }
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

export async function deleteScheduledTask(
  id: string,
  session: SessionScope,
) {
  const existing = await getScheduledTaskForSession(id, session);
  if (!existing) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
  // Stopping or removing a task that runs without per-run approval is as much
  // a decision about what runs unreviewed as retrying it; the page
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

export async function toggleScheduledTask(id: string, session: SessionScope) {
  const current = await getScheduledTaskForSession(id, session);
  if (!current) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
  // Stopping or removing a task that runs without per-run approval is as much
  // a decision about what runs unreviewed as retrying it; the page
  // shows these controls by the same rule.
  if (!current.approvalRequired && !sessionHasPermission(session, "command:execute")) {
    throw new ForbiddenError(t("backend.scheduled-task.manageUnattendedRequiresExecutor"));
  }
  const newStatus = current.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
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
 * The run a manual run request with this key already started, as the task is now. The key names its initiator,
 * customer and operation; a run of another task under it means the operation was sent for two tasks.
 */
async function startedManualRun(idempotencyKey: string, task: { id: string; teamId: string | null }, session: SessionScope) {
  const run = await prisma.scheduledTaskRun.findFirst({
    where: { commandRequest: { is: { idempotencyKey, teamId: task.teamId } } },
    select: { scheduledTaskId: true, commandRequestId: true, commandRequest: { select: { status: true } } },
  });
  if (!run) return null;
  if (run.scheduledTaskId !== task.id) throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
  return {
    task: await getScheduledTask(task.id, session),
    replayed: true,
    run: manualRunOutcome(run.commandRequestId, run.commandRequest?.status),
  };
}

/**
 * The request a manual run filed and whether it waits for a person: what the page says after "Run now" and links
 * to. The task's approval setting decides that together with the policy at filing time, so it is read from the request.
 */
function manualRunOutcome(commandRequestId: string, status: string | undefined) {
  return { commandRequestId, awaitsApproval: status === "PENDING_APPROVAL" };
}

/**
 * Run a task once now. With the operation of one confirmation, a repeat of that request (a lost answer, a second
 * click) is answered with the run it already started instead of starting another; without one, every call runs.
 */
export async function retryScheduledTask(
  id: string,
  session: SessionScope & { username?: string },
  operation?: string,
) {
  const task = await getScheduledTaskForSession(id, session);
  if (!task) throw new NotFoundError(t("backend.scheduled-task.scheduledTaskNotFound"));
  // A retry of an unattended task runs at once, nobody approving it: starting that is executing a command.
  // Checked before anything is written about the task.
  if (!task.approvalRequired && !sessionHasPermission(session, "command:execute")) {
    throw new ForbiddenError(t("backend.scheduled-task.retryUnattendedRequiresExecutor"));
  }
  if (!task.approvalRequired && !canReadScheduledTaskBody(task, session)) {
    throw new ForbiddenError(t("backend.scheduled-task.retryRequiresVisibleCommand"));
  }
  await assertScheduledTaskServersInScope(task.serverIds, session, task.teamId, ForbiddenError);
  await assertScheduledTaskOperatingSystem(task);
  if (task.serverIds.length === 0 || !task.createdById) {
    // Only the outcome is written. recordTaskRun closes a scheduled occurrence (it sets the next run, and
    // disables a one-time task): called for a retry, it gave a paused task a next run it would not keep and
    // cancelled a one-time task that was still to come.
    await prisma.scheduledTask.updateMany({
      where: { id: task.id, ...activeCustomerTeamWhere(session), updatedAt: task.updatedAt },
      data: { lastRunAt: new Date(), lastResult: encodeStructuredMessage({ code: "backend.scheduled-task.manualRetryMissingTargetOrCreator" }) },
    });
    throw new BusinessError(t("backend.scheduled-task.scheduledTaskMissingTargetServerOrCreatorCannot"));
  }

  const idempotencyKey = manualRunKey(session.userId, operation ? { teamId: task.teamId, id: operation } : undefined);
  if (operation) {
    const started = await startedManualRun(idempotencyKey, task, session);
    if (started) return started;
  }

  // System path (no session on createCommandRequest): stamp teamId from the parent task.
  // The requester shown on the command is the plan author. Name a different operator at dispatch time.
  const title = session.userId === task.createdById
    ? commandRequestTitle("Scheduled task retry: ", task.name)
    : commandRequestTitle((await serviceT())("backend.scheduled-task.manualRunBy", { actor: session.username || session.userId, name: task.name }), "");
  const dispatched: { task?: NonNullable<typeof task> } = {};
  const filed = await createCommandRequest({
    title,
    command: task.command,
    reason: task.reason ?? `Manually retry scheduled task ${task.name}`,
    submissionMode: "user",
    requesterId: task.createdById,
    idempotencyKey,
    serverIds: task.serverIds,
    teamId: task.teamId ?? null,
    approvalRequired: task.approvalRequired,
  }, undefined, undefined, async (tx, commandRequestId) => {
    const dispatchedAt = new Date();
    const changed = await tx.scheduledTask.updateMany({
      where: { id, ...activeCustomerTeamWhere(session), updatedAt: task.updatedAt, approvalRequired: task.approvalRequired },
      data: { lastRunAt: dispatchedAt, runCount: { increment: 1 }, lastResult: encodeStructuredMessage({ code: "backend.scheduled-task.manualRetryDispatched", params: { id: commandRequestId } }) },
    });
    if (!changed.count) throw new ConflictError(t("backend.scheduled-task.taskChangedRetry"));
    await tx.scheduledTaskRun.create({ data: { scheduledTaskId: id, commandRequestId, dispatchedAt, manual: true } });
    dispatched.task = await tx.scheduledTask.findUniqueOrThrow({ where: { id } });
  }, { origin: "SCHEDULED_TASK", ...((task.source === "AI" || reviewedScheduleEndpoints(task)) && { scheduledTaskGuard: async (tx: Prisma.TransactionClient) => ({
    approvalRequired: task.approvalRequired, aiSchedule: task.source === "AI", recordEndpointReceipts: await lockScheduledEndpoints(tx, task),
  }) }) });
  // A copy of this request committed first: the command request was answered by its key, without a run recorded here.
  if (!dispatched.task) {
    const started = await startedManualRun(idempotencyKey, task, session);
    if (!started) throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
    return started;
  }
  return {
    task: (await visibleScheduledTargets([dispatched.task], session))[0]!,
    replayed: false,
    run: manualRunOutcome(filed.id, filed.status),
  };
}
