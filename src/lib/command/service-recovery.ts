import { prisma } from "@/lib/db";
import type { CommandHaltReason, CommandRequestStatus } from "@prisma/client";
import { publishOperationTasksUpdated } from "@/lib/ws/operation-task-events";
import { COMMAND_EXECUTION_JOB_TYPE, enqueueCommandExecutionJob } from "./execution-queue";
import { CommandContentChangedError } from "./reviewed-content";
import { maskOutputAtRestFor } from "./output-masker-settings";
import { t } from "@/lib/i18n/service-translations";
import {
  COMMAND_WORKER_ID,
  enqueueApprovedCommandExecution,
  getCommandRuntimeConfigValues,
} from "./service-execution";

// Bound the per-request recovery fan-out so a 50-stale-request sweep
// can process multiple requests in parallel without saturating the Prisma
// connection pool (default poolSize=10).
const RECOVER_STALE_CONCURRENCY = 5;

/**
 * What a target says once its executor was lost and nobody can confirm the remote process stopped. It is stored as
 * the target's stderr, so it is written in the platform's own language (the recovery sweep has no reader to ask):
 * a fixed English sentence here showed up untranslated in every command's output.
 */
function staleUnknownStderr(): string {
  return t("backend.command.staleUnknownStderr");
}

type StaleTarget = {
  id: string;
  status: string;
  dispatchOrder?: number;
  executionChannel?: string | null;
  sshDispatchedAt?: Date | null;
  outcomeUnknown?: boolean;
  startedAt?: Date | null;
  skipReason?: CommandHaltReason | null;
};

type StaleRequest = {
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

const TERMINAL_TARGET_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELLED", "REJECTED"]);

export async function recoverStaleRunningCommandRequests(now = new Date()) {
  const runtimeConfig = await getCommandRuntimeConfigValues();
  const staleCutoff = new Date(now.getTime() - runtimeConfig.staleRunningAfterMs);
  const page = (after?: string) => prisma.commandRequest.findMany({
    where: {
      ...(after ? { id: { gt: after } } : {}),
      status: { in: ["RUNNING", "CANCELLING"] },
      OR: [
        { workerHeartbeatAt: { lt: staleCutoff } },
        { workerHeartbeatAt: null, updatedAt: { lt: staleCutoff } },
      ],
    },
    select: {
      id: true,
      status: true,
      teamId: true,
      requesterId: true,
      executionEpoch: true,
      canaryFirst: true,
      stopOnFailure: true,
      haltReason: true,
      workerId: true,
      workerHeartbeatAt: true,
      targets: {
        orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
        select: {
          id: true,
          status: true,
          dispatchOrder: true,
          executionChannel: true,
          sshDispatchedAt: true,
          outcomeUnknown: true,
          startedAt: true,
          skipReason: true,
        },
      },
    },
    orderBy: { id: "asc" },
    take: 50,
  });

  const lost: StaleRequest[] = [];
  let after: string | undefined;
  do {
    const rows = await page(after);
    const waiting = await idsWithActiveOrWaitingExecutionJob(rows, now);
    lost.push(...rows.filter(row => !waiting.has(row.id)).slice(0, 50 - lost.length));
    after = rows.length === 50 ? rows.at(-1)?.id : undefined;
  } while (after && lost.length < 50);

  let recovered = 0;
  for (let i = 0; i < lost.length; i += RECOVER_STALE_CONCURRENCY) {
    const chunk = lost.slice(i, i + RECOVER_STALE_CONCURRENCY);
    const outcomes = await Promise.all(chunk.map(async (request) => {
      const result = await recoverOne(request, now);
      if (result.recovered) {
        publishOperationTasksUpdated({
          source: "command",
          teamId: request.teamId ?? null,
          ownerUserId: request.requesterId ?? null,
        });
        if (result.terminalized) {
          await import("@/lib/ai/hosted-outcome")
            .then(({ projectCommandOutcomeToHostedAction }) => projectCommandOutcomeToHostedAction(request.id))
            .catch(() => undefined);
        }
      }
      return result.recovered;
    }));
    for (const ok of outcomes) if (ok) recovered += 1;
  }

  return { recovered };
}

/**
 * Skip requests that have a genuinely waiting `PENDING` job for the current
 * epoch (or a `RUNNING` job whose lease is still live). Legacy job payloads
 * missing `executionEpoch` default to epoch `0`.
 */
async function idsWithActiveOrWaitingExecutionJob(
  requests: readonly StaleRequest[],
  now: Date,
): Promise<Set<string>> {
  if (requests.length === 0) return new Set();
  const epochById = new Map(requests.map((row) => [row.id, row.executionEpoch ?? 0]));
  const jobs = await prisma.job.findMany({
    where: {
      type: COMMAND_EXECUTION_JOB_TYPE,
      OR: [
        { status: "PENDING" },
        { status: "RUNNING", leaseExpiresAt: { gt: now } },
      ],
      AND: [
        {
          OR: requests.map((row) => ({
            payload: { path: ["commandRequestId"], equals: row.id },
          })),
        },
      ],
    },
    select: { payload: true },
  });
  const ids = new Set<string>();
  for (const job of jobs) {
    const payload = job.payload as { commandRequestId?: unknown; executionEpoch?: unknown } | null;
    const id = typeof payload?.commandRequestId === "string" ? payload.commandRequestId : null;
    if (!id) continue;
    const jobEpoch =
      typeof payload?.executionEpoch === "number" && Number.isInteger(payload.executionEpoch)
        ? payload.executionEpoch
        : 0;
    const reqEpoch = epochById.get(id);
    if (reqEpoch === undefined || jobEpoch === reqEpoch) {
      ids.add(id);
    }
  }
  return ids;
}

function stillStale(request: StaleRequest) {
  return {
    id: request.id,
    status: request.status ?? "RUNNING",
    workerId: request.workerId,
    workerHeartbeatAt: request.workerHeartbeatAt,
    ...(request.executionEpoch !== undefined ? { executionEpoch: request.executionEpoch } : {}),
  };
}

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

async function recoverOne(
  request: StaleRequest,
  now: Date,
): Promise<{ recovered: boolean; terminalized: boolean }> {
  const targetStatuses = request.targets.map((target) => target.status);
  const hasRunningOrQueuedTarget = targetStatuses.some((status) =>
    ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"].includes(status),
  );

  // Archive path: all targets are already terminal while the parent stayed RUNNING/CANCELLING.
  if (!hasRunningOrQueuedTarget) {
    const allCompleted =
      targetStatuses.length > 0 && targetStatuses.every((status) => status === "COMPLETED");
    const hasFailureOrHalt =
      targetStatuses.includes("FAILED") ||
      Boolean(request.haltReason) ||
      request.targets.some((target) => target.status === "CANCELLED" && Boolean(target.skipReason));
    const nextStatus =
      !hasFailureOrHalt && request.status === "CANCELLING"
        ? "CANCELLED"
        : allCompleted
          ? "COMPLETED"
          : "FAILED";
    const claimed = await prisma.commandRequest.updateMany({
      where: stillStale(request),
      data: { status: nextStatus, workerId: null, workerHeartbeatAt: null },
    });
    if (claimed.count === 0) {
      return { recovered: false, terminalized: false };
    }
    const archiveHeartbeatDetail = request.workerHeartbeatAt
      ? `, last heartbeat ${request.workerHeartbeatAt.toISOString()}`
      : ", no worker heartbeat record";
    await prisma.executionLog.create({
      data: {
        commandRequestId: request.id,
        serverId: null,
        summary: `Stale RUNNING command detected: background executor ${request.workerId ?? "unknown"}${archiveHeartbeatDetail}; automatically archived as ${nextStatus} based on target status.`,
      },
    });
    return { recovered: true, terminalized: true };
  }

  // Check whether this request needs staged/epoch-fenced reconciliation (unreserved
  // APPROVED targets, Agent job receipts, or rollout fields) vs simple legacy
  // conservative terminalization.
  const targetIds = request.targets.map((target) => target.id);
  const agentJobs =
    targetIds.length > 0 && typeof prisma.serverAgentJob?.findMany === "function"
      ? await prisma.serverAgentJob.findMany({
          where: { commandTargetId: { in: targetIds } },
          select: { id: true },
          take: 1,
        })
      : [];

  const hasQueuedApproved = request.targets.some(
    (target) => target.status === "APPROVED" || target.status === "PENDING_APPROVAL",
  );
  const useStagedRecovery =
    hasQueuedApproved ||
    agentJobs.length > 0 ||
    Boolean(request.canaryFirst) ||
    Boolean(request.stopOnFailure) ||
    (request.executionEpoch !== undefined && request.executionEpoch > 0);

  if (!useStagedRecovery) {
    // Legacy/conservative path: parent-first CAS, mark ambiguous RUNNING targets
    // FAILED + outcomeUnknown=true so nothing is ever blindly redispatched.
    const unknownStderr = staleUnknownStderr();
    const maskedStderr = (await maskOutputAtRestFor({ stdout: null, stderr: unknownStderr })).stderr ?? unknownStderr;
    const recovered = await prisma.$transaction(async tx => {
      const claimed = await tx.commandRequest.updateMany({
        where: stillStale(request),
        data: { status: "FAILED", workerId: null, workerHeartbeatAt: null },
      });
      if (claimed.count === 0) {
        return false;
      }
      await tx.commandTarget.updateMany({
        where: {
          commandRequestId: request.id,
          status: { in: ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"] },
        },
        data: {
          status: "FAILED",
          stderr: maskedStderr,
          exitCode: 255,
          finishedAt: now,
          outcomeUnknown: true,
        },
      });
      const heartbeatDetail = request.workerHeartbeatAt
        ? `, last heartbeat ${request.workerHeartbeatAt.toISOString()}`
        : ", no worker heartbeat record";
      await tx.executionLog.create({
        data: {
          commandRequestId: request.id,
          serverId: null,
          summary: `Stale RUNNING command detected: background executor ${request.workerId ?? "unknown"}${heartbeatDetail}, likely lost during service restart; automatically recovered to FAILED to avoid the task center being stuck long-term.`,
        },
      });
      return true;
    });
    return { recovered, terminalized: recovered };
  }

  // Full epoch-fenced staged recovery:
  // 1. Parent-first CAS bumping executionEpoch to fence any stale worker.
  // 2. Reconcile durable Agent receipts, PENDING Agent jobs, SSH dispatch evidence,
  //    and unreserved APPROVED rows without re-executing anything uncertain.
  // 3. Either enqueue one fresh-epoch job (safe continuation) or terminalize cleanly.
  const nextEpoch = (request.executionEpoch ?? 0) + 1;
  const staleStderr = staleUnknownStderr();
  const maskedUnknownStderr = (await maskOutputAtRestFor({ stdout: null, stderr: staleStderr })).stderr ?? staleStderr;

  return prisma.$transaction(async (tx) => {
    // Halt and reservation writes lock the parent before touching any target. Read the current
    // halt reason under the same lock: the scan that found the stale heartbeat may predate it.
    const locked = typeof tx.$queryRaw === "function" ? await tx.$queryRaw<{ haltReason: CommandHaltReason | null }[]>`SELECT "haltReason" FROM command_requests WHERE id = ${request.id} FOR UPDATE` : [];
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
    // Terminal targets already have their result. A nearly finished rollout can
    // have hundreds of multi-MiB receipts; only unresolved dispatches need one.
    const unresolvedIds = freshTargets.filter(target => (target.status === "RUNNING" || target.status === "CANCELLING") &&
      !hasExplicitSshEvidence(target)).map(target => target.id);
    const freshAgentJobs =
      unresolvedIds.length && typeof tx.serverAgentJob?.findMany === "function"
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
    const jobsByTarget = new Map<string, typeof freshAgentJobs>();
    for (const job of freshAgentJobs) {
      if (!job.commandTargetId) continue;
      const list = jobsByTarget.get(job.commandTargetId) ?? [];
      list.push(job);
      jobsByTarget.set(job.commandTargetId, list);
    }

    const isCancelling = request.status === "CANCELLING";
    let haltReason: CommandHaltReason | null = locked[0]?.haltReason ?? request.haltReason ?? null;
    const setHalt = (reason: CommandHaltReason) => {
      if (!haltReason) haltReason = reason;
    };
    if (freshTargets.some(target => target.skipReason === "AUTHORIZATION_REVOKED")) haltReason = "AUTHORIZATION_REVOKED";

    const resolvedState = new Map<
      string,
      { status: CommandRequestStatus; exitCode?: number | null; outcomeUnknown?: boolean; skipReason?: CommandHaltReason | null }
    >();

    // First pass: reconcile all non-APPROVED active targets (RUNNING / CANCELLING).
    for (const target of freshTargets) {
      if (TERMINAL_TARGET_STATUSES.has(target.status)) {
        resolvedState.set(target.id, {
          status: target.status as CommandRequestStatus,
          exitCode: target.exitCode,
          outcomeUnknown: target.outcomeUnknown,
          skipReason: target.skipReason,
        });
        if (target.outcomeUnknown) {
          setHalt("OUTCOME_UNKNOWN");
        }
        continue;
      }

      if (target.status === "APPROVED" || target.status === "PENDING_APPROVAL") {
        // Handled in second pass once we know whether active targets halted the batch.
        continue;
      }

      // Check explicit SSH dispatch evidence BEFORE Agent receipts:
      // an Agent-managed server that failed/unclaimed Agent and fell back to SSH
      // retains its earlier ServerAgentJob row, which must never mask SSH dispatch.
      if (hasExplicitSshEvidence(target)) {
        await tx.commandTarget.update({
          where: { id: target.id },
          data: {
            status: "FAILED",
            stderr: maskedUnknownStderr,
            exitCode: 255,
            finishedAt: now,
            outcomeUnknown: true,
          },
        });
        resolvedState.set(target.id, { status: "FAILED", exitCode: 255, outcomeUnknown: true });
        setHalt("OUTCOME_UNKNOWN");
        continue;
      }

      const receipts = jobsByTarget.get(target.id) ?? [];
      const relevant = receipts.filter(job => !(job.status === "CANCELLED" && job.completedAt && job.claimedAt == null));
      // A previous epoch may have explicitly cancelled its unclaimed attempt. Only jobs that could
      // have run can contradict one another. Keep one negative receipt when they all prove non-dispatch.
      const tJobs = relevant.length ? relevant : receipts.slice(-1);
      if (tJobs.length === 1) {
        const job = tJobs[0]!;
        if (job.completedAt && ["COMPLETED", "FAILED", "CANCELLED"].includes(job.status)) {
          // An Agent job that expired unclaimed (exitCode 124, never claimed by any Agent)
          // never executed remotely: requeue cleanly instead of recording a false cancellation.
          if (job.status === "CANCELLED" && job.claimedAt == null) {
            if (isCancelling) {
              await tx.commandTarget.update({
                where: { id: target.id },
                data: { status: "CANCELLED", exitCode: 130, finishedAt: now, outcomeUnknown: false },
              });
              resolvedState.set(target.id, { status: "CANCELLED", exitCode: 130, outcomeUnknown: false });
            } else {
              await tx.commandTarget.update({
                where: { id: target.id },
                data: { status: "APPROVED", startedAt: null, executionChannel: null, outcomeUnknown: false },
              });
              resolvedState.set(target.id, { status: "APPROVED" });
            }
            continue;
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
          resolvedState.set(target.id, {
            status: nextStatus,
            exitCode: job.exitCode ?? (nextStatus === "COMPLETED" ? 0 : 255),
            outcomeUnknown: false,
          });
          if (
            job.status === "FAILED" &&
            job.claimedAt == null &&
            typeof job.stderr === "string" &&
            job.stderr.startsWith("Command dispatch denied:")
          ) {
            setHalt("AUTHORIZATION_REVOKED");
          }
          continue;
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
            if (isCancelling) {
              await tx.commandTarget.update({
                where: { id: target.id },
                data: { status: "CANCELLED", exitCode: 130, finishedAt: now, outcomeUnknown: false },
              });
              resolvedState.set(target.id, { status: "CANCELLED", exitCode: 130, outcomeUnknown: false });
            } else {
              // Provably never dispatched: safely requeue as APPROVED for the fresh epoch.
              await tx.commandTarget.update({
                where: { id: target.id },
                data: { status: "APPROVED", startedAt: null, executionChannel: null, outcomeUnknown: false },
              });
              resolvedState.set(target.id, { status: "APPROVED" });
            }
            continue;
          }
          // Lost CAS to Agent claim: outcome is now unknown.
        }
        // CLAIMED, CANCELLED-without-completedAt, or lost PENDING CAS -> outcomeUnknown!
        await tx.commandTarget.update({
          where: { id: target.id },
          data: {
            status: "FAILED",
            stderr: maskedUnknownStderr,
            exitCode: 255,
            finishedAt: now,
            outcomeUnknown: true,
          },
        });
        resolvedState.set(target.id, { status: "FAILED", exitCode: 255, outcomeUnknown: true });
        setHalt("OUTCOME_UNKNOWN");
        continue;
      }

      if (tJobs.length > 1) {
        // Multiple conflicting Agent jobs for one target -> conservatively unknown.
        await tx.commandTarget.update({
          where: { id: target.id },
          data: {
            status: "FAILED",
            stderr: maskedUnknownStderr,
            exitCode: 255,
            finishedAt: now,
            outcomeUnknown: true,
          },
        });
        resolvedState.set(target.id, { status: "FAILED", exitCode: 255, outcomeUnknown: true });
        setHalt("OUTCOME_UNKNOWN");
        continue;
      }

      // RUNNING target with no Agent job and no explicit SSH marker: if a legacy
      // target already marked `outcomeUnknown` without an Agent receipt, treat it
      // as conservatively unknown instead of requeuing.
      if (target.outcomeUnknown) {
        await tx.commandTarget.update({
          where: { id: target.id },
          data: {
            status: "FAILED",
            stderr: maskedUnknownStderr,
            exitCode: 255,
            finishedAt: now,
            outcomeUnknown: true,
          },
        });
        resolvedState.set(target.id, { status: "FAILED", exitCode: 255, outcomeUnknown: true });
        setHalt("OUTCOME_UNKNOWN");
        continue;
      }

      if (isCancelling) {
        await tx.commandTarget.update({
          where: { id: target.id },
          data: { status: "CANCELLED", exitCode: 130, finishedAt: now, outcomeUnknown: false },
        });
        resolvedState.set(target.id, { status: "CANCELLED", exitCode: 130, outcomeUnknown: false });
      } else if (hasQueuedApproved || (request.executionEpoch ?? 0) > 0) {
        // New-protocol reservation fenced before transport dispatch: safe to requeue!
        await tx.commandTarget.update({
          where: { id: target.id },
          data: { status: "APPROVED", startedAt: null, outcomeUnknown: false },
        });
        resolvedState.set(target.id, { status: "APPROVED" });
      } else {
        // Ambiguous legacy reservation without queued peers -> fail conservatively.
        await tx.commandTarget.update({
          where: { id: target.id },
          data: {
            status: "FAILED",
            stderr: maskedUnknownStderr,
            exitCode: 255,
            finishedAt: now,
            outcomeUnknown: true,
          },
        });
        resolvedState.set(target.id, { status: "FAILED", exitCode: 255, outcomeUnknown: true });
        setHalt("EXECUTOR_LOST");
      }
    }

    // Check canary / stopOnFailure outcomes across reconciled targets.
    if (request.canaryFirst && freshTargets.length > 1) {
      const canary = freshTargets[0]!;
      const canaryState = resolvedState.get(canary.id);
      if (
        canaryState &&
        TERMINAL_TARGET_STATUSES.has(canaryState.status) &&
        !(canaryState.status === "COMPLETED" && canaryState.exitCode === 0 && !canaryState.outcomeUnknown)
      ) {
        setHalt("CANARY_FAILED");
      }
    }
    if (request.stopOnFailure) {
      for (const state of resolvedState.values()) {
        if (
          state.status === "FAILED" ||
          (state.status === "COMPLETED" && state.exitCode !== 0) ||
          (state.status === "CANCELLED" && !state.skipReason)
        ) {
          setHalt("TARGET_FAILED");
          break;
        }
      }
    }

    // Second pass: handle unreserved APPROVED / requeued targets.
    const remainingApprovedIds: string[] = [];
    for (const target of freshTargets) {
      const state = resolvedState.get(target.id);
      const isQueued =
        state?.status === "APPROVED" ||
        target.status === "APPROVED" ||
        target.status === "PENDING_APPROVAL";
      if (!isQueued) continue;

      if (isCancelling) {
        await tx.commandTarget.update({
          where: { id: target.id },
          data: { status: "CANCELLED", exitCode: 130, finishedAt: now, outcomeUnknown: false },
        });
        resolvedState.set(target.id, { status: "CANCELLED", exitCode: 130, outcomeUnknown: false });
      } else if (haltReason) {
        // Skipped by policy/halt: clean CANCELLED + skipReason, no startedAt/channel/exitCode/outcomeUnknown.
        await tx.commandTarget.update({
          where: { id: target.id },
          data: { status: "CANCELLED", skipReason: haltReason, finishedAt: now, outcomeUnknown: false },
        });
        resolvedState.set(target.id, { status: "CANCELLED", skipReason: haltReason, outcomeUnknown: false });
      } else {
        remainingApprovedIds.push(target.id);
        resolvedState.set(target.id, { status: "APPROVED" });
      }
    }

    // Safe continuation: enqueue one fresh-epoch job in the SAME recovery transaction.
    if (remainingApprovedIds.length > 0 && !isCancelling && !haltReason) {
      const summary = `Stale executor ${request.workerId ?? "unknown"} fenced at epoch ${nextEpoch}; resuming ${remainingApprovedIds.length} queued target(s).`;
      try {
        await enqueueCommandExecutionJob({ commandRequestId: request.id, executionEpoch: nextEpoch, summary }, tx);
        await tx.executionLog.create({ data: { commandRequestId: request.id, serverId: null, summary } });
        return { recovered: true, terminalized: false };
      } catch (error) {
        if (!(error instanceof CommandContentChangedError)) throw error;
        // Preserve reconciled outcomes. Only the never-dispatched remainder lost its authorization to run.
        await tx.commandTarget.updateMany({
          where: { commandRequestId: request.id, status: { in: ["APPROVED", "PENDING_APPROVAL"] } },
          data: { status: "FAILED", stderr: error.message, exitCode: 255, finishedAt: now },
        });
        for (const id of remainingApprovedIds) resolvedState.set(id, { status: "FAILED", exitCode: 255 });
      }
    }

    // Otherwise every target is now terminal: settle parent atomically.
    const allStates = [...resolvedState.values()];
    const allCompleted = allStates.length > 0 && allStates.every((state) => state.status === "COMPLETED");
    const hasFailureOrSkip =
      allStates.some((state) => state.status === "FAILED" || Boolean(state.skipReason)) ||
      Boolean(haltReason);
    const finalStatus: CommandRequestStatus = !hasFailureOrSkip && isCancelling ? "CANCELLED" : allCompleted ? "COMPLETED" : "FAILED";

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
        summary: `Stale RUNNING command recovered at epoch ${nextEpoch} (previous executor ${request.workerId ?? "unknown"}): settled as ${finalStatus}${haltReason ? ` (${haltReason})` : ""}.`,
      },
    });
    return { recovered: true, terminalized: true };
  });
}

// Bound the approved-claim fan-out so a 20-request sweep enqueues
// in chunks instead of one transaction at a time.
const RECOVER_QUEUED_CONCURRENCY = 5;

export async function recoverQueuedApprovedCommandRequests(limit = 20) {
  const queuedRequests = await prisma.commandRequest.findMany({
    where: { status: "APPROVED" },
    orderBy: { updatedAt: "asc" },
    select: { id: true },
    take: limit,
  });

  let enqueued = 0;
  for (let i = 0; i < queuedRequests.length; i += RECOVER_QUEUED_CONCURRENCY) {
    const chunk = queuedRequests.slice(i, i + RECOVER_QUEUED_CONCURRENCY);
    const outcomes = await Promise.all(
      chunk.map((request) =>
        enqueueApprovedCommandExecution(
          request.id,
          `Approved but not-yet-running command detected: maintenance worker ${COMMAND_WORKER_ID} has re-claimed it and placed it in the background SSH execution queue.`,
        ),
      ),
    );
    for (const claimed of outcomes) if (claimed) enqueued += 1;
  }

  return { enqueued };
}
