/**
 * Download execution strategies — aria2 relay and direct download.
 */

import { updateClaimedDownload, type DownloadClaim } from "./claim";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { prepareTrackerEgress } from "./tracker-egress";
import { relayContentStatus } from "./relay-status";
import { receiveAgentHttpDownload } from "./agent-relay";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import { notifyDownloadResult } from "@/lib/notification/service";
import {
  Aria2GidNotFoundError,
  ensureAria2Daemon, addUri, changeOption, tellStatus, removeDownload,
  getPublicAria2Error,
} from "@/lib/aria2/service";
import { toJsonDto } from "@/lib/format/bigint-json";
import fs from "fs/promises";
import path from "path";
import {
  normalizeDownloadFileName, downloadNotificationSource, isMagnetLink, buildProgressText,
} from "@/lib/downloads/helpers";
import { t } from "@/lib/i18n/service-translations";
import type { StorageWriteCapacity } from "@/lib/storage/access-control";
import { relayTempDir } from "@/lib/runtime/platform-paths";
import { randomBytes } from "node:crypto";
import {
  relayState, relayMetadataGid, relayPauseDeadline,
  hashTransferFile, parseTransferManifest, type TransferManifest,
} from "./transfer-manifest";
import { pinHttpSourceForAria2, resolveDownloadRedirects } from "@/lib/downloads/redirect-chain";
import {
  notifyLogger, loadDownloadTeamId, type DownloadServer, DownloadSourceRejectedError,
} from "./execution-context";
import {
  listRelayFiles, relayCapacityProblem, relayExceedsLimits,
  publishSftpDownloadFile, publishRelayFiles, cleanupTemp,
} from "./relay-publication";

export type { DownloadServer } from "./execution-context";
export { executeDirectDownload } from "./direct-execution";
export {
  listRelayFiles,
  relayCapacityProblem,
  relayExceedsLimits,
  resolveBoundDownloadEndpoint,
  relayStagingFiles,
  transferFileViaSsh2,
  cleanupTemp,
} from "./relay-publication";

class RelayLaunchUnconfirmed extends Error {
 constructor() { super("Aria2 launch acknowledgement unavailable"); }
}

export async function executeAria2RelayDownload(
 taskId: string,
 server: DownloadServer,
 urls: string[],
 targetPath: string,
 fileName?: string | null,
 maxSpeedKb?: number | null,
 userId?: string,
 signal?: AbortSignal,
 /** The creator's storage limits for the target; the relay knows the real sizes before publishing. */
 limits?: StorageWriteCapacity,
 stagedHttp = false,
 claim?: DownloadClaim,
) {
 if (stagedHttp && server.storageNode && !server.agentStorageNodeId) {
  return receiveAgentHttpDownload({ taskId, serverId: server.id, nodeId: server.storageNode.id, url: urls[0]!,
   targetPath, fileName, maxSpeedKb, signal, limits, claim,
   publishSftp: (local, file, active) => publishSftpDownloadFile(taskId, server, targetPath, local, file, active, claim),
  });
 }
 if (server.agentStorageNodeId && urls.length === 1 && !isMagnetLink(urls[0]!)) {
  return receiveAgentHttpDownload({ taskId, serverId: server.id, nodeId: server.agentStorageNodeId, url: urls[0]!,
   targetPath, fileName, maxSpeedKb, signal, limits, claim });
 }
 const update = (args: Prisma.DownloadTaskUpdateManyArgs) => updateClaimedDownload(claim, signal, args);
 const tempDir = relayTempDir(taskId);
 const teamId = await loadDownloadTeamId(taskId);

 let gid: string;
 // The gid we STARTED ourselves (fresh-claim path only). If the dispatch later
 // throws before the poll loop's own cleanup, the outer catch force-removes it
 // so a failed dispatch never leaves an orphaned aria2 download running with no
 // DB row tracking it. Stays null on the resume path — that gid belongs to a
 // live sibling worker and must not be removed here.
 let metadataGid: string | undefined;
 let ownedGid: string | null = null;
 let trackerEgress: Awaited<ReturnType<typeof prepareTrackerEgress>> | undefined;
 let preparedManifest: TransferManifest | null = null;
 try {
  // Claim BEFORE starting the aria2 download. Historically addUri ran first and
  // the PENDING→RUNNING CAS ran second: a retry (maxAttempts=3) or a concurrent
  // tick would then (1) spawn a *duplicate* aria2 download into the shared
  // tempDir and (2) on the CAS miss call cleanupTemp() — wiping the tempDir out
  // from under the still-active first download. Claiming first makes the side
  // effect exclusive to the winner; a loser resumes by the stored gid instead.
  // A paused task is PENDING too, but carries its gid: a reclaim must
  // continue it, not start a second aria2 download into the same tempDir.
  let reservedGid = randomBytes(8).toString("hex");
  signal?.throwIfAborted();
  const claimed = await update({
   where: { id: taskId, status: "PENDING", aria2Gid: null },
   data: { status: "RUNNING", aria2Gid: reservedGid, transferManifest: { phase: "reserved", deadline: Date.now() + 7200_000 }, progress: t("backend.downloads.progress.relayStarting") },
  });

  const current = claimed.count ? null : await prisma.downloadTask.findUnique({
   where: { id: taskId }, select: { status: true, aria2Gid: true, transferManifest: true },
  });
  const reservation = relayState(current?.transferManifest);
  let start = claimed.count > 0;
  if (!start && current?.status === "RUNNING" && current.aria2Gid && reservation.phase === "reserved") {
   reservedGid = current.aria2Gid;
   await ensureAria2Daemon();
   try { await tellStatus(reservedGid, ["gid"]); }
   catch (error) {
    if (!(error instanceof Aria2GidNotFoundError)) throw new RelayLaunchUnconfirmed();
    start = true;
   }
  }
  if (start) {
   await ensureAria2Daemon();
   // Fresh claim — we own this task; start the download.
   await fs.mkdir(tempDir, { recursive: true });

   // aria2 runs on the control plane and resolves/redirects on its own, so it
   // must never follow a redirect: the chain is resolved here, every hop
   // validated against the public-address rules (see redirect-chain.ts).
   const resolvedUrls: string[] = [];
   // A single plain-http source is pinned to the address that passed the
   // checks (Host header carries the name); aria2 options apply to the whole
   // download, so a multi-source request keeps the hostnames.
   const pinnedOptions: Record<string, string> = {};
   for (const url of urls) {
    const resolved = await resolveDownloadRedirects(url);
    if (!resolved.ok) throw new DownloadSourceRejectedError(resolved.reason);
    if (urls.length === 1) {
     const pinned = pinHttpSourceForAria2(resolved.url, resolved.resolution);
     resolvedUrls.push(pinned.uri);
     Object.assign(pinnedOptions, pinned.options);
    } else {
     resolvedUrls.push(resolved.url);
    }
   }
   if (urls.some(isMagnetLink)) trackerEgress = await prepareTrackerEgress(resolvedUrls);
   const options: Record<string, string> = {
    ...trackerEgress?.options,
    gid: reservedGid, dir: tempDir,
    "seed-time": "0",
    "max-redirect": "0",
    ...pinnedOptions,
   };
   if (maxSpeedKb) options["max-download-limit"] = `${maxSpeedKb}K`;

   signal?.throwIfAborted();
   try { gid = await addUri(trackerEgress?.uris ?? resolvedUrls, options); }
   catch { throw new RelayLaunchUnconfirmed(); }
   ownedGid = gid;
   if (gid !== reservedGid) throw new Error("Aria2 did not honor the reserved gid");

   const recorded = await update({
    where: { id: taskId, aria2Gid: reservedGid, status: { in: ["RUNNING", "PENDING"] } },
    data: { aria2Gid: gid, transferManifest: { phase: "dispatched", deadline: reservation.deadline ?? Date.now() + 7200_000 }, progress: t("backend.downloads.progress.relayInProgress") },
   });
   if (!recorded.count) {
    return;
   }
  } else {
   // Not PENDING — a retry or concurrent tick. Resume the download already
   // started by the original dispatch (reuse its gid); never start a duplicate
   // and never wipe the shared tempDir a live sibling worker may be writing to.
   if (current?.status === "RUNNING") preparedManifest = parseTransferManifest(current.transferManifest);
   if (preparedManifest) {
    await publishRelayFiles(taskId, server, tempDir, targetPath, preparedManifest, signal, claim);
    if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "completed", undefined, teamId).catch((error) => notifyLogger.warn("notifyDownloadResult failed", { error: String(error) }));
    await cleanupTemp(tempDir);
    return;
   }
   // RUNNING with a gid resumes; PENDING with a gid is paused by the user and
   // waits in the loop below until it is resumed or given up on.
   if (current?.status === "RUNNING" && !current.aria2Gid) throw new Error("Running relay has no recorded gid");
   if (!current || (current.status !== "RUNNING" && current.status !== "PENDING") || !current.aria2Gid) {
    logError(
     `[DownloadAPI] Relay task ${taskId} not resumable (status=${current?.status ?? "missing"}, gid=${current?.aria2Gid ?? "none"}); skipping without touching tempDir`,
    );
    return;
   }
   gid = current.aria2Gid;
   metadataGid = relayMetadataGid(current.transferManifest);
   await ensureAria2Daemon();
   if (urls.some(isMagnetLink)) {
    const content = await relayContentStatus(gid);
    if (["active", "waiting", "paused"].includes(content.status.status)) {
     trackerEgress = await prepareTrackerEgress(urls);
     signal?.throwIfAborted();
     await changeOption(content.gid, trackerEgress.options);
    }
   }
   await fs.mkdir(tempDir, { recursive: true });
  }

  let done = false;
  let torrentFiles: Map<string, string> | undefined;
  let elapsed = 0;
  const maxWait = 7200;
  // Seconds the user has kept the task paused: not part of the two-hour budget, but not for ever either
  // (a paused task holds one of the worker's places).


  while (!done && elapsed < maxWait) {
   await new Promise((r) => setTimeout(r, 5000));
   elapsed += 5;

   // Lease lost mid-transfer: stop polling and return WITHOUT marking the row
   // terminal, leaving the aria2 download running. A reclaiming worker resumes
   // by the stored gid (the "not PENDING" branch above). Marking FAILED here
   // would race that resume and surface a spurious failure to the user.
   if (signal?.aborted) {
    logError(`[DownloadAPI] Relay task ${taskId} lease lost; pausing poll for reclaim`);
    return;
   }

   try {
    // Stop if cancelled/terminal while polling.
    const current = await prisma.downloadTask.findUnique({
     where: { id: taskId },
     select: { status: true, aria2Gid: true, transferManifest: true, updatedAt: true },
    });
    if (!current || current.status === "CANCELLED" || current.status === "FAILED" || current.status === "COMPLETED") {
     return;
    }

    // Paused by the user (the row goes back to PENDING): the download is stopped in aria2, the wait does not
    // count against the two-hour budget, and a task left paused for a day is given up.
    if (current.status === "PENDING") {
     elapsed -= 5;
     if (relayPauseDeadline(current) <= Date.now()) {
      const expired = await update({ where: { id: taskId, status: "PENDING", updatedAt: current.updatedAt }, data: { status: "FAILED", errorMessage: t("backend.downloads.relayPausedTooLong") } });
      if (!expired.count) continue;
      try { await removeDownload(gid, true); } catch { /* terminal cleanup retries */ }
      await cleanupTemp(tempDir);
      return;
     }
     continue;
    }
    // Pause can persist the content GID before this polling worker observes metadata completion.
    if (current.aria2Gid && current.aria2Gid !== gid && relayMetadataGid(current.transferManifest) === gid) {
     metadataGid = gid;
     gid = current.aria2Gid;
     if (ownedGid) ownedGid = gid;
    }

    const { gid: contentGid, status: st } = await relayContentStatus(gid);
    if (gid !== contentGid) {
     const advanced = await update({
      where: { id: taskId, aria2Gid: gid, status: "RUNNING" },
      data: { aria2Gid: contentGid, transferManifest: { ...relayState(current.transferManifest), metadataGid: metadataGid ?? gid, phase: "dispatched" } },
     });
     if (!advanced.count) continue;
     metadataGid ??= gid;
     gid = contentGid;
     if (ownedGid) ownedGid = gid;
    }
    const progress = buildProgressText(st);
    await update({
     where: { id: taskId, status: "RUNNING" },
     data: { progress, completedBytes: st.completedLength, totalBytes: st.totalLength, downloadSpeed: st.downloadSpeed },
    });

    // A torrent announces its size early. Hold it to the creator's limits and to the disk it is written to now,
    // not after hours of downloading (the limits used to be checked only once everything had arrived).
    if (st.status !== "complete" && st.status !== "error" && st.status !== "removed" && Number(st.totalLength) > 0) {
     const problem = await relayCapacityProblem(Number(st.totalLength), Number(st.completedLength) || 0, limits, tempDir, st.files);
     if (problem) {
      const failed = await update({ where: { id: taskId, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED", errorMessage: problem } });
      if (!failed.count) return;
      try { await removeDownload(gid, true); } catch { /* terminal cleanup retries */ }
      if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "failed", problem, teamId).catch((err) => { notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) }); });
      await cleanupTemp(tempDir);
      return;
     }
    }

    if (st.status === "complete") {
     if (urls.some(isMagnetLink)) {
      // Only the completed payload has a torrent info dictionary and selected data files.
      if (!st.bittorrent?.info?.name) throw new Error("aria2 completed metadata without a content download");
      torrentFiles = new Map(st.files.filter(file => file.selected === "true").map(file => {
       if (file.completedLength !== file.length || !/^\d+$/.test(file.length)) throw new Error("Incomplete torrent file");
       return [path.resolve(file.path), file.length];
      }));
      if (!torrentFiles.size) throw new Error("Missing torrent content");
     }
     done = true;
    } else if (st.status === "error" || st.status === "removed") {
     // "removed" is also what a user cancel looks like from here: the row is
     // already CANCELLED then, and the miss below keeps the failure notice
     // from being sent on top of the cancellation.
     const failed = await update({
      where: { id: taskId, status: "RUNNING" },
      data: { status: "FAILED", errorMessage: apiCopy("apiCopy.aria2.download.failed.3098e047", { v0: String(st.status) }) },
     });
     if (!failed.count) return;
     if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "failed", `aria2 download failed: ${st.status}`, teamId).catch((err) => { notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) }); });
     await cleanupTemp(tempDir);
     return;
     }
   } catch (err) {
    if (signal?.aborted || err instanceof LeaseLostError) throw err;
    logError("[DownloadAPI] aria2 status poll failed:", err);
    const failed = await update({
     where: { id: taskId, status: "RUNNING" },
     data: { status: "FAILED", errorMessage: t("backend.downloads.relayStatusVerificationFailed") },
    });
    if (!failed.count) return;
    if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "failed", t("backend.downloads.relayStatusVerificationFailed"), teamId).catch((notifyError) => { notifyLogger.warn("notifyDownloadResult failed", { error: notifyError instanceof Error ? notifyError.message : String(notifyError) }); });
    try { await removeDownload(gid, true); } catch { /* best effort */ }
    await cleanupTemp(tempDir);
    return;
   }
  }

  if (!done) {
   const failed = await update({ where: { id: taskId, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED", errorMessage: apiCopy("apiCopy.download.timed.out.2.hour.limit.1edecc2e") } });
   if (!failed.count) return;
   try { await removeDownload(gid, true); } catch { /* terminal cleanup retries */ }
   if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "failed", { key: "notification.reason.downloadTimedOut" }, teamId).catch((err) => { notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) }); });
   await cleanupTemp(tempDir);
   return;
  }

  await update({ where: { id: taskId, status: "RUNNING" }, data: { progress: t("backend.downloads.progress.transferring") } });

  const listed = await listRelayFiles(tempDir, "", torrentFiles);
  const filesToTransfer = torrentFiles ? listed.filter(name => torrentFiles.has(path.resolve(tempDir, name))) : listed;
  if (torrentFiles && filesToTransfer.length !== torrentFiles.size) throw new Error("Missing torrent content");

  if (filesToTransfer.length === 0) {
   const failed = await update({ where: { id: taskId, status: "RUNNING" }, data: { status: "FAILED", errorMessage: apiCopy("apiCopy.download.completed.but.file.not.found.191e1079") } });
   if (!failed.count) return;
   if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "failed", { key: "notification.reason.downloadFileMissing" }, teamId).catch((err) => { notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) }); });
   await cleanupTemp(tempDir);
   return;
  }

  const customName = normalizeDownloadFileName(fileName);
  if (customName && filesToTransfer.length !== 1) throw new DownloadSourceRejectedError(t("backend.downloads.multiFileName"));
  const files: TransferManifest["files"] = [];
  for (const f of filesToTransfer) {
   signal?.throwIfAborted();
   const local = path.join(tempDir, ...f.split("/"));
   const stat = await fs.stat(local);
   if (torrentFiles && String(stat.size) !== torrentFiles.get(path.resolve(local))) throw new Error("Incomplete torrent file");
   files.push({ name: customName ?? f, ...(customName && customName !== f ? { sourceName: f } : {}), size: stat.size, sha256: await hashTransferFile(local, signal) });
  }
  // Sizes are known now, before anything reaches the VPS: hold them to the
  // creator's per-file limit and what the quota has left.
  if (limits && relayExceedsLimits(files, limits)) {
   throw new DownloadSourceRejectedError(t("backend.downloads.storageLimitExceeded"));
  }
  const manifest = parseTransferManifest({ version: 1, files, metadataGid, agentRootIdentity: server.agentRootIdentity })!;
  const journaled = await update({
   where: { id: taskId, status: "RUNNING" },
   data: { transferManifest: toJsonDto(manifest) },
  });
  if (!journaled.count) return;
  preparedManifest = manifest;
  await publishRelayFiles(taskId, server, tempDir, targetPath, manifest, signal, claim);
  if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "completed", undefined, teamId).catch((err) => { notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) }); });

  await cleanupTemp(tempDir);
 } catch (error) {
  logError("[DownloadAPI] Relay download execution failed:", error);
  // Preserve the durable manifest and local files for a replacement worker.
  // A lost lease must never publish, delete data or mark another owner's task failed.
  if (signal?.aborted || error instanceof LeaseLostError || error instanceof RelayLaunchUnconfirmed) throw error;
  if (preparedManifest) throw error;
  // Force-remove the download we started so a mid-dispatch throw (e.g. the
  // gid-persist updateMany failing right after addUri) can't orphan a live
  // aria2 job. Best-effort; never masks the original error.
  try {
   const publicError = error instanceof DownloadSourceRejectedError ? error.message : getPublicAria2Error(error);
   const failed = await update({ where: { id: taskId, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED", errorMessage: publicError } });
   if (!failed.count) return;
   if (ownedGid) await removeDownload(ownedGid, true).catch(() => {});
   await cleanupTemp(tempDir);
   if (userId) notifyDownloadResult(userId, downloadNotificationSource(urls[0]!), "failed", publicError, teamId).catch((err) => { notifyLogger.warn("notifyDownloadResult failed", { error: err instanceof Error ? err.message : String(err) }); });
  } catch (err) { if (err instanceof LeaseLostError) throw err; logError("[DownloadAPI] Failed to update task status after relay failure:", err); }
 } finally { trackerEgress?.close(); }
}
