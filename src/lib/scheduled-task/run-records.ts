import type { CommandRequestStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { createLogger } from "@/lib/logging";
import { notifyScheduledTaskTrouble } from "@/lib/notification/service";
import { ScheduledTaskDispatchChangedError } from "./dispatch-guard";
import { computeNextRun } from "./schedule";

const taskLogger = createLogger("scheduled-task");

const TROUBLED_TASK = { name: true, scheduleType: true, createdById: true, teamId: true, consecutiveFailures: true, nextRunAt: true } as const;
type TroubledTask = Prisma.ScheduledTaskGetPayload<{ select: typeof TROUBLED_TASK }>;

/** In the background: a notice that cannot be written must not undo what is recorded. */
function tell(task: TroubledTask, notice: Parameters<typeof notifyScheduledTaskTrouble>[1]) {
  notifyScheduledTaskTrouble(task, notice).catch((error) => taskLogger.warn("notice about a scheduled task failed", { error: error instanceof Error ? error.message : String(error) }));
}

/** At the second failure in a row, then at the fourth, the eighth and so on. A one-time task has no second. */
function tellOfFailure(task: TroubledTask, reason: string) {
  const count = task.consecutiveFailures, error = limitStoredMessage(reason, 200);
  if (task.scheduleType === "ONCE") tell(task, { code: "taskFailedOnce", params: { task: task.name, error } });
  else if (count >= 2 && (count & (count - 1)) === 0) tell(task, { code: "taskConsecutiveFailed", params: { task: task.name, count, error } });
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
        lastResult: encodeStructuredMessage({
          code: manual ? "backend.scheduled-task.manualRetryDispatched" : "backend.scheduled-task.dispatched", params: { id: commandRequestId },
        }),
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

const WITH_REQUEST_STATUS = { commandRequest: { select: { status: true } } } as const;
type DispatchedRun = Prisma.ScheduledTaskRunGetPayload<{ include: typeof WITH_REQUEST_STATUS }>;

/** The run takes its request's end, and the task its summary; only the first of several calls writes. */
async function recordRunOutcome(run: DispatchedRun): Promise<boolean> {
  const status = run.commandRequest.status;
  if (!TERMINAL_COMMAND_STATUSES.has(status)) return false;
  const result = status === "COMPLETED"
    ? encodeStructuredMessage({ code: "backend.stored.commandRequestCompleted", params: { id: run.commandRequestId } })
    : encodeStructuredMessage({
      code: "backend.stored.commandRequestEnded",
      params: { id: run.commandRequestId, status: encodeStructuredMessage({ code: `backend.stored.commandStatus.${status}` }) },
    });
  const completedAt = new Date();
  // The run's outcome and the task's summary commit together: written
  // one after the other, a failed summary left the run finished and out
  // of the DISPATCHED scan for good, the task saying "awaiting result".
  let recorded: TroubledTask | null;
  try {
    recorded = await prisma.$transaction(async (tx) => {
      const won = await tx.scheduledTaskRun.updateMany({
        where: { id: run.id, status: "DISPATCHED" },
        data: { status, result, completedAt },
      });
      if (won.count === 0) return null;
      await tx.scheduledTask.updateMany({
        where: {
          id: run.scheduledTaskId,
          OR: [{ lastRunAt: null }, { lastRunAt: { lte: run.dispatchedAt } }],
        },
        data: { lastResult: result },
      });
      // Refused or called off by a person: neither a failure nor a success of the task.
      return tx.scheduledTask.update({
        where: { id: run.scheduledTaskId },
        data: status === "FAILED" ? { consecutiveFailures: { increment: 1 } } : status === "COMPLETED" ? { consecutiveFailures: 0 } : {},
        select: TROUBLED_TASK,
      });
    });
  } catch (error) {
    // Rolled back: the run stays DISPATCHED and the next pass retries it.
    taskLogger.warn("scheduled run outcome could not be recorded; retrying next pass", {
      runId: run.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  if (!recorded) return false;
  if (status === "FAILED") tellOfFailure(recorded, result);
  return true;
}

/** When its request ends. The reconcile pass of the scheduler's tick catches up on a run a stopped process missed. */
export async function recordScheduledRunOutcome(commandRequestId: string) {
  const run = await prisma.scheduledTaskRun.findFirst({ where: { commandRequestId, status: "DISPATCHED" }, include: WITH_REQUEST_STATUS });
  if (run) await recordRunOutcome(run);
}

export async function reconcileScheduledTaskRuns(limit = 500, signal?: AbortSignal) {
  // Only runs whose request has finished: reading the oldest DISPATCHED
  // first let 500 requests waiting for approval hide every finished one.
  const pendingRuns = await prisma.scheduledTaskRun.findMany({
    where: { status: "DISPATCHED", commandRequest: { status: { in: [...TERMINAL_COMMAND_STATUSES] as CommandRequestStatus[] } } },
    orderBy: { dispatchedAt: "asc" },
    take: limit,
    include: WITH_REQUEST_STATUS,
  });
  let reconciled = 0;
  for (const run of pendingRuns) {
    signal?.throwIfAborted();
    if (await recordRunOutcome(run)) reconciled += 1;
  }
  return { inspected: pendingRuns.length, reconciled };
}

/** Nobody has to be told of a missed run when the next one is this near. */
const NEXT_RUN_IS_NEAR_MS = 60 * 60_000;

/**
 * What became of an occurrence for which no command was created. `failed`: the task could not do its work, whatever the
 * reason. `missed`: its time passed while the platform was down. `skipped`: nothing is wrong, the run before goes on.
 * The text beside it is for people and is never parsed.
 */
export type ScheduledTaskRunOutcome = "failed" | "missed" | "skipped";

export async function recordTaskRun(
  id: string,
  result: string,
  outcome: ScheduledTaskRunOutcome,
  expected: { nextRunAt: Date | null; claimedOccurrenceAt: Date | null; definitionVersion?: number },
  missedAt = "",
) {
  const schedule = await prisma.scheduledTask.findUnique({ where: { id }, select: { cronExpression: true, scheduleType: true } });
  if (!schedule) return;
  const once = schedule.scheduleType === "ONCE";
  const { count } = await prisma.scheduledTask.updateMany({
    where: { id, status: "ACTIVE", ...expected },
    data: {
      lastResult: limitStoredMessage(result),
      ...(outcome !== "missed" && { lastRunAt: new Date(), runCount: { increment: 1 } }),
      ...(outcome === "failed" && { consecutiveFailures: { increment: 1 } }),
      claimedOccurrenceAt: null,
      nextRunAt: once ? null : computeNextRun(schedule.cronExpression),
      ...(once && { status: "DISABLED" as const }),
    },
  });
  if (count === 0 || outcome === "skipped") return;
  const task = await prisma.scheduledTask.findUnique({ where: { id }, select: TROUBLED_TASK });
  if (!task) return;
  if (outcome === "failed") tellOfFailure(task, result);
  else if (!task.nextRunAt || task.nextRunAt.getTime() - Date.now() > NEXT_RUN_IS_NEAR_MS) tell(task, { code: "taskMissed", params: { task: task.name, time: missedAt } });
}
