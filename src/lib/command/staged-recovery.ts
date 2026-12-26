/**
 * Epoch-fenced recovery of a stale command request (see `recoverOne` in
 * ./service-recovery): the parent is claimed by bumping its execution epoch,
 * which fences any stale worker; every unresolved target is reconciled from
 * durable evidence (Agent receipts, PENDING Agent jobs, SSH dispatch markers,
 * unreserved APPROVED rows) without re-executing anything uncertain; then one
 * fresh-epoch job continues the batch, or the request is settled.
 */
import type { CommandHaltReason, CommandRequestStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { readAgentDispatchDenial } from "@/lib/ssh/agent-dispatch-denial";
import { commandLog } from "./execution-log-messages";
import { enqueueCommandExecutionJob } from "./execution-queue";
import { maskOutputAtRestFor } from "./output-masker-settings";
import { CommandContentChangedError } from "./reviewed-content";
import { COMMAND_WORKER_ID } from "./service-execution";

export type StaleTarget = {
  id: string;
  status: string;
  dispatchOrder?: number;
  executionChannel?: string | null;
  sshDispatchedAt?: Date | null;
  outcomeUnknown?: boolean;
  startedAt?: Date | null;
  skipReason?: CommandHaltReason | null;
};

export type StaleRequest = {
  id: string;
  status?: CommandRequestStatus;
  teamId?: string | null;
  requesterId?: string;
  executionEpoch?: number;
  canaryFirst?: boolean;
  stopOnFailure?: boolean;
  haltReason?: CommandHaltReason | null;
  workerId: string | null;
  workerHeartbeatAt: Date | null;
  targets: StaleTarget[];
};

export type RecoveryResult = { recovered: boolean; terminalized: boolean };

/** The compare-and-set condition every recovery claim uses: the request is still as the stale scan saw it. */
export function stillStale(request: StaleRequest) {
  return {
    id: request.id,
    status: request.status ?? "RUNNING",
    workerId: request.workerId,
    workerHeartbeatAt: request.workerHeartbeatAt,
    ...(request.executionEpoch !== undefined ? { executionEpoch: request.executionEpoch } : {}),
  };
}

const TERMINAL_TARGET_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELLED", "REJECTED"]);

/**
 * True when a target has explicit durable evidence that remote SSH execution
 * started — honoring BOTH the `sshDispatchedAt` marker AND the older
 * `executionChannel === "SSH"`. Bare `outcomeUnknown` is NOT checked here
 * because normal Agent claims also set `executionChannel = "AGENT"` and
 * `outcomeUnknown = true` while waiting for the Agent receipt.
 */
function hasExplicitSshEvidence(target: StaleTarget): boolean {
  return target.sshDispatchedAt != null || target.executionChannel === "SSH";
}

type ResolvedTarget = { status: CommandRequestStatus; exitCode?: number | null; outcomeUnknown?: boolean; skipReason?: CommandHaltReason | null };

type FreshTarget = StaleTarget & { exitCode: number | null };

type AgentReceipt = {
  id: string;
  commandTargetId: string | null;
  status: string;
  stdout: string | null;
  stderr: string | null;
  exitCode: number | null;
  claimedAt: Date | null;
  completedAt: Date | null;
};

/** One recovery transaction: what it reconciled so far and why the batch halts, if it does. */
type RecoveryPass = {
  tx: Prisma.TransactionClient;
  request: StaleRequest;
  now: Date;
  nextEpoch: number;
  maskedUnknownStderr: string;
  isCancelling: boolean;
  hasQueuedApproved: boolean;
  haltReason: CommandHaltReason | null;
  resolved: Map<string, ResolvedTarget>;
};

function setHalt(pass: RecoveryPass, reason: CommandHaltReason) {
  if (!pass.haltReason) pass.haltReason = reason;
}

/** Nobody can confirm the remote process stopped: fail the target as an unknown outcome. */
async function markTargetUnknown(pass: RecoveryPass, targetId: string, halt: CommandHaltReason) {
  await pass.tx.commandTarget.update({
    where: { id: targetId },
    data: {
      status: "FAILED",
      stderr: pass.maskedUnknownStderr,
      exitCode: 255,
      finishedAt: pass.now,
      outcomeUnknown: true,
    },
  });
  pass.resolved.set(targetId, { status: "FAILED", exitCode: 255, outcomeUnknown: true });
  setHalt(pass, halt);
}

async function cancelTarget(pass: RecoveryPass, targetId: string) {
  await pass.tx.commandTarget.update({
    where: { id: targetId },
    data: { status: "CANCELLED", exitCode: 130, finishedAt: pass.now, outcomeUnknown: false },
  });
  pass.resolved.set(targetId, { status: "CANCELLED", exitCode: 130, outcomeUnknown: false });
}

/** Provably never dispatched: cancelled when the request is, otherwise requeued for the fresh epoch. */
async function cancelOrRequeueUndispatched(pass: RecoveryPass, targetId: string) {
  if (pass.isCancelling) {
    await cancelTarget(pass, targetId);
    return;
  }
  await pass.tx.commandTarget.update({
    where: { id: targetId },
    data: { status: "APPROVED", startedAt: null, executionChannel: null, outcomeUnknown: false },
  });
  pass.resolved.set(targetId, { status: "APPROVED" });
}

/** A target with exactly one Agent job that could have run: project its receipt or settle what it proves. */
async function reconcileAgentReceipt(pass: RecoveryPass, target: FreshTarget, job: AgentReceipt) {
  const { tx, now } = pass;
  if (job.completedAt && ["COMPLETED", "FAILED", "CANCELLED"].includes(job.status)) {
    // An Agent job that expired unclaimed (exitCode 124, never claimed by any Agent)
    // never executed remotely: requeue cleanly instead of recording a false cancellation.
    if (job.status === "CANCELLED" && job.claimedAt == null) {
      await cancelOrRequeueUndispatched(pass, target.id);
      return;
    }
    // Durable Agent receipt exists: project real result without re-running!
    const masked = await maskOutputAtRestFor({ stdout: job.stdout, stderr: job.stderr });
    const nextStatus: CommandRequestStatus =
      job.status === "COMPLETED" && job.exitCode === 0
        ? "COMPLETED"
        : job.status === "CANCELLED"
          ? "CANCELLED"
          : "FAILED";
    await tx.commandTarget.update({
      where: { id: target.id },
      data: {
        status: nextStatus,
        stdout: masked.stdout,
        stderr: masked.stderr,
        exitCode: job.exitCode ?? (nextStatus === "COMPLETED" ? 0 : 255),
        finishedAt: job.completedAt,
        outcomeUnknown: false,
      },
    });
    pass.resolved.set(target.id, {
      status: nextStatus,
      exitCode: job.exitCode ?? (nextStatus === "COMPLETED" ? 0 : 255),
      outcomeUnknown: false,
    });
    if (readAgentDispatchDenial(job)?.code === "AUTHORIZATION_REVOKED") setHalt(pass, "AUTHORIZATION_REVOKED");
    return;
  }
  if (job.status === "PENDING") {
    // Atomically cancel never-claimed PENDING Agent job so it can never be picked up late.
    const cancelledJob = await tx.serverAgentJob.updateMany({
      where: { id: job.id, status: "PENDING" },
      data: {
        status: "CANCELLED",
        stderr: "Cancelled during stale-executor recovery before Agent claim",
        exitCode: 130,
        completedAt: now,
        leaseExpiresAt: null,
      },
    });
    if (cancelledJob.count === 1) {
      await cancelOrRequeueUndispatched(pass, target.id);
      return;
    }
    // Lost CAS to Agent claim: outcome is now unknown.
  }
  // CLAIMED, CANCELLED-without-completedAt, or lost PENDING CAS -> outcomeUnknown!
  await markTargetUnknown(pass, target.id, "OUTCOME_UNKNOWN");
}

/** First pass: reconcile one target that was RUNNING or CANCELLING when the executor was lost. */
async function reconcileActiveTarget(pass: RecoveryPass, target: FreshTarget, receipts: AgentReceipt[]) {
  // Check explicit SSH dispatch evidence BEFORE Agent receipts:
  // an Agent-managed server that failed/unclaimed Agent and fell back to SSH
  // retains its earlier ServerAgentJob row, which must never mask SSH dispatch.
  if (hasExplicitSshEvidence(target)) {
    await markTargetUnknown(pass, target.id, "OUTCOME_UNKNOWN");
    return;
  }

  const relevant = receipts.filter(job => !(job.status === "CANCELLED" && job.completedAt && job.claimedAt == null));
  // A previous epoch may have explicitly cancelled its unclaimed attempt. Only jobs that could
  // have run can contradict one another. Keep one negative receipt when they all prove non-dispatch.
  const tJobs = relevant.length ? relevant : receipts.slice(-1);
  if (tJobs.length === 1) {
    await reconcileAgentReceipt(pass, target, tJobs[0]!);
    return;
  }
  // Multiple conflicting Agent jobs for one target -> conservatively unknown.
  if (tJobs.length > 1) {
    await markTargetUnknown(pass, target.id, "OUTCOME_UNKNOWN");
    return;
  }

  // RUNNING target with no Agent job and no explicit SSH marker, already marked `outcomeUnknown`: settled Agent jobs
  // are pruned after 30 days and removed with their server while the target keeps the mark, and requeuing would run
  // a command whose outcome is unknown a second time. It stays unknown.
  if (target.outcomeUnknown) {
    await markTargetUnknown(pass, target.id, "OUTCOME_UNKNOWN");
    return;
  }

  if (pass.isCancelling) {
    await cancelTarget(pass, target.id);
  } else if (pass.hasQueuedApproved || (pass.request.executionEpoch ?? 0) > 0) {
    // New-protocol reservation fenced before transport dispatch: safe to requeue!
    await pass.tx.commandTarget.update({
      where: { id: target.id },
      data: { status: "APPROVED", startedAt: null, outcomeUnknown: false },
    });
    pass.resolved.set(target.id, { status: "APPROVED" });
  } else {
    // Ambiguous legacy reservation without queued peers -> fail conservatively.
    await markTargetUnknown(pass, target.id, "EXECUTOR_LOST");
  }
}

/** Check canary / stopOnFailure outcomes across reconciled targets. */
function applyRolloutHalts(pass: RecoveryPass, freshTargets: FreshTarget[]) {
  // Cancellation already closes admission. Its acknowledgements are not rollout failures;
  // settlement still accounts for failed targets, unknown outcomes and previously latched halts.
  if (pass.isCancelling) return;
  const { request, resolved } = pass;
  if (request.canaryFirst && freshTargets.length > 1) {
    const canary = freshTargets[0]!;
    const canaryState = resolved.get(canary.id);
    if (
      canaryState &&
      TERMINAL_TARGET_STATUSES.has(canaryState.status) &&
      !(canaryState.status === "COMPLETED" && canaryState.exitCode === 0 && !canaryState.outcomeUnknown)
    ) {
      setHalt(pass, "CANARY_FAILED");
    }
  }
  if (request.stopOnFailure) {
    for (const state of resolved.values()) {
      if (
        state.status === "FAILED" ||
        (state.status === "COMPLETED" && state.exitCode !== 0) ||
        (state.status === "CANCELLED" && !state.skipReason)
      ) {
        setHalt(pass, "TARGET_FAILED");
        break;
      }
    }
  }
}

/** Second pass: unreserved APPROVED / requeued targets. Returns the ones that may still run. */
async function settleQueuedTargets(pass: RecoveryPass, freshTargets: FreshTarget[]): Promise<string[]> {
  const { tx, now, resolved } = pass;
  const remainingApprovedIds: string[] = [];
  for (const target of freshTargets) {
    const state = resolved.get(target.id);
    const isQueued =
      state?.status === "APPROVED" ||
      target.status === "APPROVED" ||
      target.status === "PENDING_APPROVAL";
    if (!isQueued) continue;

    if (pass.isCancelling) {
      await cancelTarget(pass, target.id);
    } else if (pass.haltReason) {
      // Skipped by policy/halt: clean CANCELLED + skipReason, no startedAt/channel/exitCode/outcomeUnknown.
      await tx.commandTarget.update({
        where: { id: target.id },
        data: { status: "CANCELLED", skipReason: pass.haltReason, finishedAt: now, outcomeUnknown: false },
      });
      resolved.set(target.id, { status: "CANCELLED", skipReason: pass.haltReason, outcomeUnknown: false });
    } else {
      remainingApprovedIds.push(target.id);
      resolved.set(target.id, { status: "APPROVED" });
    }
  }
  return remainingApprovedIds;
}

/**
 * Safe continuation: enqueue one fresh-epoch job in the SAME recovery transaction.
 * Returns false when the reviewed command changed, after failing the never-dispatched remainder.
 */
async function continueWithFreshEpoch(pass: RecoveryPass, remainingApprovedIds: string[]): Promise<boolean> {
  const { tx, request, now } = pass;
  const summary = commandLog("requestsPage.log.resuming", { count: remainingApprovedIds.length });
  try {
    await enqueueCommandExecutionJob({ commandRequestId: request.id, executionEpoch: pass.nextEpoch, summary }, tx);
    await tx.executionLog.create({ data: { commandRequestId: request.id, serverId: null, summary } });
    return true;
  } catch (error) {
    if (!(error instanceof CommandContentChangedError)) throw error;
    // Preserve reconciled outcomes. Only the never-dispatched remainder lost its authorization to run.
    await tx.commandTarget.updateMany({
      where: { commandRequestId: request.id, status: { in: ["APPROVED", "PENDING_APPROVAL"] } },
      data: { status: "FAILED", stderr: error.message, exitCode: 255, finishedAt: now },
    });
    for (const id of remainingApprovedIds) pass.resolved.set(id, { status: "FAILED", exitCode: 255 });
    return false;
  }
}

/** Every target is now terminal: settle the parent atomically. */
async function settleRecoveredRequest(pass: RecoveryPass) {
  const { tx, request, now, haltReason } = pass;
  const allStates = [...pass.resolved.values()];
  const allCompleted = allStates.length > 0 && allStates.every((state) => state.status === "COMPLETED");
  const hasFailureOrSkip =
    allStates.some((state) => state.status === "FAILED" || Boolean(state.skipReason)) ||
    Boolean(haltReason);
  const finalStatus: CommandRequestStatus = !hasFailureOrSkip && pass.isCancelling ? "CANCELLED" : allCompleted ? "COMPLETED" : "FAILED";

  await tx.commandRequest.update({
    where: { id: request.id },
    data: {
      status: finalStatus,
      workerId: null,
      workerHeartbeatAt: null,
      ...(haltReason && !request.haltReason ? { haltReason, haltedAt: now } : {}),
    },
  });
  await tx.executionLog.create({
    data: {
      commandRequestId: request.id,
      serverId: null,
      summary: haltReason
        ? commandLog("requestsPage.log.recoveredHalt", { status: finalStatus, reason: haltReason })
        : commandLog("requestsPage.log.recovered", { status: finalStatus }),
    },
  });
}

async function loadAgentReceipts(tx: Prisma.TransactionClient, freshTargets: FreshTarget[]) {
  // Terminal targets already have their result. A nearly finished rollout can
  // have hundreds of multi-MiB receipts; only unresolved dispatches need one.
  const unresolvedIds = freshTargets.filter(target => (target.status === "RUNNING" || target.status === "CANCELLING") &&
    !hasExplicitSshEvidence(target)).map(target => target.id);
  const freshAgentJobs: AgentReceipt[] =
    unresolvedIds.length
      ? await tx.serverAgentJob.findMany({
          where: { commandTargetId: { in: unresolvedIds } },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            commandTargetId: true,
            status: true,
            stdout: true,
            stderr: true,
            exitCode: true,
            claimedAt: true,
            completedAt: true,
          },
        })
      : [];
  const jobsByTarget = new Map<string, AgentReceipt[]>();
  for (const job of freshAgentJobs) {
    if (!job.commandTargetId) continue;
    const list = jobsByTarget.get(job.commandTargetId) ?? [];
    list.push(job);
    jobsByTarget.set(job.commandTargetId, list);
  }
  return jobsByTarget;
}

/**
 * Full epoch-fenced staged recovery:
 * 1. Parent-first CAS bumping executionEpoch to fence any stale worker.
 * 2. Reconcile durable Agent receipts, PENDING Agent jobs, SSH dispatch evidence,
 *    and unreserved APPROVED rows without re-executing anything uncertain.
 * 3. Either enqueue one fresh-epoch job (safe continuation) or terminalize cleanly.
 */
export function recoverWithFreshEpoch(
  request: StaleRequest,
  now: Date,
  maskedUnknownStderr: string,
  hasQueuedApproved: boolean,
): Promise<RecoveryResult> {
  const nextEpoch = (request.executionEpoch ?? 0) + 1;
  return prisma.$transaction(async (tx) => {
    // Halt and reservation writes lock the parent before touching any target. Read the current
    // halt reason under the same lock: the scan that found the stale heartbeat may predate it.
    const locked = await tx.$queryRaw<{ haltReason: CommandHaltReason | null }[]>`SELECT "haltReason" FROM command_requests WHERE id = ${request.id} FOR UPDATE`;
    const claimed = await tx.commandRequest.updateMany({
      where: stillStale(request),
      data: {
        executionEpoch: nextEpoch,
        workerId: COMMAND_WORKER_ID,
        workerHeartbeatAt: now,
      },
    });
    if (claimed.count === 0) {
      return { recovered: false, terminalized: false };
    }

    const freshTargets = await tx.commandTarget.findMany({
      where: { commandRequestId: request.id },
      orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
      select: {
        id: true,
        status: true,
        dispatchOrder: true,
        executionChannel: true,
        sshDispatchedAt: true,
        outcomeUnknown: true,
        startedAt: true,
        exitCode: true,
        skipReason: true,
      },
    });
    const jobsByTarget = await loadAgentReceipts(tx, freshTargets);

    const pass: RecoveryPass = {
      tx, request, now, nextEpoch, maskedUnknownStderr, hasQueuedApproved,
      isCancelling: request.status === "CANCELLING",
      haltReason: locked[0]?.haltReason ?? request.haltReason ?? null,
      resolved: new Map(),
    };
    if (freshTargets.some(target => target.skipReason === "AUTHORIZATION_REVOKED")) pass.haltReason = "AUTHORIZATION_REVOKED";

    for (const target of freshTargets) {
      if (TERMINAL_TARGET_STATUSES.has(target.status)) {
        pass.resolved.set(target.id, {
          status: target.status as CommandRequestStatus,
          exitCode: target.exitCode,
          outcomeUnknown: target.outcomeUnknown,
          skipReason: target.skipReason,
        });
        if (target.outcomeUnknown) setHalt(pass, "OUTCOME_UNKNOWN");
        continue;
      }
      // APPROVED rows are handled in the second pass once we know whether active targets halted the batch.
      if (target.status === "APPROVED" || target.status === "PENDING_APPROVAL") continue;
      await reconcileActiveTarget(pass, target, jobsByTarget.get(target.id) ?? []);
    }

    applyRolloutHalts(pass, freshTargets);
    const remainingApprovedIds = await settleQueuedTargets(pass, freshTargets);
    if (remainingApprovedIds.length > 0 && !pass.isCancelling && !pass.haltReason && await continueWithFreshEpoch(pass, remainingApprovedIds)) {
      return { recovered: true, terminalized: false };
    }

    await settleRecoveredRequest(pass);
    return { recovered: true, terminalized: true };
  });
}
