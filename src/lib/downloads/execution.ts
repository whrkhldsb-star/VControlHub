/**
 * Download execution strategies — aria2 relay and direct download.
 */

import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { lockDownloadClaim, updateClaimedDownload, type DownloadClaim } from "./claim";
import { DownloadBandwidthBusy, startDownload } from "./bandwidth";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { prepareTrackerEgress } from "./tracker-egress";
import { relayContentStatus } from "./relay-status";
import { receiveAgentHttpDownload } from "./agent-relay";
import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import { isRecord } from "@/lib/type-guards";
import {
  Aria2GidNotFoundError,
  ensureAria2Daemon, addUri, changeOption, tellStatus, removeDownload,
  publicAria2ErrorCode,
} from "@/lib/aria2/service";
import { toJsonDto } from "@/lib/format/bigint-json";
import fs from "fs/promises";
import path from "path";
import { normalizeDownloadFileName, isMagnetLink } from "@/lib/downloads/helpers";
import type { StorageWriteCapacity } from "@/lib/storage";
import { relayTempDir } from "@/lib/runtime/platform-paths";
import { randomBytes } from "node:crypto";
import {
  RELAY_INACTIVITY_MS, relayState, relayMetadataGid, relayPausedUntil, relayPauseOver,
  hashTransferFile, parseTransferManifest, type TransferManifest,
} from "./transfer-manifest";
import { pinHttpSourceForAria2, resolveDownloadRedirects } from "@/lib/downloads/redirect-chain";
import { loadDownloadTeamId, type DownloadServer, DownloadSourceRejectedError } from "./execution-context";
import {
  listRelayFiles, relayExceedsLimits,
  publishSftpDownloadFile, publishRelayFiles, cleanupTemp,
} from "./relay-publication";
import { notifyRelayResult, pollRelayUntilComplete, type RelayRun } from "./relay-poll";
import { relayDeferred } from "./relay-scheduling";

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

type RelayReservation = ReturnType<typeof relayState>;

/**
 * Start the aria2 download for a task this worker just claimed (or whose reserved gid aria2 never saw).
 * Returns false when the task moved on before its gid could be recorded.
 */
async function startRelayDownload(run: RelayRun, reservedGid: string, reservation: RelayReservation): Promise<boolean> {
  const { urls, signal } = run;
  await ensureAria2Daemon();
  // Fresh claim — we own this task; start the download.
  await fs.mkdir(run.tempDir, { recursive: true });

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
  if (urls.some(isMagnetLink)) run.trackerEgress = await prepareTrackerEgress(resolvedUrls);
  const options: Record<string, string> = {
    ...run.trackerEgress?.options,
    gid: reservedGid, dir: run.tempDir,
    "seed-time": "0",
    "max-redirect": "0",
    ...pinnedOptions,
  };
  if (run.maxSpeedKb) options["max-download-limit"] = `${run.maxSpeedKb}K`;

  signal?.throwIfAborted();
  try { run.gid = await addUri(run.trackerEgress?.uris ?? resolvedUrls, options); }
  catch { throw new RelayLaunchUnconfirmed(); }
  run.ownedGid = run.gid;
  if (run.gid !== reservedGid) throw new Error("Aria2 did not honor the reserved gid");
  return recordRelayLaunch(run, reservedGid, reservation.deadline ?? Date.now() + RELAY_INACTIVITY_MS);
}

/**
 * Record that aria2 accepted the launch. The user can pause the reserved gid as soon as aria2 knows it, before this
 * write: the task is PENDING again then and stays paused, with the deadline and progress text its pause wrote.
 */
async function recordRelayLaunch(run: RelayRun, reservedGid: string, deadline: number) {
  run.signal?.throwIfAborted();
  return prisma.$transaction(async tx => {
    await lockDownloadClaim(tx, run.claim);
    run.signal?.throwIfAborted();
    const [row] = await tx.$queryRaw<{ status: string; transferManifest: unknown }[]>`
   SELECT status, "transferManifest" FROM download_tasks
   WHERE id = ${run.taskId} AND "aria2Gid" = ${reservedGid} AND status IN ('RUNNING', 'PENDING') FOR UPDATE`;
    if (!row) return false;
    if (relayState(row.transferManifest).phase === "resumePending") return true;
    const launched = { phase: "dispatched", deadline };
    await tx.downloadTask.update({ where: { id: run.taskId }, data: row.status === "PENDING"
        ? { transferManifest: { ...relayState(row.transferManifest), ...launched, pausedUntil: relayPausedUntil(row.transferManifest) } }
        : { transferManifest: launched, progress: encodeStructuredMessage({ code: "backend.downloads.progress.relayInProgress" }) } });
    return true;
  });
}

type RelayTaskRow = { status: string; aria2Gid: string | null; transferManifest: unknown } | null;

/**
 * Not PENDING — a retry or concurrent tick. Resume the download already
 * started by the original dispatch (reuse its gid); never start a duplicate
 * and never wipe the shared tempDir a live sibling worker may be writing to.
 * Returns false when there is nothing left to poll.
 */
async function resumeRelayDownload(run: RelayRun, current: RelayTaskRow): Promise<boolean | ReturnType<typeof relayDeferred>> {
  const { taskId, urls } = run;
  if (current?.status === "RUNNING") run.preparedManifest = parseTransferManifest(current.transferManifest);
  if (run.preparedManifest) {
    await publishRelayFiles(taskId, run.server, run.tempDir, run.targetPath, run.preparedManifest, run.signal, run.claim);
    notifyRelayResult(run, "completed");
    await cleanupTemp(run.tempDir);
    return false;
  }
  // RUNNING with a gid resumes; PENDING with a gid is paused by the user and
  // waits in the poll loop until it is resumed or given up on.
  if (current?.status === "RUNNING" && !current.aria2Gid) throw new Error("Running relay has no recorded gid");
  if (!current || (current.status !== "RUNNING" && current.status !== "PENDING") || !current.aria2Gid) {
    logError(
      `[DownloadAPI] Relay task ${taskId} not resumable (status=${current?.status ?? "missing"}, gid=${current?.aria2Gid ?? "none"}); skipping without touching tempDir`,
    );
    return false;
  }
  run.gid = current.aria2Gid;
  run.metadataGid = relayMetadataGid(current.transferManifest);
  if (current.status === "PENDING") return true;
  await ensureAria2Daemon();
  if (urls.some(isMagnetLink)) {
    const content = await relayContentStatus(run.gid);
    if (["active", "waiting", "paused"].includes(content.status.status)) {
      try {
        run.trackerEgress = await prepareTrackerEgress(urls, undefined, content.gid);
      } catch (error) {
        // A retiring owner may still be closing the callback that this GID
        // announces to. Keep the task and the daemon's original endpoint.
        if (run.claim && isRecord(error) && (error.code === "EADDRINUSE" || error.code === "EAGAIN")) return relayDeferred();
        throw error;
      }
      run.signal?.throwIfAborted();
      await changeOption(content.gid, run.trackerEgress.options);
    }
  }
  await fs.mkdir(run.tempDir, { recursive: true });
  return true;
}

/**
 * Claim BEFORE starting the aria2 download. Historically addUri ran first and
 * the PENDING→RUNNING CAS ran second: a retry (maxAttempts=3) or a concurrent
 * tick would then (1) spawn a *duplicate* aria2 download into the shared
 * tempDir and (2) on the CAS miss call cleanupTemp() — wiping the tempDir out
 * from under the still-active first download. Claiming first makes the side
 * effect exclusive to the winner; a loser resumes by the stored gid instead.
 * A paused task is PENDING too, but carries its gid: a reclaim must
 * continue it, not start a second aria2 download into the same tempDir.
 * Returns false when there is nothing left to poll.
 */
async function claimRelayDownload(run: RelayRun) {
  let reservedGid = randomBytes(8).toString("hex");
  run.signal?.throwIfAborted();
  const claimed = await startDownload(run.claim, run.signal, run.maxSpeedKb, {
    where: { id: run.taskId, status: "PENDING", aria2Gid: null },
    data: { status: "RUNNING", aria2Gid: reservedGid, transferManifest: { phase: "reserved", deadline: Date.now() + RELAY_INACTIVITY_MS }, progress: encodeStructuredMessage({ code: "backend.downloads.progress.relayStarting" }) },
  });

  run.maxSpeedKb = claimed.maxSpeedKb;
  const current = claimed.count ? null : await prisma.downloadTask.findUnique({
    where: { id: run.taskId }, select: { status: true, aria2Gid: true, transferManifest: true },
  });
  // Finish a reclaimed pause before entering the poll loop. A resume racing
  // this decision must come through a fresh claim and rebuild its callbacks.
  if (run.claim && current?.status === "PENDING" && current.aria2Gid && !relayPauseOver(current.transferManifest)) {
    return relayDeferred();
  }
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
  return start ? startRelayDownload(run, reservedGid, reservation) : resumeRelayDownload(run, current);
}

/** Hash what arrived, journal the manifest and publish it to the target. */
async function publishCompletedRelay(run: RelayRun, torrentFiles: Map<string, string> | undefined) {
  const { taskId, tempDir, signal, limits } = run;
  await run.update({ where: { id: taskId, status: "RUNNING" }, data: { progress: encodeStructuredMessage({ code: "backend.downloads.progress.transferring" }) } });

  const listed = await listRelayFiles(tempDir, "", torrentFiles);
  const filesToTransfer = torrentFiles ? listed.filter(name => torrentFiles.has(path.resolve(tempDir, name))) : listed;
  if (torrentFiles && filesToTransfer.length !== torrentFiles.size) throw new Error("Missing torrent content");

  if (filesToTransfer.length === 0) {
    const failed = await run.update({ where: { id: taskId, status: "RUNNING" }, data: { status: "FAILED", errorMessage: encodeStructuredMessage({ code: "apiCopy.download.completed.but.file.not.found.191e1079" }) } });
    if (!failed.count) return;
    notifyRelayResult(run, "failed", { key: "notification.reason.downloadFileMissing" });
    await cleanupTemp(tempDir);
    return;
  }

  const customName = normalizeDownloadFileName(run.fileName);
  if (customName && filesToTransfer.length !== 1) throw new DownloadSourceRejectedError(encodeStructuredMessage({ code: "backend.downloads.multiFileName" }));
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
    throw new DownloadSourceRejectedError(encodeStructuredMessage({ code: "backend.downloads.storageLimitExceeded" }));
  }
  const manifest = parseTransferManifest({ version: 1, files, metadataGid: run.metadataGid, agentRootIdentity: run.server.agentRootIdentity })!;
  const journaled = await run.update({
    where: { id: taskId, status: "RUNNING" },
    data: { transferManifest: toJsonDto(manifest) },
  });
  if (!journaled.count) return;
  run.preparedManifest = manifest;
  await publishRelayFiles(taskId, run.server, tempDir, run.targetPath, manifest, signal, run.claim);
  notifyRelayResult(run, "completed");

  await cleanupTemp(tempDir);
}

/** A relay that threw: fail the task unless another owner may still finish it. */
async function failRelay(run: RelayRun, error: unknown) {
  logError("[DownloadAPI] Relay download execution failed:", error instanceof Error ? localizeStoredSentence(error.message, "en") : error);
  // Preserve the durable manifest and local files for a replacement worker.
  // A lost lease must never publish, delete data or mark another owner's task failed.
  if (run.signal?.aborted || error instanceof LeaseLostError || error instanceof RelayLaunchUnconfirmed) throw error;
  if (run.preparedManifest) throw error;
  // Force-remove the download we started so a mid-dispatch throw (e.g. the
  // gid-persist updateMany failing right after addUri) can't orphan a live
  // aria2 job. Best-effort; never masks the original error.
  try {
    const publicError = error instanceof DownloadSourceRejectedError ? error.message : encodeStructuredMessage({ code: publicAria2ErrorCode(error) });
    const failed = await run.update({ where: { id: run.taskId, status: { in: ["PENDING", "RUNNING"] } }, data: { status: "FAILED", errorMessage: publicError } });
    if (!failed.count) return;
    if (run.ownedGid) await removeDownload(run.ownedGid, true).catch(() => {});
    await cleanupTemp(run.tempDir);
    notifyRelayResult(run, "failed", publicError);
  } catch (err) { if (err instanceof LeaseLostError) throw err; logError("[DownloadAPI] Failed to update task status after relay failure:", err); }
}

export async function executeAria2RelayDownload(input: {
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
  stagedHttp?: boolean;
  claim?: DownloadClaim;
}) {
  const { taskId, server, urls, targetPath, fileName, maxSpeedKb, userId, signal, limits, stagedHttp = false, claim } = input;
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
  const run: RelayRun = {
    taskId, server, urls, targetPath, fileName, maxSpeedKb, userId, signal, limits, claim,
    update: (args) => updateClaimedDownload(claim, signal, args),
    tempDir: relayTempDir(taskId),
    teamId: await loadDownloadTeamId(taskId),
    gid: "",
    ownedGid: null,
    preparedManifest: null,
  };
  try {
    const claimed = await claimRelayDownload(run);
    if (!claimed) return;
    if (claimed !== true) return claimed;
    const completion = await pollRelayUntilComplete(run);
    if (!completion) return;
    if ("deferUntil" in completion) return completion;
    await publishCompletedRelay(run, completion.torrentFiles);
  } catch (error) {
    if (error instanceof DownloadBandwidthBusy) throw error;
    await failRelay(run, error);
  } finally { run.trackerEgress?.close(); }
}
