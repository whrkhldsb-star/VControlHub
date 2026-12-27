import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { Prisma } from "@prisma/client";
import { removeDownload } from "@/lib/aria2/service";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { downloadSourceLabel } from "@/lib/text/download-source";
import { relayTempDir } from "@/lib/runtime/platform-paths";
import { execRemoteCommand, buildSshParamsFromServer } from "@/lib/ssh/client";
import { directEndpointChanged } from "./direct-identity";
import { DownloadOutcomeError } from "./outcome-error";
import { cleanupTemp } from "./execution";
import { deriveDownloadFileNameFromUrl } from "./helpers";
import { cancelDownloadAttempt, captureDownloadAttempt } from "./job-link";
import { reconcileDirectTask } from "./reconcile";
import { reconcileTerminalRelay } from "./relay-cleanup";
import { relayContentStatus } from "./relay-status";
import { buildDirectDownloadStopCommand, parseDirectDownloadStopResult } from "./remote-command";
import { requireDownloadTask } from "./route-helpers";
import { downloadHistoryRemovable, parseTransferManifest, relayCleanupConfirmed } from "./transfer-manifest";

export async function cancelDownloadTask(session: SessionPayload, taskId: string, purge: boolean, locale: Locale) {
  const task = await requireDownloadTask(session, taskId, "delete", locale);
  const auditDetail = { taskId, serverId: task.serverId, url: downloadSourceLabel(task.url) };

  if (purge) {
    if (task.status === "RUNNING" || task.status === "PENDING") {
      throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.cancelActiveFirst", locale));
    }
    if ((task.relayMode || task.aria2Gid || task.agentStorageNodeId || task.transferManifest) && !relayCleanupConfirmed(task.transferManifest)) {
      if (!await reconcileTerminalRelay(taskId)) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.finishingTransfer", locale));
    }
    const purged = await prisma.downloadTask.deleteMany({ where: { id: taskId, status: task.status, ...downloadHistoryRemovable } });
    if (!purged.count) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.finishingTransfer", locale));
    await auditUserAction(session.userId, "download.purge", auditDetail, undefined, task.teamId);
    return { success: true, purged: true };
  }

  if (task.status === "CANCELLED") {
    return { success: true };
  }
  if (task.status !== "PENDING" && task.status !== "RUNNING") {
    throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNoLongerActive", locale));
  }

  const reason = encodeStructuredMessage({ code: "apiDownloads.userCancelled" });
  const finishCancel = async () => {
    await auditUserAction(session.userId, "download.cancel", auditDetail, undefined, task.teamId);
    return { success: true };
  };

  // Once the immutable manifest is committed, the verified files are being
  // published. Cancellation and journaling compete on this same row.
  if (task.relayMode || task.agentStorageNodeId || task.aria2Gid) {
    if (parseTransferManifest(task.transferManifest)) {
      throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.finishingTransfer", locale));
    }
    const cancelled = await cancelDownloadAttempt(task, session, reason, {
      transferManifest: { equals: task.transferManifest ?? Prisma.DbNull }, status: { in: ["PENDING", "RUNNING"] },
    });
    if (!cancelled) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNoLongerActive", locale));
    if (cancelled.aria2Gid) {
      let gid = cancelled.aria2Gid;
      if (task.url.startsWith("magnet:?")) {
        try {
          gid = (await relayContentStatus(gid)).gid;
        } catch (error) {
          logError("[DownloadAPI] Could not resolve magnet content; stopping the recorded download:", error);
        }
      }
      try {
        await removeDownload(gid, true);
      } catch (err) {
        logError("[DownloadAPI] Failed to remove aria2 download after cancelling the task:", err);
      }
    }
    await cleanupTemp(relayTempDir(taskId));
    return finishCancel();
  }

  const attempt = await captureDownloadAttempt(task);
  let status = task.status;
  let launch = task.transferManifest;
  if (status === "PENDING") {
    // A worker that has not claimed the task yet can no longer start it.
    if (await cancelDownloadAttempt(task, session, reason, { status: "PENDING" }, attempt)) return finishCancel();
    // The worker claimed it meanwhile: it may already be starting the
    // remote process, so cancel it as a running task.
    const current = await prisma.downloadTask.findUnique({ where: { id: taskId }, select: { status: true, relayMode: true, transferManifest: true } });
    if (current?.relayMode) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.finishingTransfer", locale));
    if (current?.status === "CANCELLED") return { success: true };
    if (current?.status !== "RUNNING") {
      throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNoLongerActive", locale));
    }
    status = "RUNNING";
    launch = current.transferManifest;
  }

  if (status === "RUNNING") {
    if (task.directStorageNodeId && !task.server.storageNode) {
      throw new DownloadOutcomeError("CONFLICT", t("backend.downloads.taskStorageMissing", locale));
    }
    if (directEndpointChanged({ server: task.server, transferManifest: launch })) throw new DownloadOutcomeError("CONFLICT", t("backend.downloads.storageEndpointMismatch", locale));
    // Always ask the server, with or without a stored pid: the remote
    // process records its own identity and may be running even when the
    // controller never stored the pid. Only a confirmed stop (no download
    // process left) may mark the task cancelled; otherwise it stays
    // RUNNING and the user can cancel again.
    let stopped = null;
    try {
      const sshParams = await buildSshParamsFromServer(
        task.server,
        task.server.sshKey,
        task.server.teamId,
      );
      stopped = parseDirectDownloadStopResult(await execRemoteCommand({
        ...sshParams,
        command: buildDirectDownloadStopCommand(task.id, task.targetPath, { cancel: true, fileName: task.fileName || deriveDownloadFileNameFromUrl(task.url) || "download" }),
        timeout: 20000,
      }));
    } catch (err) {
      logError("[DownloadAPI] Failed to kill remote process:", err);
    }
    if (stopped === "PUBLISHED") {
      const result = await reconcileDirectTask(task);
      const finalStatus = result === "completed" ? "COMPLETED"
        : (await prisma.downloadTask.findUnique({ where: { id: taskId }, select: { status: true } }))?.status;
      throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNoLongerActive", locale), { status: finalStatus });
    }
    if (!stopped) {
      throw new DownloadOutcomeError("EXTERNAL_SERVICE_ERROR", t("apiDownloads.remoteProcessCancelFailed", locale));
    }
  }

  const cancelled = await cancelDownloadAttempt(task, session, reason, {
    status: { in: ["PENDING", "RUNNING"] },
    ...(launch != null && { transferManifest: { equals: launch } }),
  }, attempt);
  if (!cancelled) {
    throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNoLongerActive", locale));
  }
  return finishCancel();
}
