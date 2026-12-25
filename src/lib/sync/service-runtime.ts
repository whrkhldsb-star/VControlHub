/**
 * Sync service — execution layer.
 *
 * Orchestrates an `executeSyncJob` call: fetches the job, builds SSH
 * transports, runs rsync (or tar fallback when rsync is missing),
 * parses the output, and writes the result to `syncLog` + `syncJob`.
 *
 * Pure command building lives in `./service-commands`, the run's one-time
 * target key in `./one-time-key`, credential decryption in
 * `./service-credentials`, prisma CRUD in `./service-crud`. Which of the two
 * ways the source logs in to the target ("credential" or "one-time-key") is
 * chosen per target server, see `./target-auth`.
 */

import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { formatBytes } from "@/lib/format/bytes";
import { t } from "@/lib/i18n/service-translations";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { logError } from "@/lib/logging";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { formatBidirectionalResult, isBidirectionalSyncType, mergeSyncStats } from "./bidirectional";
import { SYNC_CANCELLED_RESULT, SYNC_CANCEL_POLL_MS, SyncCancelledError } from "./cancel";
import { SyncEndpointError } from "./endpoint-failure";
import { cleanupEndpoint, encodeSyncRun, type SyncRunReceipt } from "./run-receipt";
import { endpointIdentity, type MirrorConsent } from "./runtime-preflight";
import { CLEANUP_PREFIX, STALE_SYNC_RUNNING_MS } from "./runtime-recovery";
import { runSyncLegs } from "./runtime-legs";
import { assertExistingSyncJobReach, getSyncJob, getSyncJobForExecution } from "./service-crud";

export { assertSyncRemoteSucceeded, parseRsyncOutput } from "./remote-result";
export { previewSyncRun } from "./runtime-preflight";
export { reclaimStaleRunningSyncJobs } from "./runtime-recovery";

const SYNC_HEARTBEAT_MS = 5 * 60 * 1000;

/** Another process reclaimed the job, or it is no longer RUNNING under this run. */
class SyncRunLostError extends LeaseLostError {
  constructor(jobId: string) {
    super(jobId);
    this.message = "Sync run no longer owns this job";
  }
}

/** A delayed cancellation acknowledgement must never stop a newer run of the same job. */
const activeSyncCancels = new Map<string, AbortController>();

export type ExecuteSyncJobResult = {
  ok: boolean;
  status: "IDLE" | "ERROR" | "RUNNING";
  lastSyncResult: string | null;
  errorMessage?: string;
  /** What ended a failed run, for a caller that answers a person with it. */
  failure?: unknown;
};

/**
 * Run a sync job once. Always persists COMPLETED/FAILED on SyncLog and
 * IDLE/ERROR on SyncJob. Returns a structured result so HTTP callers can
 * surface failures instead of always returning success:true after a
 * swallowed catch.
 */
export async function claimSyncJob(
  jobId: string,
  options?: {
    mirrorConsent?: MirrorConsent;
    onClaimed?: () => void | Promise<void>;
    expectedOccurrence?: { updatedAt: Date; schedule: string | null; lastSyncAt: Date | null };
    /** Who runs it now (a manual run); a scheduled run acts as the job's creator. */
    actor?: SessionPayload;
  },
) {
  const job = await getSyncJobForExecution(jobId);
  if (!job) throw new NotFoundError(t("backend.sync.syncJobNotFound"));

  // A platform administrator viewing all customers runs a customer's job inside that customer:
  // both servers must still belong to it (a server moved to another customer is refused).
  const manualActor = options?.actor && job.teamId && seesAllCustomers(options.actor)
    ? { ...options.actor, currentTeamId: job.teamId }
    : options?.actor;

  const runId = randomUUID();
  const endpointsAtClaim = endpointIdentity(job);
  const leaseId = `${runId}~${endpointsAtClaim}`;
  const receipt: SyncRunReceipt = {
    scope: { sourceServerId: job.sourceServerId, sourcePath: job.sourcePath, targetServerId: job.targetServerId, targetPath: job.targetPath },
    cleanup: [cleanupEndpoint(job.sourceServer), cleanupEndpoint(job.targetServer)],
  };
  const owner = { id: jobId, status: "RUNNING" as const, activeRunId: leaseId };
  await prisma.$transaction(async (tx) => {
    const destinations = isBidirectionalSyncType(job.syncType)
      ? [...new Set([job.sourceServerId, job.targetServerId])].sort() : [job.targetServerId];
    for (const id of destinations) await lockForTransaction(tx, "sync-destination", id);
    const busy = await tx.syncJob.findFirst({
      where: { status: "RUNNING", OR: [
        { targetServerId: { in: destinations } },
        { sourceServerId: { in: destinations }, syncType: { equals: "BIDIRECTIONAL", mode: "insensitive" } },
      ] },
      select: { id: true },
    });
    if (busy) throw new ConflictError(t(busy.id === jobId ? "backend.sync.alreadyRunning" : "backend.sync.destinationBusy"));
    const claimed = await tx.syncJob.updateMany({
      where: { id: jobId, updatedAt: job.updatedAt, ...options?.expectedOccurrence, status: { in: ["IDLE", "ERROR"] } },
      // A stop request is addressed to one run: none is carried into this one, however the last one ended.
      data: { status: "RUNNING", activeRunId: leaseId, cancelRequestedAt: null },
    });
    if (!claimed.count) {
      const now = await tx.syncJob.findUnique({ where: { id: jobId }, select: { status: true } });
      throw new ConflictError(t(now?.status === "RUNNING" ? "backend.sync.alreadyRunning" : "backend.sync.changedMeanwhile"));
    }
    await tx.syncLog.create({ data: { id: leaseId, syncJobId: jobId, status: "RUNNING", errorMessage: encodeSyncRun(receipt) } });
  });
  const emitSyncInvalidation = () => {
    publishOperationTasksUpdated({
      source: "sync",
      teamId: job.teamId ?? null,
      ownerUserId: job.createdBy ?? null,
      sourceServerId: job.sourceServerId,
      targetServerId: job.targetServerId,
      sourcePath: job.sourcePath,
      targetPath: job.targetPath,
    });
  };
  emitSyncInvalidation();
  // Settles once the transfer itself starts: everything before it is the run's preparation.
  const started = Promise.withResolvers<void>();
  return {
    runId: leaseId, started: started.promise,
    execute: () => executeClaimedSyncJob({ job, jobId, runId, owner, receipt, manualActor, mirrorConsent: options?.mirrorConsent,
      emitSyncInvalidation, onClaimed: options?.onClaimed, onTransferStart: () => started.resolve() }),
  };
}

type SyncRun = {
  mirrorConsent?: MirrorConsent;
  job: NonNullable<Awaited<ReturnType<typeof getSyncJobForExecution>>>; jobId: string; runId: string;
  owner: { id: string; status: "RUNNING"; activeRunId: string }; receipt: SyncRunReceipt; manualActor?: SessionPayload;
  emitSyncInvalidation: () => void; onClaimed?: () => void | Promise<void>; onTransferStart?: () => void;
};

function monitorRun({ jobId, owner }: SyncRun) {
  const controller = new AbortController();
  // A person's request to stop. Kept apart from `controller`, which ends everything when the run
  // lost its job: a cancelled run still removes its keys and leases from both servers.
  const cancel = new AbortController();
  activeSyncCancels.set(owner.activeRunId, cancel);
  // The lease is the job row's `updatedAt`, which recovery reclaims once it is older than STALE_SYNC_RUNNING_MS.
  const renew = async () => {
    if (!(await prisma.syncJob.updateMany({ where: owner, data: { updatedAt: new Date() } })).count) throw new SyncRunLostError(jobId);
  };
  // Checked by the transfer before each step it cannot take back.
  const refresh = async () => {
    controller.signal.throwIfAborted();
    cancel.signal.throwIfAborted();
    await renew();
  };
  // A lost, failed or expired renewal ends the run unless a person already asked it to stop.
  const runDone = Promise.withResolvers<void>();
  const heartbeat = runWithLeaseHeartbeat({
    jobId,
    leaseMs: STALE_SYNC_RUNNING_MS,
    intervalMs: SYNC_HEARTBEAT_MS,
    heartbeat: renew,
    onHeartbeatFailure: (error) => { if (!cancel.signal.aborted) controller.abort(error); },
    run: () => runDone.promise,
  }).catch((error: unknown) => { if (!cancel.signal.aborted && !controller.signal.aborted) controller.abort(error); });
  // The request may have reached another process: it leaves a mark on the job row.
  const cancelPoll = setInterval(() => {
    void prisma.syncJob.findFirst({ where: owner, select: { cancelRequestedAt: true } }).then(row => {
      if (row?.cancelRequestedAt) cancel.abort(new SyncCancelledError());
    }).catch(() => undefined);
  }, SYNC_CANCEL_POLL_MS);
  cancelPoll.unref?.();
  async function stop() {
    runDone.resolve();
    await heartbeat;
    clearInterval(cancelPoll);
    if (activeSyncCancels.get(owner.activeRunId) === cancel) activeSyncCancels.delete(owner.activeRunId);
  }
  return { signal: controller.signal, cancelSignal: cancel.signal, refresh, stop };
}

function createRunSettlement({ owner, receipt, emitSyncInvalidation }: SyncRun) {
  const leaseId = owner.activeRunId;

  let cleanupPending = false;
  const onCleanupPending = () => { cleanupPending = true; };
  const finish = async (status: "IDLE" | "ERROR", lastSyncResult: string, log: Prisma.SyncLogUpdateInput, lastSyncAt?: Date) => {
    const updated = await prisma.$transaction(async (tx) => {
      const changed = await tx.syncJob.updateMany({
        where: owner,
        data: cleanupPending
          ? { status: "RUNNING", activeRunId: CLEANUP_PREFIX + leaseId, cancelRequestedAt: null, lastSyncResult: "Cleanup pending", lastSyncAt }
          : { status, activeRunId: null, cancelRequestedAt: null, lastSyncResult: status === "ERROR" ? "Failed" : lastSyncResult, lastSyncAt },
      });
      if (!changed.count) return false;
      await tx.syncLog.update({ where: { id: leaseId }, data: { ...log, ...(cleanupPending && { status: "RUNNING", completedAt: null }), errorMessage: encodeSyncRun({
        scope: receipt.scope, cleanup: cleanupPending ? receipt.cleanup : undefined,
        result: lastSyncResult, error: typeof log.errorMessage === "string" ? log.errorMessage : undefined,
      }) } });
      return true;
    });
    if (updated) emitSyncInvalidation();
    return updated;
  };
  return { finish, onCleanupPending };
}

async function commitTransfer(
  { forward, reverse, reverseError }: Awaited<ReturnType<typeof runSyncLegs>>,
  finish: ReturnType<typeof createRunSettlement>["finish"], duration: number,
): Promise<ExecuteSyncJobResult> {
  const merged = mergeSyncStats(forward.stats, reverse?.stats);
  let lastSyncResult: string;
  let logStatus: "COMPLETED" | "FAILED" = "COMPLETED";
  if (reverseError) {
    logStatus = "FAILED";
    // The page reads the numbers out of this very shape (`sync-result-label.ts`, `sync-failure.tsx`).
    lastSyncResult =
      `Partial: forward completed (${forward.stats.transferredFiles} files, ${formatBytes(forward.stats.totalSize)}, ${Math.round(duration / 1000)}s); ` +
      `reverse failed: ${reverseError.slice(0, 180)}. Bidirectional sync is not transactional.`;
  } else if (reverse) {
    lastSyncResult = formatBidirectionalResult({
      forward: forward.stats,
      reverse: reverse.stats,
      durationMs: duration,
    });
  } else {
    lastSyncResult = `Success: ${forward.stats.transferredFiles} files, ${formatBytes(forward.stats.totalSize)}, ${Math.round(duration / 1000)}s`;
  }

  const finished = await finish(reverseError ? "ERROR" : "IDLE", lastSyncResult, {
    status: logStatus,
    filesScanned: merged.totalFiles,
    filesTransferred: merged.transferredFiles,
    bytesTransferred: String(merged.totalSize),
    durationMs: duration,
    completedAt: new Date(),
    ...(reverseError ? { errorMessage: reverseError.slice(0, 2000) } : {}),
  }, new Date());
  if (!finished) throw new Error("Sync run no longer owns this job");

  return {
    ok: !reverseError,
    status: reverseError ? "ERROR" : "IDLE",
    lastSyncResult,
  };
}

async function executeClaimedSyncJob(run: SyncRun): Promise<ExecuteSyncJobResult> {
  const { jobId, onClaimed } = run;
  const { finish, onCleanupPending } = createRunSettlement(run);
  const { signal, cancelSignal, refresh, stop } = monitorRun(run);
  const startTime = Date.now();

  try {
    // The CAS above made this runner the sole RUNNING owner, and the
    // scheduler's findMany only selects IDLE/ERROR rows — so a caller's
    // cross-process mutual-exclusion lock is now redundant and must not pin a
    // scarce advisory-lock connection for the full (possibly hours-long) rsync.
    if (onClaimed) await onClaimed();
    const transfer = await runSyncLegs({ ...run, signal, cancelSignal, refresh, onCleanupPending });
    return await commitTransfer(transfer, finish, Date.now() - startTime);
  } catch (error) {
    const duration = Date.now() - startTime;
    if (cancelSignal.aborted && !signal.aborted) {
      // Stopped on request. The job is idle again, not in error: nothing went wrong. What was copied before
      // the stop stays where it is, as after any interrupted rsync, and the next run continues from there.
      await finish("IDLE", SYNC_CANCELLED_RESULT, {
        status: "FAILED", errorMessage: SYNC_CANCELLED_RESULT, durationMs: duration, completedAt: new Date(),
      });
      return { ok: false, status: "IDLE", lastSyncResult: SYNC_CANCELLED_RESULT };
    }
    // A refusal on one of the servers is kept as a structured sentence, said in the reader's language on the page,
    // and in English where the result is shown as stored.
    const errMsg = error instanceof SyncEndpointError ? error.english : error instanceof Error ? error.message : String(error);
    const lastSyncResult = `Failed: ${errMsg.slice(0, 200)}`;

    await finish("ERROR", lastSyncResult, {
      status: "FAILED", errorMessage: error instanceof SyncEndpointError ? error.stored : errMsg.slice(0, 2000), durationMs: duration, completedAt: new Date(),
    });

    logError(`[SyncService] Job ${jobId} failed:`, error);
    return {
      ok: false,
      status: "ERROR",
      lastSyncResult,
      errorMessage: errMsg.slice(0, 2000),
      failure: error,
    };
  } finally {
    await stop();
  }
}

/**
 * Ask the run of a job to stop. Needs the rights running it takes.
 * Returns once the request is recorded: the runner stops the transfer, removes
 * what it left on both servers and sets the job idle, a few seconds later.
 */
export async function requestSyncJobCancel(id: string, session?: Parameters<typeof getSyncJob>[1]) {
  const job = await getSyncJob(id, session, true);
  if (!job) throw new NotFoundError(t("backend.sync.syncJobNotFound"));
  await assertExistingSyncJobReach(job, session);
  // A run that is only removing its leftovers is past the point of stopping.
  if (job.status !== "RUNNING" || !job.activeRunId || job.activeRunId.startsWith(CLEANUP_PREFIX)) {
    throw new ValidationError(t("backend.storageHardening.sync.notRunning"));
  }
  const marked = await prisma.syncJob.updateMany({
    where: { id, status: "RUNNING", activeRunId: job.activeRunId },
    data: { cancelRequestedAt: new Date() },
  });
  if (!marked.count) throw new ValidationError(t("backend.storageHardening.sync.notRunning"));
  activeSyncCancels.get(job.activeRunId)?.abort(new SyncCancelledError());
  return { id, runId: job.activeRunId };
}

/**
 * "Sync now" on a job that deletes on its target first inspects both servers. When a server refuses that
 * inspection, the start failed as surely as a run that fails its own checks: it is recorded as a failed run,
 * so that the job shows it and its report keeps it. A job that is running meanwhile keeps its own record.
 */
export async function recordRefusedSyncStart(jobId: string, error: SyncEndpointError, startedAt: Date) {
  const job = await getSyncJobForExecution(jobId);
  if (!job) return;
  const completedAt = new Date();
  const recorded = await prisma.$transaction(async (tx) => {
    const changed = await tx.syncJob.updateMany({ where: { id: jobId, status: { in: ["IDLE", "ERROR"] } }, data: { status: "ERROR", lastSyncResult: "Failed" } });
    if (!changed.count) return false;
    await tx.syncLog.create({ data: {
      syncJobId: jobId, status: "FAILED", startedAt, completedAt, durationMs: completedAt.getTime() - startedAt.getTime(),
      errorMessage: encodeSyncRun({
        scope: { sourceServerId: job.sourceServerId, sourcePath: job.sourcePath, targetServerId: job.targetServerId, targetPath: job.targetPath },
        result: `Failed: ${error.english.slice(0, 200)}`, error: error.stored,
      }),
    } });
    return true;
  });
  if (recorded) publishOperationTasksUpdated({ source: "sync", teamId: job.teamId ?? null, ownerUserId: job.createdBy ?? null,
    sourceServerId: job.sourceServerId, targetServerId: job.targetServerId, sourcePath: job.sourcePath, targetPath: job.targetPath });
}

export async function executeSyncJob(...args: Parameters<typeof claimSyncJob>): Promise<ExecuteSyncJobResult> {
  return (await claimSyncJob(...args)).execute();
}
