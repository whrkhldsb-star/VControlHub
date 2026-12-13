import { prisma } from "@/lib/db";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { COMMAND_EXECUTION_JOB_TYPE } from "./execution-queue";
import { reportCommandOutcome } from "./outcome-hooks";
import { maskOutputAtRestFor } from "./output-masker-settings";
import { t } from "@/lib/i18n/service-translations";
import {
  COMMAND_WORKER_ID,
  enqueueApprovedCommandExecution,
  getCommandRuntimeConfigValues,
} from "./service-execution";
import { recoverWithFreshEpoch, stillStale, type RecoveryResult, type StaleRequest } from "./staged-recovery";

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
          await reportCommandOutcome(request.id);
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

/** All targets are already terminal while the parent stayed RUNNING/CANCELLING: archive it by their outcome. */
async function archiveSettledRequest(request: StaleRequest, targetStatuses: string[]): Promise<RecoveryResult> {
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

/**
 * Legacy/conservative path: parent-first CAS, mark ambiguous RUNNING targets
 * FAILED + outcomeUnknown=true so nothing is ever blindly redispatched.
 */
async function failStaleRequest(request: StaleRequest, now: Date, maskedStderr: string): Promise<RecoveryResult> {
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

async function recoverOne(
  request: StaleRequest,
  now: Date,
): Promise<RecoveryResult> {
  const targetStatuses = request.targets.map((target) => target.status);
  const hasRunningOrQueuedTarget = targetStatuses.some((status) =>
    ["RUNNING", "CANCELLING", "APPROVED", "PENDING_APPROVAL"].includes(status),
  );

  // Archive path: all targets are already terminal while the parent stayed RUNNING/CANCELLING.
  if (!hasRunningOrQueuedTarget) return archiveSettledRequest(request, targetStatuses);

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

  const unknownStderr = staleUnknownStderr();
  const maskedStderr = (await maskOutputAtRestFor({ stdout: null, stderr: unknownStderr })).stderr ?? unknownStderr;
  if (!useStagedRecovery) return failStaleRequest(request, now, maskedStderr);
  return recoverWithFreshEpoch(request, now, maskedStderr, hasQueuedApproved);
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
