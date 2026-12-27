/**
 * The polling half of an aria2 relay download: follows the aria2 job every five
 * seconds until it completes, fails, is cancelled or paused for too long, or
 * the two-hour budget runs out. `executeAria2RelayDownload` (./execution)
 * dispatches the job before and publishes the files after.
 */
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import path from "path";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { logError } from "@/lib/logging";
import { notifyDownloadResult } from "@/lib/notification/service";
import { removeDownload } from "@/lib/aria2/service";
import { buildProgressText, isMagnetLink } from "@/lib/downloads/helpers";
import { downloadSourceLabel } from "@/lib/text/download-source";
import type { StorageWriteCapacity } from "@/lib/storage";
import type { DownloadClaim } from "./claim";
import { notifyLogger, type DownloadServer } from "./execution-context";
import { relayCapacityProblem, cleanupTemp } from "./relay-publication";
import { relayContentStatus } from "./relay-status";
import type { prepareTrackerEgress } from "./tracker-egress";
import { relayMetadataGid, relayPauseOver, relayState, type TransferManifest } from "./transfer-manifest";

/** One relay execution: its inputs and the aria2 identity it follows while it runs. */
export type RelayRun = {
  taskId: string;
  server: DownloadServer;
  urls: string[];
  targetPath: string;
  fileName?: string | null;
  maxSpeedKb?: number | null;
  userId?: string;
  signal?: AbortSignal;
  /** The creator's storage limits for the target; the relay knows the real sizes before publishing. */
  limits?: StorageWriteCapacity;
  claim?: DownloadClaim;
  update: (args: Prisma.DownloadTaskUpdateManyArgs) => Promise<{ count: number }>;
  tempDir: string;
  teamId: string | null;
  gid: string;
  metadataGid?: string;
  /**
   * The gid we STARTED ourselves (fresh-claim path only). If the dispatch later
   * throws before the poll loop's own cleanup, the outer catch force-removes it
   * so a failed dispatch never leaves an orphaned aria2 download running with no
   * DB row tracking it. Stays null on the resume path — that gid belongs to a
   * live sibling worker and must not be removed here.
   */
  ownedGid: string | null;
  trackerEgress?: Awaited<ReturnType<typeof prepareTrackerEgress>>;
  preparedManifest: TransferManifest | null;
};

/** Torrent files to publish (resolved path → byte length), or undefined for a plain download. */
export type RelayCompletion = { torrentFiles?: Map<string, string> };

const POLL_INTERVAL_MS = 5000;
const MAX_WAIT_SECONDS = 7200;

export function notifyRelayResult(run: RelayRun, status: "completed" | "failed", reason?: Parameters<typeof notifyDownloadResult>[3]) {
  if (!run.userId) return;
  notifyDownloadResult(run.userId, downloadSourceLabel(run.urls[0]!), status, reason, run.teamId).catch((err) => {
    notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) });
  });
}

async function removeRelayGid(gid: string) {
  try { await removeDownload(gid, true); } catch { /* terminal cleanup retries */ }
}

type PollStep = "next" | "stop" | RelayCompletion;

/** Paused by the user (the row went back to PENDING): give up on a task left paused too long. */
async function checkPausedRelay(run: RelayRun, current: { transferManifest: unknown; updatedAt: Date }): Promise<"next" | "stop"> {
  if (!relayPauseOver(current.transferManifest)) return "next";
  const expired = await run.update({ where: { id: run.taskId, status: "PENDING", updatedAt: current.updatedAt }, data: { status: "FAILED", errorMessage: encodeStructuredMessage({ code: "backend.downloads.relayPausedTooLong" }) } });
  if (!expired.count) return "next";
  await removeRelayGid(run.gid);
  await cleanupTemp(run.tempDir);
  return "stop";
}

/** Torrent payload files that completed, each checked against its announced length. */
function completedTorrentFiles(st: Awaited<ReturnType<typeof relayContentStatus>>["status"]) {
  // Only the completed payload has a torrent info dictionary and selected data files.
  if (!st.bittorrent?.info?.name) throw new Error("aria2 completed metadata without a content download");
  const torrentFiles = new Map(st.files.filter(file => file.selected === "true").map(file => {
    if (file.completedLength !== file.length || !/^\d+$/.test(file.length)) throw new Error("Incomplete torrent file");
    return [path.resolve(file.path), file.length] as [string, string];
  }));
  if (!torrentFiles.size) throw new Error("Missing torrent content");
  return torrentFiles;
}

async function pollRelayOnce(run: RelayRun, budget: { elapsed: number }): Promise<PollStep> {
  const { taskId } = run;
  // Stop if cancelled/terminal while polling.
  const current = await prisma.downloadTask.findUnique({
    where: { id: taskId },
    select: { status: true, aria2Gid: true, transferManifest: true, updatedAt: true },
  });
  if (!current || current.status === "CANCELLED" || current.status === "FAILED" || current.status === "COMPLETED") {
    return "stop";
  }

  // Paused by the user (the row goes back to PENDING): the download is stopped in aria2, the wait does not
  // count against the two-hour budget, and a task left paused for a day is given up.
  if (current.status === "PENDING") {
    budget.elapsed -= 5;
    return checkPausedRelay(run, current);
  }
  // Pause can persist the content GID before this polling worker observes metadata completion.
  if (current.aria2Gid && current.aria2Gid !== run.gid && relayMetadataGid(current.transferManifest) === run.gid) {
    run.metadataGid = run.gid;
    run.gid = current.aria2Gid;
    if (run.ownedGid) run.ownedGid = run.gid;
  }

  const { gid: contentGid, status: st } = await relayContentStatus(run.gid);
  if (run.gid !== contentGid) {
    const advanced = await run.update({
      where: { id: taskId, aria2Gid: run.gid, status: "RUNNING" },
      data: { aria2Gid: contentGid, transferManifest: { ...relayState(current.transferManifest), metadataGid: run.metadataGid ?? run.gid, phase: "dispatched" } },
    });
    if (!advanced.count) return "next";
    run.metadataGid ??= run.gid;
    run.gid = contentGid;
    if (run.ownedGid) run.ownedGid = run.gid;
  }
  const progress = buildProgressText(st);
  await run.update({
    where: { id: taskId, status: "RUNNING" },
    data: { progress, completedBytes: st.completedLength, totalBytes: st.totalLength, downloadSpeed: st.downloadSpeed },
  });

  // A torrent announces its size early. Hold it to the creator's limits and to the disk it is written to now,
  // not after hours of downloading (the limits used to be checked only once everything had arrived).
  if (st.status !== "complete" && st.status !== "error" && st.status !== "removed" && Number(st.totalLength) > 0) {
    const problem = await relayCapacityProblem(Number(st.totalLength), Number(st.completedLength) || 0, run.limits, run.tempDir, st.files);
    if (problem) {
      const failed = await run.update({ where: { id: taskId, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED", errorMessage: problem } });
      if (!failed.count) return "stop";
      await removeRelayGid(run.gid);
      notifyRelayResult(run, "failed", problem);
      await cleanupTemp(run.tempDir);
      return "stop";
    }
  }

  if (st.status === "complete") {
    return { torrentFiles: run.urls.some(isMagnetLink) ? completedTorrentFiles(st) : undefined };
  }
  if (st.status === "error" || st.status === "removed") {
    // "removed" is also what a user cancel looks like from here: the row is
    // already CANCELLED then, and the miss below keeps the failure notice
    // from being sent on top of the cancellation.
    const errorMessage = encodeStructuredMessage({ code: "apiCopy.aria2.download.failed.3098e047", params: { v0: st.status } });
    const failed = await run.update({
      where: { id: taskId, status: "RUNNING" },
      data: { status: "FAILED", errorMessage },
    });
    if (!failed.count) return "stop";
    notifyRelayResult(run, "failed", errorMessage);
    await cleanupTemp(run.tempDir);
    return "stop";
  }
  return "next";
}

/** A status poll that threw: fail the task so the user sees why, and stop the aria2 job. */
async function failUnverifiedRelay(run: RelayRun, err: unknown) {
  if (run.signal?.aborted || err instanceof LeaseLostError) throw err;
  logError("[DownloadAPI] aria2 status poll failed:", err);
  const failed = await run.update({
    where: { id: run.taskId, status: "RUNNING" },
    data: { status: "FAILED", errorMessage: encodeStructuredMessage({ code: "backend.downloads.relayStatusVerificationFailed" }) },
  });
  if (!failed.count) return;
  notifyRelayResult(run, "failed", encodeStructuredMessage({ code: "backend.downloads.relayStatusVerificationFailed" }));
  try { await removeDownload(run.gid, true); } catch { /* best effort */ }
  await cleanupTemp(run.tempDir);
}

/**
 * Poll until aria2 reports the download complete. Returns what to publish, or
 * null when the task ended here (failed, cancelled, timed out or lease lost).
 */
export async function pollRelayUntilComplete(run: RelayRun): Promise<RelayCompletion | null> {
  const budget = { elapsed: 0 };
  // Seconds the user has kept the task paused are not part of the two-hour budget, but not for ever either
  // (a paused task holds one of the worker's places).
  while (budget.elapsed < MAX_WAIT_SECONDS) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    budget.elapsed += 5;

    // Lease lost mid-transfer: stop polling and return WITHOUT marking the row
    // terminal, leaving the aria2 download running. A reclaiming worker resumes
    // by the stored gid. Marking FAILED here would race that resume and surface
    // a spurious failure to the user.
    if (run.signal?.aborted) {
      logError(`[DownloadAPI] Relay task ${run.taskId} lease lost; pausing poll for reclaim`);
      return null;
    }

    let step: PollStep;
    try {
      step = await pollRelayOnce(run, budget);
    } catch (err) {
      await failUnverifiedRelay(run, err);
      return null;
    }
    if (step === "stop") return null;
    if (step !== "next") return step;
  }

  const failed = await run.update({ where: { id: run.taskId, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED", errorMessage: encodeStructuredMessage({ code: "apiCopy.download.timed.out.2.hour.limit.1edecc2e" }) } });
  if (!failed.count) return null;
  await removeRelayGid(run.gid);
  notifyRelayResult(run, "failed", { key: "notification.reason.downloadTimedOut" });
  await cleanupTemp(run.tempDir);
  return null;
}
