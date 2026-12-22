import { auditSystemAction } from "@/lib/auth/audit-log";
import { prisma } from "@/lib/db";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { notifyCommandResult } from "@/lib/notification/service";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import {
  cmdExecLogger,
  COMMAND_WORKER_ID,
  TERMINAL_REQUEST_STATUSES,
  TERMINAL_TARGET_STATUSES,
  writeExecutionLog,
} from "./execution/dispatch-state";
import { executeTargets } from "./execution/rollout";
import { commandLog } from "./execution-log-messages";
import { enqueueCommandExecutionJob } from "./execution-queue";
import { reportCommandOutcome } from "./outcome-hooks";
import { maskOutputAtRestFor } from "./output-masker-settings";
import { CommandContentChangedError } from "./reviewed-content";
import { getCommandRuntimeConfigValues } from "./service-ssh";
import { cancelRunningCommandChild } from "./ssh-executor";

export { COMMAND_WORKER_ID, executeTargets };
export { executeTarget } from "./execution/target";
export { executeCommandOverSsh, getCommandRuntimeConfigValues, setPasswordExecutorMode } from "./service-ssh";

export function cancelActiveCommandChild(targetId: string) {
  return cancelRunningCommandChild(targetId);
}

export async function heartbeatRunningCommandRequest(
  commandRequestId: string,
  expectedEpoch?: number,
) {
  const now = new Date();
  return prisma.commandRequest.updateMany({
    where: {
      id: commandRequestId,
      status: { in: ["RUNNING", "CANCELLING"] },
      ...(expectedEpoch !== undefined ? { executionEpoch: expectedEpoch } : {}),
    },
    data: {
      updatedAt: now,
      workerId: COMMAND_WORKER_ID,
      workerHeartbeatAt: now,
    },
  });
}

export async function executeAndFinalizeCommand(
  commandRequestId: string,
  lease?: AbortSignal,
  expectedEpoch?: number,
) {
  await Promise.resolve();
  const request = await prisma.commandRequest.findUnique({
    where: { id: commandRequestId },
    include: { targets: true },
  });

  if (!request) {
    throw new Error("Command request not found");
  }

  if (TERMINAL_REQUEST_STATUSES.has(request.status)) {
    return request;
  }

  const effectiveEpoch =
    expectedEpoch !== undefined
      ? expectedEpoch
      : typeof request.executionEpoch === "number"
        ? request.executionEpoch
        : undefined;
  if (
    expectedEpoch !== undefined &&
    typeof request.executionEpoch === "number" &&
    request.executionEpoch !== expectedEpoch
  ) {
    // Stale execution job fenced by a newer recovery epoch — exit cleanly without mutating state.
    return request;
  }

  const runtimeConfig = await getCommandRuntimeConfigValues();
  lease?.throwIfAborted();
  if (!(await heartbeatRunningCommandRequest(commandRequestId, effectiveEpoch)).count) throw new LeaseLostError(commandRequestId);
  // The heartbeat covers the remote work only. Settlement leaves RUNNING, so a renewal after it would match no row
  // and report the lease lost for a command that finished: it stops before the terminal status is written.
  await runWithLeaseHeartbeat({
    jobId: commandRequestId,
    // Recovery takes over a RUNNING command once it has gone this long without a heartbeat.
    leaseMs: runtimeConfig.staleRunningAfterMs,
    intervalMs: runtimeConfig.executionHeartbeatMs,
    // A renewal that errors is logged and tried again on the next beat; one that finds the command no longer
    // RUNNING in this epoch ends the run, and so does a renewal that hangs past the stale window.
    heartbeat: () => heartbeatRunningCommandRequest(commandRequestId, effectiveEpoch).catch((err: unknown) => {
      cmdExecLogger.warn("heartbeatRunningCommandRequest failed", { error: err instanceof Error ? err.message : String(err) });
    }),
    run: async (heartbeat) => {
      const signal = lease ? AbortSignal.any([lease, heartbeat]) : heartbeat;
      await executeTargets(commandRequestId, signal, effectiveEpoch);
      signal.throwIfAborted();
    },
  });
  lease?.throwIfAborted();
  // The epoch in the settlement's conditions keeps a run that recovery replaced from settling it.
  return settleCommandRequest(commandRequestId, undefined, effectiveEpoch);
}

async function settleCommandRequest(
  commandRequestId: string,
  executorError?: string,
  expectedEpoch?: number,
  onlyApproved = false,
) {
  const maskedExecutorError =
    executorError !== undefined
      ? (await maskOutputAtRestFor({ stdout: null, stderr: executorError })).stderr ?? executorError
      : undefined;

  const result = await prisma.$transaction(async tx => {
    const epochClause = expectedEpoch !== undefined ? { executionEpoch: expectedEpoch } : {};
    if (maskedExecutorError !== undefined) {
      // Lock the parent first, in the same order as withdrawal and recovery.
      const active = await tx.commandRequest.updateMany({
        where: { id: commandRequestId, status: onlyApproved ? "APPROVED" : { in: ["RUNNING", "CANCELLING", "APPROVED"] }, ...epochClause },
        data: { workerHeartbeatAt: new Date() },
      });
      if (active.count) {
        await tx.commandTarget.updateMany({
          where: { commandRequestId, status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] } },
          data: { status: "FAILED", stderr: maskedExecutorError, exitCode: 255, finishedAt: new Date() },
        });
      } else {
        return { row: await tx.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId } }) };
      }
    }
    const request = await tx.commandRequest.findUnique({
      where: { id: commandRequestId },
      include: { targets: { select: { status: true, skipReason: true } } },
    });
    if (!request) throw new Error("Command request not found");
    if (TERMINAL_REQUEST_STATUSES.has(request.status)) return { row: request };
    if (
      expectedEpoch !== undefined &&
      typeof request.executionEpoch === "number" &&
      request.executionEpoch !== expectedEpoch
    ) {
      return { row: request };
    }
    const statuses = request.targets.map(target => target.status);
    if (statuses.some(status => !TERMINAL_TARGET_STATUSES.has(status))) throw new Error("Command targets have not all settled");

    const totalCount = statuses.length;
    const completedCount = statuses.filter(status => status === "COMPLETED").length;
    const skippedCount = request.targets.filter(
      (target) => target.status === "CANCELLED" && Boolean(target.skipReason),
    ).length;
    const hasFailureOrHalt = statuses.includes("FAILED") || Boolean(request.haltReason) || skippedCount > 0;
    const cancelled = !hasFailureOrHalt && (
      (totalCount > 0 && statuses.every(status => status === "CANCELLED")) ||
      (request.status === "CANCELLING" && !statuses.includes("FAILED"))
    );
    let status: "CANCELLED" | "COMPLETED" | "FAILED" = cancelled ? "CANCELLED"
      : totalCount > 0 && completedCount === totalCount ? "COMPLETED" : "FAILED";
    let won = await tx.commandRequest.updateMany({
      where: {
        id: commandRequestId,
        status: request.status === "CANCELLING" ? "CANCELLING" : { in: ["RUNNING", "APPROVED"] },
        ...epochClause,
      },
      data: { status, workerId: null, workerHeartbeatAt: null },
    });
    if (!won.count && request.status !== "CANCELLING") {
      status = hasFailureOrHalt ? "FAILED" : "CANCELLED";
      won = await tx.commandRequest.updateMany({
        where: { id: commandRequestId, status: "CANCELLING", ...epochClause },
        data: { status, workerId: null, workerHeartbeatAt: null },
      });
    }
    const row = await tx.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId } });
    return {
      row,
      event: won.count
        ? {
            status,
            completedCount,
            totalCount,
            skippedCount,
            haltReason: request.haltReason ?? null,
            title: request.title,
            requesterId: request.requesterId,
            teamId: request.teamId,
            automatic: request.decisionSource === "AI_MODE_AUTO" || request.decisionSource === "AI_MODE_FULL_AUTO",
          }
        : undefined,
    };
  });

  if (result.event) {
    const { status, completedCount, totalCount, skippedCount, haltReason, title, requesterId, teamId, automatic } = result.event;
    const counts = { completed: completedCount, total: totalCount };
    // How the run ended: a code the request's log and the audit record share. The audit record keeps the code and
    // the numbers, which its page says in the reader's language; it kept an English sentence every reader saw.
    const ending = status === "CANCELLED" ? "stoppedByOperator" : status === "COMPLETED" ? "all"
      : maskedExecutorError ? "executorError" : haltReason ? "halted" : completedCount ? "partial" : totalCount ? "none" : "empty";
    const summary = commandLog(`requestsPage.log.${ending}`, ending === "executorError" ? { error: maskedExecutorError! }
      : ending === "halted" ? { ...counts, reason: haltReason!, skipped: skippedCount }
      : ending === "none" ? { total: totalCount }
      : ending === "all" || ending === "partial" ? counts : undefined);
    const outcome = status === "COMPLETED" ? "completed" : status === "CANCELLED" ? "cancelled" : "failed";
    await writeExecutionLog({ data: { commandRequestId, serverId: null, summary } });
    await auditSystemAction(status === "COMPLETED" ? "command.execute.completed" : status === "CANCELLED" ? "command.execute.cancelled" : "command.execute.failed", {
      commandRequestId, title, status, ending, completedCount, totalCount, skippedCount,
      ...(haltReason ? { haltReason } : {}),
      ...(maskedExecutorError ? { error: maskedExecutorError } : {}),
      requesterId,
      ...(executorError ? { phase: "executor_error" } : {}),
    }, status === "FAILED" ? "WARNING" : "INFO", teamId);
    publishOperationTasksUpdated({
      source: "command",
      teamId,
      ownerUserId: requesterId,
    });
    notifyCommandResult(requesterId, title, outcome, teamId, commandRequestId, automatic).catch(error =>
      cmdExecLogger.warn("notifyCommandResult failed", { error: String(error), commandRequestId }));
    void reportCommandOutcome(commandRequestId);
  }
  return result.row;
}

export async function markCommandExecutionFailed(
  commandRequestId: string,
  error: unknown,
  expectedEpoch?: number,
) {
  await settleCommandRequest(
    commandRequestId,
    error instanceof Error ? error.message : "Command background execution failed",
    expectedEpoch,
  );
}

export async function enqueueApprovedCommandExecution(
  commandRequestId: string,
  summary: string,
) {
  const outcome = await prisma.$transaction(async tx => {
    const claimed = await tx.commandRequest.updateMany({
      where: { id: commandRequestId, status: "APPROVED" },
      data: { status: "RUNNING", workerId: COMMAND_WORKER_ID, workerHeartbeatAt: new Date() },
    });
    if (!claimed.count) return null;
    // Queue invariant: keep targets `APPROVED` without stamping
    // `RUNNING`/`startedAt` so canary/concurrency reservation controls dispatch.
    await tx.commandTarget.updateMany({
      where: { commandRequestId, status: "PENDING_APPROVAL" },
      data: { status: "APPROVED" },
    });
    // The queue reads the epoch and owner along with the review in this transaction.
    const job = await enqueueCommandExecutionJob({ commandRequestId, summary }, tx);
    await tx.executionLog.create({ data: { commandRequestId, serverId: null, summary } });
    return { teamId: job.teamId, requesterId: job.createdBy };
  }).catch(async error => {
    if (!(error instanceof CommandContentChangedError)) throw error;
    // The claim rolled back. Settle only if another claimant or withdrawal hasn't won since then.
    await settleCommandRequest(commandRequestId, error.message, undefined, true);
    return null;
  });
  if (outcome) {
    publishOperationTasksUpdated({
      source: "command",
      teamId: outcome.teamId,
      ownerUserId: outcome.requesterId,
    });
    return true;
  }
  return false;
}
