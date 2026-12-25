import type { CommandRequestStatus, Prisma } from "@prisma/client";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { deploymentCommandKey, rollbackCommandKey } from "./command-keys";
import { UNSUCCESSFUL_DEPLOYMENT_STATUSES } from "./status";
import { withVisibleDeploymentTargets, type SessionScope } from "./run-scope";

/**
 * Settle a run whose command creation or link was interrupted: link the
 * command carrying the run's key (the run takes its status), or, if none was
 * ever created, mark the run FAILED. Only unlinked runs are touched.
 */
type RecoveryRun = { id: string; teamId: string | null; createdBy: string | null; renderedCommand: string; serverIds: string[] };

export function sameTargets(expected: string[], actual: string[]) {
  const wanted = new Set(expected);
  const found = new Set(actual);
  return wanted.size === found.size && [...wanted].every(id => found.has(id));
}

const recoveryCommandSelect = { id: true, status: true, targets: { select: { serverId: true } } } as const;

export async function linkExistingDeploymentCommand(run: RecoveryRun) {
  const runId = run.id;
  const commandKey = deploymentCommandKey(runId);
  const command = run.createdBy ? await prisma.commandRequest.findUnique({
    where: { idempotencyKey: commandKey, teamId: run.teamId, initiatedByType: "ASSISTANT", requesterId: run.createdBy,
      command: run.renderedCommand, deploymentRuns: { none: { id: { not: runId } } }, deploymentRollbackRuns: { none: {} } },
    select: recoveryCommandSelect,
  }) : null;
  if (command && sameTargets(run.serverIds, command.targets.map(target => target.serverId))) {
    const resolved = resolveDeploymentRunStatus({
      id: runId,
      status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING",
      commandRequest: { status: command.status },
    });
    await prisma.deploymentRun.updateMany({
      where: { id: runId, teamId: run.teamId, commandRequestId: null },
      data: {
        commandRequestId: command.id,
        status: resolved.status,
        errorMessage: resolved.errorMessage,
        completedAt: TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) ? new Date() : null,
      },
    });
    return "linked";
  }
  return command ? "collision" : "missing";
}

export async function linkOrFailDeploymentRun(run: RecoveryRun, failureMessage: string) {
  const receipt = await linkExistingDeploymentCommand(run);
  if (receipt === "linked") return;
  const runId = run.id;
  const collision = receipt === "collision" || await prisma.commandRequest.count({ where: { idempotencyKey: deploymentCommandKey(runId) } }) > 0;
  const message = collision ? t("backend.command.idempotencyKeyInUse") : failureMessage;
  await prisma.deploymentRun.updateMany({
    where: { id: runId, teamId: run.teamId, commandRequestId: null },
    data: { status: "FAILED", errorMessage: message.slice(0, 2000), completedAt: new Date() },
  });
  if (collision) throw new ConflictError(message);
}

/** A run still unlinked after this long lost its creating request. */
const UNLINKED_RUN_GRACE_MS = 5 * 60_000;

async function healUnlinkedDeploymentRuns(runs: Array<RecoveryRun & { status: string; commandRequestId: string | null; createdAt: Date }>) {
  const stale = runs.filter((run) => !run.commandRequestId && run.status === "PENDING" && Date.now() - run.createdAt.getTime() > UNLINKED_RUN_GRACE_MS);
  for (const run of stale) {
    await linkOrFailDeploymentRun(
      run,
      "Deployment was interrupted before its command was created; nothing was executed.",
    ).catch(() => undefined);
  }
  return stale.length > 0;
}

type DeploymentRunWithCommand = {
  id: string;
  status: string;
  errorMessage?: string | null;
  completedAt?: Date | null;
  commandRequest?: { status: string } | null;
};

const DEPLOYMENT_RUN_INCLUDE = {
  template: true,
  creator: { select: { username: true, displayName: true } },
  commandRequest: { select: { status: true } },
  snapshot: true,
  rollbackAttempts: {
    orderBy: { createdAt: "desc" },
    take: 5,
    include: { commandRequest: { select: { status: true } } },
  },
} as const;

const TERMINAL_DEPLOYMENT_STATUSES = new Set(["COMPLETED", ...UNSUCCESSFUL_DEPLOYMENT_STATUSES]);

export function resolveDeploymentRunStatus(run: DeploymentRunWithCommand) {
  const commandStatus = run.commandRequest?.status;
  if (!commandStatus)
    return { status: run.status, errorMessage: run.errorMessage ?? null };

  if (commandStatus === "REJECTED") {
    return {
      status: "REJECTED",
      errorMessage: run.errorMessage ?? "Associated command request has been rejected; deployment will not execute.",
    };
  }
  if (commandStatus === "FAILED" || commandStatus === "CANCELLED") {
    return {
      status: commandStatus,
      errorMessage:
        run.errorMessage ??
        `Associated command request has ${commandStatus === "FAILED" ? "failed" : "been cancelled"}.`,
    };
  }
  if (["RUNNING", "COMPLETED", "APPROVED"].includes(commandStatus)) {
    return {
      status: commandStatus === "APPROVED" ? "RUNNING" : commandStatus,
      errorMessage: run.errorMessage ?? null,
    };
  }
  return { status: run.status, errorMessage: run.errorMessage ?? null };
}

async function persistResolvedDeploymentRunStatus<
  T extends DeploymentRunWithCommand,
>(run: T) {
  const resolved = resolveDeploymentRunStatus(run);
  const shouldPersist =
    run.commandRequest?.status &&
    TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) &&
    (run.status !== resolved.status ||
      (resolved.errorMessage && run.errorMessage !== resolved.errorMessage) ||
      !run.completedAt);

  if (!shouldPersist) return { ...run, ...resolved };

  const updated = await prisma.deploymentRun.update({
    where: { id: run.id },
    data: {
      status: resolved.status,
      errorMessage: resolved.errorMessage,
      completedAt: run.status === resolved.status ? run.completedAt ?? new Date() : new Date(),
    },
    include: DEPLOYMENT_RUN_INCLUDE,
  });
  publishOperationTasksUpdated({
    source: "deployment",
    teamId: updated.teamId ?? null,
    ownerUserId: updated.createdBy ?? null,
  });
  return { ...updated, ...resolveDeploymentRunStatus(updated) };
}

export async function listDeploymentRuns(session: SessionScope,
  pagination?: { skip?: number; take?: number; id?: string }) {
  const page = () => prisma.deploymentRun.findMany({
    where: { ...activeCustomerTeamWhere(session), ...(pagination?.id !== undefined && { id: pagination.id }) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(pagination?.skip ? { skip: pagination.skip } : {}),
    take: pagination?.take ?? 100,
    include: DEPLOYMENT_RUN_INCLUDE,
  });
  let runs = await page();
  // Runs whose command was created but never linked (or never created) are
  // settled here instead of showing "pending" forever.
  if (await healUnlinkedDeploymentRuns(runs)) runs = await page();
  // A run records its command's end when the command ends (settleDeploymentRunsOfCommand). The list shows what the
  // command says, also in the moment before.
  const resolved = runs.map((run) => ({
    ...run,
    ...resolveDeploymentRunStatus(run),
    rollbackAttempts: (run.rollbackAttempts ?? []).map((rollback) => ({ ...rollback, ...resolveRollbackRunStatus(rollback) })),
  }));
  return withVisibleDeploymentTargets(resolved, session);
}

const ENDED_COMMAND = { status: { in: ["COMPLETED", "FAILED", "REJECTED", "CANCELLED"] as CommandRequestStatus[] } };

/** The deployment and rollback runs of a request take its end, when it ends. A run already settled is left as it is. */
export async function settleDeploymentRunsOfCommand(commandRequestId: string) {
  await settleRuns({ commandRequestId }, { commandRequestId });
}

/** What a process that stopped between a command's end and its handler left out. */
export async function settleDeploymentRunsOfEndedCommands() {
  const where = { status: { notIn: [...TERMINAL_DEPLOYMENT_STATUSES] }, commandRequest: ENDED_COMMAND };
  return { recovered: await settleRuns(where, where, 100) };
}

async function settleRuns(runs: Prisma.DeploymentRunWhereInput, rollbacks: Prisma.DeploymentRollbackRunWhereInput, take?: number) {
  const [ended, endedRollbacks] = await Promise.all([
    prisma.deploymentRun.findMany({ where: runs, include: DEPLOYMENT_RUN_INCLUDE, take }),
    prisma.deploymentRollbackRun.findMany({ where: rollbacks, include: { commandRequest: { select: { status: true } } }, take }),
  ]);
  await Promise.all(ended.map(persistResolvedDeploymentRunStatus));
  await refreshDeploymentRollbackStatuses(endedRollbacks);
  return ended.length + endedRollbacks.length;
}

export async function getVisibleDeploymentRun(id: string, session: SessionScope) {
  const [run] = await listDeploymentRuns(session, { id, take: 1 });
  return run ?? null;
}

type RollbackRunWithCommand = {
  id: string;
  status: string;
  errorMessage?: string | null;
  completedAt?: Date | null;
  commandRequest?: { status: string } | null;
};

export function resolveRollbackRunStatus(run: RollbackRunWithCommand) {
  const commandStatus = run.commandRequest?.status;
  if (!commandStatus) return { status: run.status, errorMessage: run.errorMessage ?? null };
  if (commandStatus === "REJECTED") {
    return { status: "REJECTED", errorMessage: run.errorMessage ?? "Associated command request has been rejected; rollback will not execute." };
  }
  if (commandStatus === "FAILED" || commandStatus === "CANCELLED") {
    return {
      status: commandStatus,
      errorMessage: run.errorMessage ?? `Associated command request has ${commandStatus === "FAILED" ? "failed" : "been cancelled"}.`,
    };
  }
  if (["RUNNING", "COMPLETED", "APPROVED"].includes(commandStatus)) {
    return { status: commandStatus === "APPROVED" ? "RUNNING" : commandStatus, errorMessage: run.errorMessage ?? null };
  }
  return { status: run.status, errorMessage: run.errorMessage ?? null };
}

async function refreshDeploymentRollbackStatuses(runs: RollbackRunWithCommand[]) {
  await Promise.all(runs.map(async (run) => {
    const resolved = resolveRollbackRunStatus(run);
    const shouldPersist =
      run.commandRequest?.status &&
      TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) &&
      (run.status !== resolved.status || (resolved.errorMessage && run.errorMessage !== resolved.errorMessage) || !run.completedAt);
    if (!shouldPersist) return;
    await prisma.deploymentRollbackRun.update({
      where: { id: run.id },
      data: {
        status: resolved.status,
        errorMessage: resolved.errorMessage,
        completedAt: run.status === resolved.status ? run.completedAt ?? new Date() : new Date(),
      },
    });
  }));
}

/**
 * Resolve a rollback whose command creation or link was interrupted. If a
 * command carries the rollback's key it is linked (and the rollback takes its
 * status); otherwise nothing was ever submitted and the rollback is retired as
 * FAILED. Callers must hold the per-source-run rollback lock.
 */
export async function recoverUnlinkedRollback(rollback: { id: string; createdBy: string | null; rollbackCommand: string; serverIds: string[] }, teamId: string | null, failureMessage?: string) {
  const rollbackId = rollback.id;
  const where = { id: rollbackId, commandRequestId: null, sourceRun: { teamId } };
  const command = rollback.createdBy ? await prisma.commandRequest.findUnique({
    where: { idempotencyKey: rollbackCommandKey(rollbackId), teamId, initiatedByType: "ASSISTANT", requesterId: rollback.createdBy,
      command: rollback.rollbackCommand, deploymentRollbackRuns: { none: { id: { not: rollbackId } } }, deploymentRuns: { none: {} } },
    select: recoveryCommandSelect,
  }) : null;
  if (command && sameTargets(rollback.serverIds, command.targets.map(target => target.serverId))) {
    const resolved = resolveRollbackRunStatus({
      id: rollbackId,
      status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING",
      commandRequest: { status: command.status },
    });
    return prisma.deploymentRollbackRun.update({
      where,
      data: {
        commandRequestId: command.id,
        status: resolved.status,
        errorMessage: resolved.errorMessage,
        completedAt: TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) ? new Date() : null,
      },
      select: { id: true, status: true },
    });
  }
  const collision = command !== null || await prisma.commandRequest.count({ where: { idempotencyKey: rollbackCommandKey(rollbackId) } }) > 0;
  const message = collision ? t("backend.command.idempotencyKeyInUse")
    : (failureMessage ?? "Rollback was interrupted before its command was created; nothing was executed.");
  const retired = await prisma.deploymentRollbackRun.update({
    where,
    data: {
      status: "FAILED",
      errorMessage: message.slice(0, 2000),
      completedAt: new Date(),
    },
    select: { id: true, status: true },
  });
  if (collision) throw new ConflictError(message);
  return retired;
}
