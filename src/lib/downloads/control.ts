import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { changeGlobalOption, changeOption, ensureAria2Daemon, pauseDownload } from "@/lib/aria2/service";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, lockLiveCustomer } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { AppError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { buildSshParamsFromServer } from "@/lib/ssh/client";
import { publicDownloadText } from "./dto";
import { directEndpointChanged, directLaunchReceipt } from "./direct-identity";
import { changeRelaySpeed, DownloadBandwidthBusy } from "./bandwidth";
import { DownloadOutcomeError } from "./outcome-error";
import { completeDirectDownload } from "./direct-publication";
import { enqueueDownloadExecutionJob } from "./execution-worker";
import { downloadAuthority } from "./execution-context";
import { captureDownloadAttempt, downloadExecutor, findRunnableDownloadJob } from "./job-link";
import { isMagnetLink, mapAria2RelayStatus } from "./helpers";
import { directProgress, probeDirectDownloadRemote } from "./reconcile";
import { relayContentStatus } from "./relay-status";
import { liveRelayProgress, waitingForTurn, withRelayControl } from "./relay-scheduling";
import { requireDownloadTask, taskDownloadAccess } from "./route-helpers";
import { RELAY_INACTIVITY_MS, RELAY_PAUSE_MS, parseTransferManifest, relayMetadataGid, relayPausedUntil, relayPauseOver, relayState, relayPauseReceipt } from "./transfer-manifest";

export const patchDownloadSchema = z.object({
  taskId: z.string().optional(),
  action: z.enum(["pause", "resume", "refresh"]).optional(),
  maxSpeedKb: z.number().int().min(0).max(10_000_000).optional(),
  globalMaxSpeedKb: z.number().int().min(0).max(10_000_000).optional(),
});

type DownloadTask = Awaited<ReturnType<typeof requireDownloadTask>>;

const activeStatuses: DownloadTask["status"][] = ["PENDING", "RUNNING"];

function whileActive(taskId: string) {
  return { id: taskId, status: { in: activeStatuses } };
}

function relaySnapshot(task: DownloadTask) {
  return {
    id: task.id, status: task.status, aria2Gid: task.aria2Gid,
    transferManifest: { equals: task.transferManifest ?? Prisma.DbNull },
  };
}

async function currentOutcome(taskId: string, locale: Locale, conflict = false) {
  const row = await prisma.downloadTask.findUnique({ where: { id: taskId }, select: { status: true, progress: true, url: true } });
  if (!row) throw new NotFoundError(t("apiDownloads.taskNotFound", locale));
  const outcome = { status: row.status, progress: publicDownloadText(row.progress, locale, row.url) };
  if (conflict) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNoLongerActive", locale), outcome);
  return outcome;
}

export async function controlDownloadTask(session: SessionPayload, body: z.infer<typeof patchDownloadSchema>, locale: Locale) {
  if (body.taskId && (body.action === "pause" || body.action === "resume")) {
    return withRelayControl(body.taskId, () => applyDownloadControl(session, body, locale));
  }
  return applyDownloadControl(session, body, locale);
}

async function applyDownloadControl(session: SessionPayload, body: z.infer<typeof patchDownloadSchema>, locale: Locale) {
  const { taskId, action, maxSpeedKb, globalMaxSpeedKb } = body;

  // Global speed limit
  if (globalMaxSpeedKb !== undefined) {
    // One aria2 daemon serves every customer, and this option is process-wide: a customer's administrator
    // (storage:manage-node) could otherwise throttle everyone else's downloads or lift the platform's limit.
    if (!isGlobalTeamManager(session) || !sessionHasPermission(session, "storage:manage-node")) {
      throw new ForbiddenError(t("apiDownloads.missingGlobalSpeedPermission", locale));
    }
    try {
      await ensureAria2Daemon();
      await changeGlobalOption({
        "max-overall-download-limit": `${globalMaxSpeedKb}K`,
      });
      return { success: true };
    } catch (err) {
      logError("[DownloadAPI] Global speed limit failed:", err);
      throw new DownloadOutcomeError("INTERNAL_ERROR", t("apiDownloads.setGlobalSpeedFailed", locale));
    }
  }

  if (!taskId)
    throw new ValidationError(t("apiDownloads.missingTaskId", locale));

  const task = await requireDownloadTask(session, taskId, "write", locale);
  const active = activeStatuses.includes(task.status);

  // Per-task speed limit
  if (maxSpeedKb !== undefined && task.aria2Gid) {
    if (!active) {
      throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNotActive", locale));
    }
    try {
      await ensureAria2Daemon();
      const targetGid = task.url && isMagnetLink(task.url)
        ? (await relayContentStatus(task.aria2Gid)).gid
        : task.aria2Gid;
      const changed = await changeRelaySpeed(task, maxSpeedKb, async speed => {
        await changeOption(targetGid, { "max-download-limit": `${speed}K` });
      });
      if (!changed) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNotActive", locale));
      return { success: true };
    } catch (err) {
      if (err instanceof DownloadOutcomeError) throw err;
      if (err instanceof DownloadBandwidthBusy) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.bandwidthBusy", locale));
      logError("[DownloadAPI] Per-task speed limit failed:", err);
      throw new AppError({ code: "INTERNAL_ERROR", message: t("apiDownloads.setSpeedFailed", locale), status: 500 });
    }
  }

  // Pause, resume and refresh act on a download still in progress only. A
  // finished task keeps its aria2 gid, and aria2 reports it "complete":
  // a refresh used to turn a COMPLETED relay task back into RUNNING, and a
  // cancelled one into FAILED. Each write is also conditional, so a task
  // that finishes between the read above and the write keeps its outcome.
  if ((action === "pause" || action === "resume") && task.aria2Gid && !active) {
    throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.taskNotActive", locale));
  }

  if (action === "pause" && task.aria2Gid) {
    if (parseTransferManifest(task.transferManifest)) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.finishingTransfer", locale));
    if (task.status === "PENDING") return currentOutcome(taskId, locale);
    let contentGid = task.aria2Gid;
    try {
      const live = (task.url && isMagnetLink(task.url)) || waitingForTurn(task.transferManifest)
        ? await relayContentStatus(task.aria2Gid) : null;
      contentGid = live?.gid ?? task.aria2Gid;
      if (live?.status.status !== "paused") await pauseDownload(contentGid);
    } catch (err) {
      logError("[DownloadAPI] Failed to pause aria2 download:", err);
      throw new DownloadOutcomeError("EXTERNAL_SERVICE_ERROR", t("apiDownloads.pauseFailed", locale));
    }
    const pausedUntil = Date.now() + RELAY_PAUSE_MS;
    const pause = (previous: typeof task.transferManifest, previousGid: string) => prisma.downloadTask.updateMany({
      where: { id: taskId, jobId: task.jobId, status: "RUNNING", aria2Gid: previousGid, transferManifest: { equals: previous ?? Prisma.DbNull } },
      data: { status: "PENDING", aria2Gid: contentGid, transferManifest: {
        ...relayPauseReceipt(previous, pausedUntil),
        ...(contentGid !== task.aria2Gid ? { metadataGid: relayMetadataGid(previous) ?? task.aria2Gid!, receivedBytes: "0" } : {}),
      }, progress: encodeStructuredMessage({ code: "apiDownloads.paused" }) },
    });
    let changed = await pause(task.transferManifest, task.aria2Gid);
    if (!changed.count) {
      // A poll may have recorded new bytes or the metadata-to-payload handoff while aria2 answered.
      const live = await prisma.downloadTask.findUnique({ where: { id: taskId }, select: { jobId: true, status: true, aria2Gid: true, transferManifest: true } });
      if (live?.jobId === task.jobId && live?.status === "RUNNING" && live.aria2Gid === contentGid
        && (contentGid === task.aria2Gid || relayMetadataGid(live.transferManifest) === task.aria2Gid)
        && !parseTransferManifest(live.transferManifest)) changed = await pause(live.transferManifest, contentGid);
    }
    if (!changed.count) return currentOutcome(taskId, locale, true);
    return { success: true };
  }

  if (action === "resume" && task.aria2Gid) {
    if (task.status === "RUNNING" && waitingForTurn(task.transferManifest)) return { success: true };
    if (task.status === "PENDING" && relayPauseOver(task.transferManifest)) return currentOutcome(taskId, locale, true);
    const attempt = await captureDownloadAttempt(task);
    // Check the GID for immediate feedback. Only an admitted worker may restart
    // the engine, after rechecking access and rebuilding its tracker callback.
    const live = await relayContentStatus(task.aria2Gid).catch(() => null);
    if (!live || live.status.status === "removed" || live.status.status === "error") {
      throw new DownloadOutcomeError("EXTERNAL_SERVICE_ERROR", t("apiDownloads.unpauseFailed", locale));
    }
    if (task.status === "RUNNING" && live.status.status !== "paused") return { success: true };
    if (parseTransferManifest(task.transferManifest)) throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.finishingTransfer", locale));
    const resumed = await prisma.$transaction(async tx => {
      if (task.teamId) await lockLiveCustomer(tx, task.teamId);
      // Lock in the worker's order (executor, then detail), including cancellation.
      if (task.jobId) await tx.$queryRaw`SELECT id FROM jobs WHERE id = ${task.jobId} FOR NO KEY UPDATE`;
      if (task.status === "PENDING" && relayPauseOver(task.transferManifest)) return false;
      const now = new Date();
      const changed = await tx.downloadTask.updateMany({
        where: { ...relaySnapshot(task), ...attempt.where },
        data: {
          status: "RUNNING", progress: encodeStructuredMessage({ code: "apiDownloads.resuming" }),
          transferManifest: {
            ...relayState(task.transferManifest), phase: "resumePending",
            pausedUntil: relayPausedUntil(task.transferManifest) ?? now.getTime() + RELAY_PAUSE_MS,
            deadline: now.getTime() + RELAY_INACTIVITY_MS,
          },
        },
      });
      if (!changed.count) return false;
      const executor = await findRunnableDownloadJob(tx, attempt.detail);
      if (executor) {
        await tx.job.updateMany({
          where: { id: executor.id, status: "PENDING", availableAt: { gt: now } },
          data: { availableAt: now },
        });
      } else {
        // The task is locked and still linked to this attempt. A replacement must retain its original credential.
        const previous = task.jobId ? await tx.job.findUniqueOrThrow({
          where: { id: task.jobId, type: downloadExecutor.type, teamId: task.teamId, payload: { path: [downloadExecutor.payloadKey], equals: taskId } },
          select: { payload: true },
        }) : null;
        await enqueueDownloadExecutionJob({ taskId, previousJobId: task.jobId, mode: "aria2_relay", teamId: task.teamId,
          userId: task.createdBy, serverId: task.serverId, storageNodeId: task.server.storageNode?.id,
          ...downloadAuthority(previous?.payload) }, tx);
      }
      return true;
    });
    if (!resumed) return currentOutcome(taskId, locale, true);
    return { success: true };
  }

  if (action === "refresh") {
    const refreshed = await refreshDownload(task, locale, sessionHasPermission(session, "storage:manage-node"));
    // A partial refresh replaces the cached links even if a concurrent worker won the status update.
    return task.destinationChanged ? { ...refreshed, destinationChanged: true, downloadAccess: null } : refreshed;
  }

  if (action === "pause" || action === "resume") {
    throw new ValidationError(
      t("apiDownloads.pauseResumeRequiresAria2", locale),
    );
  }

  throw new ValidationError(t("apiDownloads.unknownAction", locale));
}

async function refreshDownload(task: DownloadTask, locale: Locale, viewConnection: boolean) {
  const taskId = task.id;
  if ((task.aria2Gid || task.agentStorageNodeId) && !activeStatuses.includes(task.status)) {
    return {
      status: task.status,
      progress: publicDownloadText(task.progress, locale, task.url),
      downloadAccess: taskDownloadAccess({ ...task, locale, viewConnection, status: task.status, fileName: task.fileName ?? null, relayMode: task.relayMode ?? null }),
    };
  }

  if (task.aria2Gid) {
    try {
      await ensureAria2Daemon();
      const { status: st } = await relayContentStatus(task.aria2Gid);
      const scheduled = task.status === "RUNNING" && st.status === "paused" && waitingForTurn(task.transferManifest);
      const progress = liveRelayProgress(task, st);
      const newStatus = mapAria2RelayStatus(st.status);
      const status = scheduled || (task.status === "PENDING" && newStatus !== "FAILED") ? task.status : newStatus;
      // A running task that aria2 reports paused starts its pause here; a paused one keeps the deadline it has.
      const pauseReceipt = task.status === "RUNNING" && status === "PENDING" && !parseTransferManifest(task.transferManifest)
        ? relayPauseReceipt(task.transferManifest, Date.now() + RELAY_PAUSE_MS)
        : undefined;
      const changed = await prisma.downloadTask.updateMany({
        where: relaySnapshot(task),
        data: {
          status,
          ...(pauseReceipt ? { transferManifest: pauseReceipt } : {}),
          progress,
          completedBytes: st.completedLength,
          totalBytes: st.totalLength,
          downloadSpeed: st.downloadSpeed,
        },
      });
      if (!changed.count) return currentOutcome(taskId, locale);
      const downloadAccess = taskDownloadAccess({
        ...task,
        locale,
        viewConnection,
        status,
        fileName: task.fileName ?? null,
        relayMode: task.relayMode ?? null,
      });
      return {
        status,
        progress: publicDownloadText(progress, locale),
        completedBytes: st.completedLength,
        totalBytes: st.totalLength,
        downloadSpeed: st.downloadSpeed,
        downloadAccess,
      };
    } catch (err) {
      logError("[DownloadAPI] aria2 refresh failed:", err);
      return currentOutcome(taskId, locale);
    }
  }

  // Non-aria2 refresh: inspect the real remote process/exit marker before reporting status.
  if (directEndpointChanged(task) || (task.directStorageNodeId && !task.server.storageNode)) return currentOutcome(taskId, locale);
  if (directLaunchReceipt(task.transferManifest) && task.status === "RUNNING") {
    try {
      const sshParams = await buildSshParamsFromServer(
        task.server,
        task.server.sshKey,
        task.server.teamId,
      );
      const probe = await probeDirectDownloadRemote({
        taskId: task.id,
        pid: task.pid,
        url: task.url,
        fileName: task.fileName ?? null,
        targetPath: task.targetPath,
        sshParams,
      });
      if (probe.state === "COMPLETED" || probe.state === "READY") {
        const size = probe.size;
        const resolvedFileName = probe.resolvedFileName;
        const progress = encodeStructuredMessage({ code: "apiDownloads.completed" });
        // The probe took a while: a task cancelled meanwhile keeps its
        // outcome (and gets no file index), like the aria2 branch above.
        if (await completeDirectDownload(task, probe, sshParams, progress) !== "completed") return currentOutcome(taskId, locale);
        const downloadAccess = taskDownloadAccess({
          ...task,
          locale,
          viewConnection,
          status: "COMPLETED",
          fileName: resolvedFileName,
          relayMode: task.relayMode ?? null,
        });
        return {
          status: "COMPLETED",
          progress: publicDownloadText(progress, locale),
          ...(resolvedFileName ? { fileName: resolvedFileName } : {}),
          ...(size
            ? { fileSize: size, totalBytes: size, completedBytes: size }
            : {}),
          downloadAccess,
        };
      }
      if (probe.state === "RUNNING") {
        const progress = directProgress(probe, task);
        const stored = await prisma.downloadTask.updateMany({
          where: { id: taskId, status: "RUNNING", updatedAt: task.updatedAt }, data: progress,
        });
        return stored.count ? { status: "RUNNING", ...progress } : currentOutcome(taskId, locale);
      }
      if (probe.state === "UNVERIFIED") {
        const progress = encodeStructuredMessage({ code: "apiDownloads.statusUnconfirmed" });
        const stored = await prisma.downloadTask.updateMany({
          where: { id: taskId, status: "RUNNING", updatedAt: task.updatedAt }, data: { progress },
        });
        return stored.count ? { status: "RUNNING", progress: publicDownloadText(progress, locale) } : currentOutcome(taskId, locale);
      }
      if (probe.state === "FAILED") {
        const data = {
          status: "FAILED" as const,
          progress: encodeStructuredMessage({ code: "apiDownloads.failed" }),
          errorMessage: encodeStructuredMessage({ code: "apiDownloads.remoteProcessFailed" }),
        };
        const won = await prisma.downloadTask.updateMany({ where: whileActive(taskId), data });
        if (won.count === 0) return currentOutcome(taskId, locale);
        return { status: data.status, progress: publicDownloadText(data.progress, locale) };
      }
    } catch (err) {
      logError("[DownloadAPI] direct download refresh failed:", err);
    }
  }
  return {
    status: task.status,
    progress: publicDownloadText(task.progress, locale, task.url),
  };
}
