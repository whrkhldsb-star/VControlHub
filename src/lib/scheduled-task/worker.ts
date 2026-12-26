import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { prisma } from "@/lib/db";
import { createCommandRequest } from "@/lib/command/service";
import { commandRequestTitle } from "@/lib/command/schema";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { formatDateTime } from "@/lib/datetime/format";
import { isMissedRun, plannedRunGraceMs } from "@/lib/datetime/missed-run";
import { isPrismaInitializationError, prismaErrorCode } from "@/lib/errors/adapters";
import { AppError, BusinessError } from "@/lib/errors";
import { enqueueTickIfIdle } from "@/lib/job/active-job";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { createLogger } from "@/lib/logging";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";

import { lockScheduledTaskForDispatch, ScheduledTaskDispatchChangedError } from "./dispatch-guard";
import { reconcileScheduledTaskRuns, recordTaskDispatch, recordTaskRun } from "./service";
import { findInFlightScheduledRun, supersedePendingScheduledRequests } from "./supersede";

const logger = createLogger("scheduled-task-worker");

export const SCHEDULED_TASK_TICK_JOB_TYPE = "scheduled-task.tick";
const SCHEDULED_TASK_INTERVAL_MS = 60_000;
/** How long a claimed occurrence stays invisible before another worker may re-claim it. */
const SCHEDULED_TASK_CLAIM_LEASE_MS = 10 * 60_000;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:scheduled-task:${process.pid}`;

class PreviousRunActiveError extends Error {
  constructor(readonly commandRequestId: string) {
    super(`Previous scheduled command ${commandRequestId} is still active`);
  }
}

type DueTask = {
  id: string;
  name: string;
  command: string;
  reason: string | null;
  serverIds: string[];
  expectedOperatingSystem?: string | null;
  expectedEndpointFingerprints?: unknown;
  source?: string;
  createdById: string | null;
  nextRunAt: Date | null;
  updatedAt: Date;
  definitionVersion: number;
  claimedOccurrenceAt?: Date | null;
  approvalRequired: boolean;
  /** Propagate parent ScheduledTask.teamId so the spawned CommandRequest is not global (null = shared). */
  teamId: string | null;
};

/** A recovered or skipped occurrence already has its dispatch outcome. Only a new occurrence needs a claim. */
async function prepareDueTask(task: DueTask) {
  const expected = { definitionVersion: task.definitionVersion, updatedAt: task.updatedAt, approvalRequired: task.approvalRequired, nextRunAt: task.nextRunAt, claimedOccurrenceAt: task.claimedOccurrenceAt ?? null };
  const occurrence = task.claimedOccurrenceAt ?? task.nextRunAt;
  const idempotencyKey = `scheduled-task:${task.id}:${occurrence?.toISOString() ?? "manual"}`;
  // Recover the immutable receipt before considering the edited plan or its current author.
  if (task.claimedOccurrenceAt && task.nextRunAt) {
    const receipt = await prisma.commandRequest.findFirst({
      where: { idempotencyKey, teamId: task.teamId }, select: { id: true },
    });
    if (receipt) {
      await recordTaskDispatch(task.id, receipt.id, false, { occurrence, lease: task.nextRunAt, definitionVersion: task.definitionVersion })
        .catch(error => { throw new DispatchLinkError(receipt.id, error); });
      return true;
    }
  }
  if (occurrence && isMissedRun(occurrence, new Date())) {
    const time = formatDateTime(occurrence, "zh");
    await recordTaskRun(task.id, encodeStructuredMessage({ code: "backend.scheduled-task.missedRun", params: { time, minutes: plannedRunGraceMs() / 60_000 } }), "missed", expected, time);
    logger.warn("Scheduled task missed its run: the platform was not running", { taskId: task.id, taskName: task.name, occurrence: occurrence.toISOString() });
    return false;
  }
  if (task.serverIds.length === 0 || !task.createdById) {
    await recordTaskRun(task.id, encodeStructuredMessage({ code: "backend.scheduled-task.skippedMissingTargetOrCreator" }), "failed", expected);
    return false;
  }

  // Live authorization re-check before dispatch. The stored creator may have
  // been disabled, demoted (lost command:execute), or removed from the task's
  // team since the task was created; an unattended task
  // (approvalRequired=false) would otherwise keep auto-executing commands under
  // a revoked identity. The playbook worker performs the same recheck — both
  // background execution paths now share assertRequesterMayExecuteCommand.
  // Skip-and-record (leave the task ACTIVE) rather than dispatch; the state is
  // durable, so recordTaskRun advancing nextRunAt avoids a tight retry loop.
  // A task that needs approval only files a request here; it runs after someone approves it, and that
  // dispatch checks the creator again. Only an unattended task executes on the creator's own authority.
  const authz = await assertRequesterMayExecuteCommand(task.createdById, task.teamId, task.serverIds.length === 1 ? task.serverIds[0] : undefined, {
    // AI standing approval rechecks execute and self-review at insertion; a demotion can still file for review.
    requireExecutePermission: !task.approvalRequired && task.source !== "AI",
  });
  const session = authz.ok && task.serverIds.length > 1 ? await loadJobOwnerSession(task.createdById, task.teamId) : null;
  const reachable = task.serverIds.length === 1 || (session && await prisma.server.count({
    where: { AND: [serverTeamWhere(session, "connect"), { teamId: task.teamId, enabled: true, id: { in: task.serverIds } }] },
  }) === new Set(task.serverIds).size);
  if (!authz.ok || !reachable) {
    const reason = authz.ok ? encodeStructuredMessage({ code: "backend.stored.requester.targetUnavailable" }) : authz.reason;
    await recordTaskRun(
      task.id,
      encodeStructuredMessage({ code: "backend.scheduled-task.skippedRequesterNotAuthorized", params: { reason } }),
      "failed", expected,
    );
    logger.warn("Scheduled task skipped: requester no longer authorized", {
      taskId: task.id,
      taskName: task.name,
      reason: localizeStoredSentence(reason, "en"),
    });
    return false;
  }

  const { assertScheduledTaskOperatingSystem } = await import("./service");
  try {
    await assertScheduledTaskOperatingSystem(task);
  } catch (osError) {
    // The validator's business errors are positive identity/OS mismatches. A failed query proves nothing.
    if (!(osError instanceof BusinessError)) throw new ScheduledLookupError({ cause: osError });
    const reason = osError instanceof Error ? osError.message : "target OS mismatch";
    await recordTaskRun(
      task.id,
      encodeStructuredMessage({ code: "backend.scheduled-task.skippedTargetOsMismatch", params: { reason } }),
      "failed",
      expected,
    );
    logger.warn("Scheduled task skipped: target identity or operating system mismatch", {
      taskId: task.id,
      taskName: task.name,
      expectedOperatingSystem: task.expectedOperatingSystem ?? null,
      reason: localizeStoredSentence(reason, "en"),
    });
    return false;
  }

  return { expected, occurrence, idempotencyKey, createdById: task.createdById };
}

async function dispatchDueTask(task: DueTask, signal?: AbortSignal): Promise<boolean> {
  const prepared = await prepareDueTask(task);
  if (typeof prepared === "boolean") return prepared;
  const { expected, occurrence, idempotencyKey, createdById } = prepared;

  // The schedule's previous run is approved or still executing: this occurrence does not start a second copy
  // next to it (a late approval of an old request used to do exactly that). The occurrence is recorded as
  // skipped and the schedule moves on to its next time.
  async function skipWhileActive(commandRequestId: string, guard: typeof expected) {
    await recordTaskRun(
      task.id,
      encodeStructuredMessage({ code: "backend.scheduled-task.skippedPreviousRunActive", params: { id: commandRequestId } }),
      "skipped", guard,
    );
    logger.info("Scheduled task skipped: its previous run has not finished", {
      taskId: task.id,
      taskName: task.name,
      commandRequestId,
    });
    return false;
  }

  const inFlight = await findInFlightScheduledRun(task.id);
  if (inFlight) return skipWhileActive(inFlight.commandRequestId, expected);

  // The claim keeps the occurrence in claimedOccurrenceAt and turns nextRunAt
  // into a short lease. If this worker dies before recordTaskDispatch, the
  // row becomes due again when the lease expires and the next worker
  // dispatches the SAME occurrence: its idempotency key replays the command
  // already created (if any) instead of running it twice, and the run gets
  // recorded. (A 24 h sentinel used to replace nextRunAt here, which skipped
  // the task for a day and lost the original occurrence.)
  const claimLease = new Date(Date.now() + SCHEDULED_TASK_CLAIM_LEASE_MS);
  // The claim stamps its own revision. A save after it (approval switched on, command or targets
  // rewritten, paused, deleted) moves updatedAt, and the transaction that creates the command
  // checks it under a row lock before anything can run.
  const claimRevision = new Date(Math.max(Date.now(), task.updatedAt.getTime() + 1));
  signal?.throwIfAborted();
  const claim = await prisma.scheduledTask.updateMany({
    where: {
      id: task.id,
      status: "ACTIVE",
      ...expected,
    },
    data: { nextRunAt: claimLease, claimedOccurrenceAt: occurrence, updatedAt: claimRevision },
  });
  if (claim.count === 0) {
    // Another worker already claimed this row. Skip silently — the
    // winner will record its own run and recompute nextRunAt; we don't
    // want a noisy duplicate dispatch.
    logger.info(
      "Scheduled task already claimed by another worker, skipping duplicate dispatch",
      { taskId: task.id, taskName: task.name },
    );
    return false;
  }

  try {
    // System worker has no session: stamp teamId from the parent task so
    // listCommandRequests(teamWhere) does not treat the request as shared null-team.
    signal?.throwIfAborted();
    let linked = false;
    // Unapproved requests of earlier occurrences, expired by this one (at most one stays open per schedule).
    let superseded: string[] = [];
    const claim = { occurrence, lease: claimLease, definitionVersion: task.definitionVersion };
    const result = await createCommandRequest({
      title: commandRequestTitle("Scheduled task: ", task.name),
      command: task.command,
      reason: task.reason ?? `Triggered by scheduled task ${task.name}`,
      submissionMode: "user",
      requesterId: createdById,
      serverIds: task.serverIds,
      teamId: task.teamId,
      approvalRequired: task.approvalRequired,
      idempotencyKey,
    }, undefined, undefined, async (tx, requestId) => {
      await recordTaskDispatch(task.id, requestId, false, claim, tx);
      linked = true;
      // Same transaction as the new request: either both happen or neither, so the queue never holds two
      // waiting requests of one schedule, and never none because the old one expired without a successor.
      superseded = await supersedePendingScheduledRequests(tx, task.id, requestId);
      // Approval can win after the first check or while we expire the old request. After that CAS,
      // the predecessor is either no longer approvable or its winning approval is visible here.
      const active = await findInFlightScheduledRun(task.id, tx, requestId);
      if (active) throw new PreviousRunActiveError(active.commandRequestId);
    }, {
      origin: "SCHEDULED_TASK",
      // The approvers were told when the request this one replaces was filed; every occurrence telling them
      // again was the other half of the flood.
      skipPendingNotification: () => superseded.length > 0,
      // In the same transaction as the request, before it is written: the task row is locked and
      // must still be this claimed definition (else everything rolls back), and its live approval
      // setting decides whether the request waits for a reviewer.
      scheduledTaskGuard: (tx) => lockScheduledTaskForDispatch(tx, {
        taskId: task.id,
        occurrence,
        lease: claimLease,
        revision: claimRevision,
        definitionVersion: task.definitionVersion,
        command: task.command,
        serverIds: task.serverIds,
        approvalRequired: task.approvalRequired,
        createdById,
        teamId: task.teamId,
        expectedOperatingSystem: task.expectedOperatingSystem ?? null,
        expectedEndpointFingerprints: task.expectedEndpointFingerprints,
      }),
    });

    if (superseded.length > 0) {
      publishOperationTasksUpdated({ source: "command", teamId: task.teamId, ownerUserId: createdById });
      logger.info("Scheduled task occurrence superseded its unapproved predecessors", {
        taskId: task.id,
        commandRequestId: result.id,
        superseded,
      });
    }

    try {
      // An existing idempotent submission from an older worker may still need its link.
      if (!linked) await recordTaskDispatch(task.id, result.id, false, claim);
    } catch (error) {
      // The request exists; only its link failed. Not an execution failure
      // (that disabled a ONCE task and lost the request's result): the claim
      // is handed back below, and the next tick replays this occurrence,
      // which returns the same request (idempotency key) and links it.
      throw new DispatchLinkError(result.id, error);
    }
    return true;
  } catch (error) {
    if (error instanceof PreviousRunActiveError) {
      // The new command and its link rolled back. Advance only the claim we still hold.
      return skipWhileActive(error.commandRequestId, {
        ...expected, nextRunAt: claimLease, claimedOccurrenceAt: occurrence, updatedAt: claimRevision,
      });
    }
    // We claimed the row (so no one else will dispatch it this tick),
    // but createCommandRequest still failed. Roll our claim back so a
    // future tick or operator can retry, and let the outer dispatch
    // loop log the failure via recordTaskRun("执行失败: ...").
    // A task changed under the claim is not a failure: its request was rolled
    // back with the transaction, and the handed-back occurrence is dispatched
    // from the saved definition (authorized again) on the next tick, unless the
    // edit paused, rescheduled or deleted it.
    const changed = error instanceof ScheduledTaskDispatchChangedError;
    const detail = { taskId: task.id, error: localizeStoredSentence(error instanceof Error ? error.message : String(error), "en") };
    if (changed) logger.info("Scheduled task changed after its occurrence was claimed; nothing was dispatched", detail);
    else logger.error("Scheduled task CAS claimed but createCommandRequest failed; rolling claim back", detail);
    try {
      // Hand back only our own claim: an edit saved meanwhile set the
      // schedule the user wants, and restoring the old occurrence undid it.
      await prisma.scheduledTask.updateMany({
        where: { id: task.id, nextRunAt: claimLease, claimedOccurrenceAt: occurrence },
        data: { nextRunAt: occurrence, claimedOccurrenceAt: error instanceof DispatchLinkError ? occurrence : null },
      });
    } catch (rollbackError) {
      logger.error(
        "Failed to roll back the scheduled-task CAS claim after dispatch error",
        {
          taskId: task.id,
          error:
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError),
        },
      );
    }
    if (changed) return false;
    throw error;
  }
}

/**
 * A failure that says nothing about the task itself: the database or the network was briefly unavailable.
 * Refusals (a disabled server, a missing permission, invalid input) are AppErrors and stay the task's outcome.
 */
export function isTransientDispatchError(error: unknown): boolean {
  if (error instanceof ScheduledLookupError) return true;
  if (error instanceof AppError) return false;
  const code = prismaErrorCode(error);
  // P1xxx: cannot reach / authenticate to the database; P2024: pool timeout; P2034: transaction conflict.
  if (code?.startsWith("P1") || code === "P2024" || code === "P2034" || isPrismaInitializationError(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE)\b|Can't reach database server|Connection terminated/i.test(message);
}

/** The command request was created but linking it to its task failed. */
class ScheduledLookupError extends Error {
  constructor(options: ErrorOptions) { super("Scheduled target lookup failed", options); }
}

export class DispatchLinkError extends Error {
  constructor(readonly commandRequestId: string, cause: unknown) {
    super(`Command request ${commandRequestId} created but not linked: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "DispatchLinkError";
  }
}

export async function dispatchDueScheduledTasks(reason: string, signal?: AbortSignal) {
  const dueTasks = await prisma.scheduledTask.findMany({
    where: {
      status: "ACTIVE",
      nextRunAt: { not: null, lte: new Date() },
    },
    take: 500, // P2: 单 tick due 任务数,>500 即异常
  });

  // New-B (2026-06-15): only count tasks that actually went through
  // createCommandRequest (CAS won + downstream succeeded). Skipped tasks
  // (no servers / no creator / CAS lost / downstream error) don't add
  // to this counter so the durable job's `dispatched` value reflects
  // real work, not the size of the observed due-list.
  let dispatchedCount = 0;

  for (const task of dueTasks) {
    signal?.throwIfAborted();
    try {
      const dispatched = await dispatchDueTask(task, signal);
      if (dispatched) {
        dispatchedCount += 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      signal?.throwIfAborted();
      logger.error("Scheduled task execution failed", { reason, taskId: task.id, error: localizeStoredSentence(message, "en") });
      if (error instanceof DispatchLinkError) continue;
      // The claim was handed back, so the next tick replays this occurrence under the same idempotency key.
      // Recording a failure here advanced nextRunAt and disabled a ONCE task for good over a database blip.
      if (isTransientDispatchError(error)) continue;
      try {
        await recordTaskRun(task.id, encodeStructuredMessage({ code: "backend.stored.executionFailed", params: { message } }), "failed", {
          definitionVersion: task.definitionVersion,
          nextRunAt: task.claimedOccurrenceAt ?? task.nextRunAt, claimedOccurrenceAt: null,
        });
      } catch (recordError) {
        logger.error("Failed to record scheduled task run after failure", {
          reason,
          taskId: task.id,
          error: recordError instanceof Error ? recordError.message : String(recordError),
        });
      }
    }
  }

  return { dispatched: dispatchedCount };
}

const worker = defineJob({
  type: SCHEDULED_TASK_TICK_JOB_TYPE,
  workerId: WORKER_ID,
  globalKey: "__vcontrolhubScheduledTaskWorker",
  intervalMs: SCHEDULED_TASK_INTERVAL_MS,
  leaseMs: computeLeaseMs("scheduled-task"),
  retryAfterMs: SCHEDULED_TASK_INTERVAL_MS,
  keepLatest: 50,
  progress: encodeStructuredMessage({ code: "backend.stored.progress.scheduledTasks" }),
  beforePoll: reason => enqueueTickIfIdle({
    type: SCHEDULED_TASK_TICK_JOB_TYPE,
    lockNamespace: "scheduled-task-enqueue",
    title: "Scheduled task dispatch tick",
    priority: -5,
    maxAttempts: 3,
  }, reason),
  async run({ reason, signal }) {
    const { reconciled } = await reconcileScheduledTaskRuns(undefined, signal);
    signal.throwIfAborted();
    const dispatch = await dispatchDueScheduledTasks(reason, signal);
    return { result: { ...dispatch, reconciled } };
  },
  afterFailure(job, error, reason) {
    logger.error("Scheduled task tick job failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping scheduled task tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("scheduled-task durable job worker started", { intervalMs, workerId: WORKER_ID });
  },
});

export async function startScheduledTaskWorker() {
  return (await worker.startWorker()).state;
}

export const stopScheduledTaskWorkerForTests = worker.stop;
