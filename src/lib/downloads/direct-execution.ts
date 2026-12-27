import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { directEndpointIdentity, directLaunchReceipt } from "./direct-identity";
import { DownloadBandwidthBusy, startDownload } from "./bandwidth";
import type { DownloadClaim } from "./claim";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import { notifyDownloadResult } from "@/lib/notification/service";
import { execRemoteCommand, buildSshParamsFromServer } from "@/lib/ssh/client";
import path from "path";
import {
  buildDirectDownloadCommand,
  buildDirectDownloadStopCommand,
  getDirectDownloadLogCommand,
  parseDirectDownloadStopResult,
  directLaunchProbeCommand,
  toRemoteChildPath,
} from "@/lib/downloads/remote-command";
import { downloadSourceLabel } from "@/lib/text/download-source";
import {
  deriveDownloadFileNameFromUrl,
  relativePathFromDownloadTarget,
  getPublicDownloadError,
} from "@/lib/downloads/helpers";
import {
  assertNotRecycled,
  assertRemotePathContained,
  largestAllowedWrite,
  type StorageWriteCapacity,
} from "@/lib/storage";
import { resolveDownloadTargetPath } from "./target-path";
import { BusinessError } from "@/lib/errors";
import type { DownloadSourceResolution } from "@/lib/downloads/source-url";
import { resolveDownloadRedirects } from "@/lib/downloads/redirect-chain";
import { linkReachesServerItself } from "@/lib/downloads/source-url";
import {
  notifyLogger,
  loadDownloadTeamId,
  type DownloadServer,
  DownloadSourceRejectedError,
} from "./execution-context";

/* ── Direct download (HTTP/HTTPS) on remote VPS ────────── */

export async function executeDirectDownload(input: {
  taskId: string;
  server: DownloadServer;
  url: string;
  targetPath: string;
  fileName?: string | null;
  userId?: string;
  sourceResolution?: DownloadSourceResolution;
  /** The creator's storage limits; the remote script enforces the largest allowed size. */
  limits?: StorageWriteCapacity;
  /** The task's speed limit in KiB/s, applied by curl on the VPS. */
  maxSpeedKb?: number | null;
  claim?: DownloadClaim;
  signal?: AbortSignal;
}) {
  const { taskId, server, url, targetPath, fileName, userId, sourceResolution, limits, maxSpeedKb, signal } = input;
  signal?.throwIfAborted();
  const teamId = await loadDownloadTeamId(taskId);
  let sshParams: Awaited<ReturnType<typeof buildSshParamsFromServer>> | null = null;
  const directEndpoint = directEndpointIdentity(server);
  const reserved = { directEndpoint, phase: "reserved", cleanupComplete: true, receiptVersion: 2 };
  let recoveringReservation = false;
  let checkingTarget = false;
  let awaitingLaunchReceipt = false;
  let spawnAttempted = false;
  let remotePid: number | null = null;

  try {
    if (!sourceResolution) {
      throw new Error("Download source DNS resolution is missing; retry the download request");
    }

    // Claim BEFORE spawning the remote downloader. Spawning first let a retry
    // (maxAttempts=3) / concurrent tick launch a duplicate remote process against
    // the same target file before the CAS could reject it; the loser then had to
    // race to kill an already-writing orphan. Claiming first makes the spawn
    // exclusive to the winner.
    const claimed = await startDownload(input.claim, signal, maxSpeedKb, {
      where: { id: taskId, status: "PENDING" },
      data: { status: "RUNNING", transferManifest: reserved, progress: encodeStructuredMessage({ code: "backend.downloads.progress.directStarting" }) },
    });
    if (claimed.count === 0) {
      const current = await prisma.downloadTask.findUnique({ where: { id: taskId }, select: { pid: true, status: true, transferManifest: true } });
      if (current?.status !== "RUNNING") return;
      const receipt = directLaunchReceipt(current.transferManifest);
      if (!receipt || receipt.endpoint !== directEndpoint || receipt.dispatched) return;
      recoveringReservation = true;
      // The launcher serializes retries on this same pinned host and returns the original start receipt.
      sshParams = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
      const { stdout, exitCode } = await execRemoteCommand({ ...sshParams, signal, timeout: 10000,
        command: directLaunchProbeCommand(taskId) });
      if (exitCode !== 0) throw new Error("Cannot read download start receipt");
      if (stdout.trim() && !/^[1-9]\d*$/.test(stdout.trim())) throw new Error("Invalid download start receipt");
      if (stdout.trim()) {
        const prior = current.transferManifest as Prisma.InputJsonObject;
        await prisma.downloadTask.updateMany({ where: { id: taskId, status: "RUNNING", transferManifest: { equals: prior } },
          data: { pid: Number(stdout.trim()), transferManifest: { ...prior, phase: "dispatched" } } });
        return;
      }
      recoveringReservation = false;
    }

    // curl on the target follows no redirect (--max-redirs 0): a redirect target
    // has not passed the public-address checks. Resolve the chain here first,
    // every hop validated, as relay downloads do. Every redirecting link — a
    // GitHub release asset answers 302 to a signed CDN URL — failed with curl
    // error 47 ("Maximum (0) redirects followed").
    const resolved = await resolveDownloadRedirects(url);
    if (!resolved.ok) throw new DownloadSourceRejectedError(resolved.reason);
    // A redirect may lead where the link itself was refused for when the task was made.
    if (await linkReachesServerItself(resolved.url, resolved.resolution, server.host)) {
      throw new DownloadSourceRejectedError(encodeStructuredMessage({ code: "apiDownloads.source.serverOwnAddress", params: { server: server.name ?? server.host } }));
    }

    const finalName = fileName || deriveDownloadFileNameFromUrl(url) || "download";
    const node = server.storageNode;
    if (!node) throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
    const relative = relativePathFromDownloadTarget(node.basePath, targetPath, finalName);
    if (!relative) throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
    // A file of that name in the recycle bin steps aside at publication; a recycled folder above refuses now.
    await assertNotRecycled(node.id, path.posix.dirname(relative).replace(/^\.$/, ""), "write");
    checkingTarget = true;
    sshParams = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
    const basePath = resolveDownloadTargetPath(node.basePath, "");
    const physicalFile = await assertRemotePathContained(sshParams, basePath, toRemoteChildPath(targetPath, finalName));
    checkingTarget = false;

    const downloadCmd = buildDirectDownloadCommand({
      taskId,
      url: resolved.url,
      basePath,
      physicalTargetDir: path.posix.dirname(physicalFile),
      targetPath,
      // Named after the link the user gave, as the task list, the refresh probe
      // and reconciliation name it — not the CDN object the chain ended at.
      fileName: finalName,
      sourceResolution: resolved.resolution ?? sourceResolution,
      maxBytes: limits ? largestAllowedWrite(limits) : null,
      maxSpeedKb: claimed.maxSpeedKb ?? null,
    });
    signal?.throwIfAborted();
    spawnAttempted = true;
    awaitingLaunchReceipt = true;
    const { stdout: pidOutput, exitCode } = await execRemoteCommand({ ...sshParams, signal, command: downloadCmd, timeout: 30000 });
    const pid = /^[1-9]\d*$/.test(pidOutput.trim()) ? Number(pidOutput.trim()) : 0;
    if (!(exitCode === 0 && pid) && exitCode !== 127 && exitCode !== 65) throw new Error("Remote download launch not yet confirmed");
    awaitingLaunchReceipt = false;

    if (exitCode === 0 && pid > 0) {
      remotePid = pid;
      // Record the pid on the row we already claimed to RUNNING above.
      const recorded = await prisma.downloadTask.updateMany({
        where: { id: taskId, status: "RUNNING" },
        data: { pid, transferManifest: { ...reserved, phase: "dispatched" }, fileName: finalName, progress: encodeStructuredMessage({ code: "backend.downloads.progress.downloading" }) },
      });
      if (recorded.count === 0) {
        // Cancelled while the remote process was being started: the cancel could
        // not see it yet, so stopping it is this worker's job.
        logError(`[DownloadAPI] Direct task ${taskId} was cancelled during spawn; stopping the remote download`);
        await stopRemoteDirectDownload(sshParams, taskId, targetPath, fileName || deriveDownloadFileNameFromUrl(url) || "download");
        return;
      }
    } else {
      const { stdout: logContent } = await execRemoteCommand({ ...sshParams, signal, command: getDirectDownloadLogCommand(taskId), timeout: 8000 });
      // 127 is the launcher's own "no bash on this host" (remote-command.ts); the log is empty then.
      const errMsg = exitCode === 127 && !logContent.trim() ? encodeStructuredMessage({ code: "backend.downloads.remoteBashMissing" }) : (logContent.trim() || encodeStructuredMessage({ code: "backend.downloads.startFailed" }));
      if (exitCode === 127 || exitCode === 65) spawnAttempted = false;
      throw new DownloadSourceRejectedError(errMsg);
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof DownloadBandwidthBusy || error instanceof LeaseLostError) throw error;
    if (recoveringReservation || awaitingLaunchReceipt) throw error;
    logError("[DownloadAPI] Direct download execution failed:", error instanceof Error ? localizeStoredSentence(error.message, "en") : error);
    // The remote process is detached by design. If a local indexing or database
    // step fails after launch, terminate this task's download processes and
    // task-owned marker files; otherwise a failed row leaves a live
    // curl writing into the target and a retry creates a duplicate download.
    if (sshParams && spawnAttempted && !await stopRemoteDirectDownload(sshParams, taskId, targetPath, fileName || deriveDownloadFileNameFromUrl(url) || "download")) {
      await prisma.downloadTask.updateMany({
        where: { id: taskId, status: "RUNNING" },
        data: { ...(remotePid ? { pid: remotePid } : {}), progress: encodeStructuredMessage({ code: "apiDownloads.remoteProcessCancelFailed" }) },
      });
      return;
    }
    try {
      // A rejected redirect target says why (as for relay downloads).
      const publicError = error instanceof DownloadSourceRejectedError ? error.message : getPublicDownloadError(error, checkingTarget);
      await prisma.downloadTask.updateMany({
        where: { id: taskId, status: "RUNNING" },
        data: { status: "FAILED", errorMessage: publicError },
      });
      if (userId) notifyDownloadResult(userId, downloadSourceLabel(url), "failed", publicError, teamId).catch((err) => { notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) }); });
    } catch (err) { logError("[DownloadAPI] Failed to update task status after direct download failure:", err); }
  }
}

/** Stop every process of a direct download this worker started (best effort, logged). */
async function stopRemoteDirectDownload(
  sshParams: Awaited<ReturnType<typeof buildSshParamsFromServer>>,
  taskId: string,
  targetPath: string,
  fileName: string,
) {
  try {
    const result = await execRemoteCommand({ ...sshParams, command: buildDirectDownloadStopCommand(taskId, targetPath, { cancel: true, fileName }), timeout: 20000 });
    const state = parseDirectDownloadStopResult(result);
    if (state === "PUBLISHED") return false; // Reconciliation owns the committed result.
    if (state) return true;
    logError(`[DownloadAPI] Remote direct download ${taskId} could not be confirmed stopped:`, result.stdout.trim().slice(-200));
  } catch (cleanupError) {
    logError("[DownloadAPI] Failed to stop remote direct download:", cleanupError);
  }
  return false;
}
