import type { Prisma } from "@prisma/client";
import { pauseDownload, unpauseDownload, type Aria2Status } from "@/lib/aria2/service";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { logError } from "@/lib/logging";
import { lockDownloadClaim } from "./claim";
import { buildProgressText, isMagnetMetadata } from "./helpers";
import { DOWNLOAD_EXECUTION_JOB_TYPE } from "./job-link";
import type { RelayRun } from "./relay-poll";
import { relayContentStatus } from "./relay-status";
import { RELAY_INACTIVITY_MS, RELAY_PAUSE_MS, relayPausedUntil, relayState } from "./transfer-manifest";

export function relayDeferred() {
  return { deferUntil: new Date(Date.now() + 30_000) };
}

export async function withRelayControl<T>(taskId: string, work: () => Promise<T>) {
  const release = await acquireAdvisoryLock("download-relay-control", taskId);
  try { return await work(); }
  finally { await release(); }
}

export function waitingForTurn(receipt: unknown) {
  const { phase } = relayState(receipt);
  return phase === "metadataWait" || phase === "resumePending";
}

function waitingProgress() {
  return encodeStructuredMessage({ code: "backend.stored.downloadWaiting" });
}

export function liveRelayProgress(task: { status: string; transferManifest: unknown }, status: Aria2Status) {
  if (status.status === "complete") return encodeStructuredMessage({ code: "apiDownloads.transferPending" });
  if (status.status === "paused") {
    const { phase } = relayState(task.transferManifest);
    if (task.status === "PENDING" && phase === "resumeFailed") return encodeStructuredMessage({ code: "apiDownloads.unpauseFailed" });
    if (task.status === "RUNNING" && phase === "resumePending") return encodeStructuredMessage({ code: "apiDownloads.resuming" });
    if (task.status === "RUNNING" && phase === "metadataWait") return waitingProgress();
  }
  return buildProgressText(status);
}

// Give other ready jobs a turn without removing a magnet that may already be
// spawning its content GID. The journal distinguishes this from a user pause.
export async function yieldMetadataSlot(run: RelayRun, status: Aria2Status, receipt: Prisma.JsonValue) {
  if (!run.claim || !receipt || (status.status !== "active" && status.status !== "waiting") || run.metadataGid ||
      status.completedLength !== "0" || !isMagnetMetadata(status)) return false;
  const state = relayState(receipt);
  if (!state.deadline || state.deadline <= Date.now() || state.phase !== "dispatched") return false;
  // A worker handing its lease back leaves a reclaimable RUNNING row.
  const now = new Date();
  const queued = await prisma.job.findFirst({
    where: {
      type: DOWNLOAD_EXECUTION_JOB_TYPE, id: { not: run.claim.id }, attempts: { lt: prisma.job.fields.maxAttempts },
      OR: [
        { status: "PENDING", availableAt: { lte: now } },
        { status: "RUNNING", leaseExpiresAt: { lt: now } },
      ],
      downloadTask: { is: { OR: [{ status: "PENDING", aria2Gid: null }, { status: "RUNNING" }] } },
    },
    select: { id: true },
  }).catch(error => {
    logError("[DownloadAPI] Metadata queue check postponed", error);
    return null;
  });
  if (!queued) return false;
  const jobId = run.claim.id;
  return withRelayControl(run.taskId, async () => {
    const marked = await run.update({
      where: { id: run.taskId, jobId, status: "RUNNING", aria2Gid: run.gid, transferManifest: { equals: receipt } },
      data: { transferManifest: { ...state, phase: "metadataWait" }, progress: waitingProgress() },
    });
    if (!marked.count) return false;
    run.signal?.throwIfAborted();
    // With a lost response keep polling. The journal covers a successful pause,
    // while a magnet that just finished will lead us to the content GID.
    try { await pauseDownload(run.gid); }
    catch { return false; }
    return true;
  }).catch(error => {
    if (error instanceof LeaseLostError || run.signal?.aborted) throw error;
    // A busy control lock must not turn a healthy download into a failed one.
    logError("[DownloadAPI] Metadata yield postponed", error);
    return false;
  });
}

// Both automatic rotation and manual resume wait for a worker slot. Keep the
// lease and the exact request locked across the RPC so a newer pause wins.
export async function wakeRelay(run: RelayRun, receipt: Prisma.JsonValue, status: Aria2Status) {
  if (!run.claim || !receipt) return;
  const claim = run.claim;
  const state = relayState(receipt);
  const manual = state.phase === "resumePending";
  await withRelayControl(run.taskId, () => prisma.$transaction(async tx => {
    await lockDownloadClaim(tx, claim);
    const changed = await tx.downloadTask.updateMany({
      where: { id: run.taskId, jobId: claim.id, status: "RUNNING", aria2Gid: run.gid, transferManifest: { equals: receipt } },
      data: { transferManifest: { ...state, phase: "dispatched", ...(manual && { deadline: Date.now() + RELAY_INACTIVITY_MS }) } },
    });
    run.signal?.throwIfAborted();
    if (!changed.count || status.status !== "paused") return;
    try {
      await unpauseDownload(run.gid);
    } catch (error) {
      if (!manual || run.signal?.aborted) throw error;
      // A lost response can still mean success. Return only a confirmed
      // refusal to the paused state, where the user can retry it.
      const live = await relayContentStatus(run.gid);
      if (live.status.status !== "paused") return;
      run.signal?.throwIfAborted();
      await tx.downloadTask.update({
        where: { id: run.taskId },
        data: {
          status: "PENDING", progress: encodeStructuredMessage({ code: "apiDownloads.unpauseFailed" }),
          transferManifest: { ...state, phase: "resumeFailed", pausedUntil: relayPausedUntil(receipt) ?? Date.now() + RELAY_PAUSE_MS },
        },
      });
    }
  }, { timeout: 35_000 })).catch(error => {
    if (error instanceof LeaseLostError || run.signal?.aborted) throw error;
    // Rolling back keeps the wakeup intent for the next poll, including when
    // aria2 resumed the GID but the RPC response was lost.
    logError("[DownloadAPI] Relay resume unconfirmed", error);
  });
}
