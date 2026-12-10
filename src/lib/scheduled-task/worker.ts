import { JobStatus } from "@prisma/client";

import { prisma } from "@/lib/db";
import { createCommandRequest } from "@/lib/command/service";
import { commandRequestTitle } from "@/lib/command/schema";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { loadJobOwnerSession } from "@/lib/api-token/authorization";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { AppError, BusinessError } from "@/lib/errors";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import {
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  heartbeatJob,
  pruneCompletedJobsByType,
} from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { t } from "@/lib/i18n/service-translations";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";

import { publishOperationTasksUpdated } from "@/lib/ws/operation-task-events";

import { lockScheduledTaskForDispatch, ScheduledTaskDispatchChangedError } from "./dispatch-guard";
import { reconcileScheduledTaskRuns, recordTaskDispatch, recordTaskRun } from "./service";
import { findInFlightScheduledRun, supersedePendingScheduledRequests } from "./supersede";

const logger = createLogger("scheduled-task-worker");

// TR-001 (T10): scheduled-task worker migrated to the durable jobs table so
// the actual dispatch work survives process restarts and can be observed via
// the same JobStatus / heartbeat / failJob paths as the other durable workers
// (alert-worker, quick-service-job-worker, backup-job-worker, sftp-sync-job).
export const SCHEDULED_TASK_TICK_JOB_TYPE = "scheduled-task.tick";

const SCHEDULED_TASK_INTERVAL_MS = 60_000;
/** How long a claimed occurrence stays invisible before another worker may re-claim it. */
const SCHEDULED_TASK_CLAIM_LEASE_MS = 10 * 60_000;
// TR-002 R2: 跨 worker lease 公式统一。computeLeaseMs 默认返 preset (= SCHEDULED_TASK_LEASE_MS 等同原值)。
const SCHEDULED_TASK_LEASE_MS = computeLeaseMs("scheduled-task");
const SCHEDULED_TASK_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:scheduled-task:${process.pid}`;
// Keep only a small diagnostic window; successful minute ticks are not business records.
const SCHEDULED_TASK_TICK_KEEP_LATEST = 50;

const scheduledTaskWorker = createSingletonIntervalWorker({
  globalKey: "__vcontrolhubScheduledTaskWorker",
  resolveIntervalMs: () => SCHEDULED_TASK_INTERVAL_MS,
  tick: (_state, reason) => {
    void runScheduledTaskTickJobWorkerOnce(reason).catch((error) => {
      logger.error("Scheduled task worker tick failed", {
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  },
  onStarted: (_state, intervalMs) => {
    logger.info("scheduled-task durable job worker started", { intervalMs, workerId: SCHEDULED_TASK_WORKER_ID });
  },
});

function getWorkerState() {
  return scheduledTaskWorker.getState();
}

async function hasActiveScheduledTaskTickJob() {
  const existing = await prisma.job.findFirst({
    where: {
      type: SCHEDULED_TASK_TICK_JOB_TYPE,
      status: { in: [JobStatus.PENDING, JobStatus.RUNNING] },
    },
    select: { id: true },
  });
  return Boolean(existing);
}

async function enqueueScheduledTaskTickJob(reason: string) {
  // A regular transaction does not serialize two concurrent "no rows"
  // reads under READ COMMITTED. A non-blocking PostgreSQL advisory lock
  // makes the check-and-enqueue sequence genuinely single-flight.
  const release = await tryAcquireAdvisoryLock("scheduled-task-enqueue", "global");
  if (!release) return null;
  try {
    if (await hasActiveScheduledTaskTickJob()) return null;
    return await enqueueJob({
        type: SCHEDULED_TASK_TICK_JOB_TYPE,
        title: "Scheduled task dispatch tick",
        payload: { reason, requestedAt: new Date().toISOString() },
        priority: -5,
        maxAttempts: 3,
      });
  } finally {
    await release();
  }
}

async function dispatchDueTask(task: {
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
}, signal?: AbortSignal): Promise<boolean> {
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
  if (task.serverIds.length === 0 || !task.createdById) {
    await recordTaskRun(task.id, t("backend.scheduled-task.skippedMissingTargetOrCreator"), "skipped", expected);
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
    const reason = authz.ok ? "command target is disabled or no longer accessible to the requester" : authz.reason;
    await recordTaskRun(
      task.id,
      t("backend.scheduled-task.skippedRequesterNotAuthorized", { reason }),
      "skipped", expected,
    );
    logger.warn("Scheduled task skipped: requester no longer authorized", {
      taskId: task.id,
      taskName: task.name,
      reason,
    });
    return false;
  }

  {
    const { assertScheduledTaskOperatingSystem } = await import("./service");
    try {
      await assertScheduledTaskOperatingSystem(task);
    } catch (osError) {
      // The validator's business errors are positive identity/OS mismatches. A failed query proves nothing.
      if (!(osError instanceof BusinessError)) throw new ScheduledLookupError({ cause: osError });
      const reason = osError instanceof Error ? osError.message : "target OS mismatch";
      await recordTaskRun(
        task.id,
        t("backend.scheduled-task.skippedTargetOsMismatch", { reason }),
        "skipped",
        expected,
      );
      logger.warn("Scheduled task skipped: target identity or operating system mismatch", {
        taskId: task.id,
        taskName: task.name,
        expectedOperatingSystem: task.expectedOperatingSystem ?? null,
        reason,
      });
      return false;
    }
  }

  // The schedule's previous run is approved or still executing: this occurrence does not start a second copy
  // next to it (a late approval of an old request used to do exactly that). The occurrence is recorded as
  // skipped and the schedule moves on to its next time.
  const inFlight = await findInFlightScheduledRun(task.id);
  if (inFlight) {
    await recordTaskRun(
      task.id,
      t("backend.scheduled-task.skippedPreviousRunActive", { id: inFlight.commandRequestId }),
      "skipped", expected,
    );
    logger.info("Scheduled task skipped: its previous run has not finished", {
      taskId: task.id,
      taskName: task.name,
      commandRequestId: inFlight.commandRequestId,
    });
    return false;
  }

  // New-B (2026-06-15): row-level CAS so two workers that both observed
  // the same `dueTasks` list (via findMany) cannot both call
  // createCommandRequest for the same ScheduledTask. We race an
  // updateMany with the original `nextRunAt` pinned — the loser sees
  // count === 0 and bails.
  //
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
    const createdById = task.createdById;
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
    }, {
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
    // We claimed the row (so no one else will dispatch it this tick),
    // but createCommandRequest still failed. Roll our claim back so a
    // future tick or operator can retry, and let the outer dispatch
    // loop log the failure via recordTaskRun("执行失败: ...").
    // A task changed under the claim is not a failure: its request was rolled
    // back with the transaction, and the handed-back occurrence is dispatched
    // from the saved definition (authorized again) on the next tick, unless the
    // edit paused, rescheduled or deleted it.
    const changed = error instanceof ScheduledTaskDispatchChangedError;
    const detail = { taskId: task.id, error: error instanceof Error ? error.message : String(error) };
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
  const code = (error as { code?: unknown } | null)?.code;
  // P1xxx: cannot reach / authenticate to the database; P2024: pool timeout; P2034: transaction conflict.
  if (typeof code === "string" && (/^P1\d{3}$/.test(code) || code === "P2024" || code === "P2034")) return true;
  if ((error as { name?: unknown } | null)?.name === "PrismaClientInitializationError") return true;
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
      logger.error("Scheduled task execution failed", { reason, taskId: task.id, error: message });
      if (error instanceof DispatchLinkError) continue;
      // The claim was handed back, so the next tick replays this occurrence under the same idempotency key.
      // Recording a failure here advanced nextRunAt and disabled a ONCE task for good over a database blip.
      if (isTransientDispatchError(error)) continue;
      try {
        // Structured "failed" outcome — the prefix on this string is display
        // copy only; failure detection must never parse it (see recordTaskRun).
        await recordTaskRun(task.id, `Execution failed: ${message}`, "failed", {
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

export async function runScheduledTaskTickJobWorkerOnce(reason = "manual") {
  const state = getWorkerState();
  if (state.running) {
    logger.warn("Skipping scheduled task tick because a previous tick is still running", { reason });
    return false;
  }

  state.running = true;
  try {
    await enqueueScheduledTaskTickJob(reason);
    const job = await claimNextJob({
      workerId: SCHEDULED_TASK_WORKER_ID,
      types: [SCHEDULED_TASK_TICK_JOB_TYPE],
      leaseMs: SCHEDULED_TASK_LEASE_MS,
    });
    if (!job) return false;

    try {
      const renew = () => heartbeatJob(job.id, SCHEDULED_TASK_WORKER_ID, {
        attempts: job.attempts, leaseMs: SCHEDULED_TASK_LEASE_MS, progress: "Dispatching due scheduled tasks",
      });
      if (!(await renew()).count) return true;
      const result = await runWithLeaseHeartbeat({
        jobId: job.id, leaseMs: SCHEDULED_TASK_LEASE_MS, heartbeat: renew,
        run: async signal => {
          const reconciliation = await reconcileScheduledTaskRuns(undefined, signal);
          return { ...(await dispatchDueScheduledTasks(reason, signal)), reconciled: reconciliation.reconciled };
        },
      });
      const completed = await completeJob(job.id, SCHEDULED_TASK_WORKER_ID, result, job.attempts);
      if (!completed.count) return true;
      try {
        await pruneCompletedJobsByType({
          type: SCHEDULED_TASK_TICK_JOB_TYPE,
          keepLatest: SCHEDULED_TASK_TICK_KEEP_LATEST,
        });
      } catch (pruneError) {
        logger.warn("Failed to prune scheduled-task.tick jobs", {
          error: pruneError instanceof Error ? pruneError.message : String(pruneError),
        });
      }
      return true;
    } catch (error) {
      if (error instanceof LeaseLostError) return true;
      const message = error instanceof Error ? error.message : String(error);
      await failJob(job.id, SCHEDULED_TASK_WORKER_ID, message.slice(0, 2000), { attempts: job.attempts, retryAfterMs: 60_000 });
      logger.error("Scheduled task tick job failed", { reason, jobId: job.id, error: message });
      return true;
    }
  } catch (error) {
    logger.error("Scheduled task tick failed", {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  } finally {
    state.running = false;
  }
}

export async function startScheduledTaskWorker() {
  return (await scheduledTaskWorker.start()).state;
}

export function stopScheduledTaskWorkerForTests() {
  scheduledTaskWorker.stopForTests();
}
