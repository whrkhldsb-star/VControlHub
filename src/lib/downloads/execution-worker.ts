import { localizeStoredSentence, localizeStoredText } from "@/lib/i18n/stored-sentences";
import { directEndpointChanged, directLaunchReceipt } from "./direct-identity";
import { resolveTaskDrive } from "@/lib/downloads/destination";
import { JobStatus, Prisma } from "@prisma/client";

import { config } from "@/lib/config/env";
import { computeLeaseMs } from "@/lib/job/lease";
import { ownsJobDetail } from "@/lib/job/detail-query";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { defineJob, type JobContext } from "@/lib/job/runner";
import { enqueueJob, pruneTerminalJobsByType } from "@/lib/job/service";
import { notifyDownloadResult } from "@/lib/notification/service";
import { failRelayTask, reconcileStaleRunningDownloadTasks } from "./reconcile";
import { executionRefusal, loadExecutionActor } from "@/lib/auth/execution-actor";
import { downloadSourceLabel } from "@/lib/text/download-source";
import { deriveDownloadFileNameFromUrl, isMagnetLink } from "./helpers";
import { downloadWriteCapacity } from "./write-capacity";
import { DownloadBandwidthBusy } from "./bandwidth";
import { attachDownloadJob, DOWNLOAD_EXECUTION_JOB_TYPE } from "./job-link";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { createLogger } from "@/lib/logging";
import { prisma } from "@/lib/db";
import type { StorageSshCredentialNode } from "@/lib/ssh/sftp-credentials";
import { assertStorageAccess } from "@/lib/storage";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { BusinessError } from "@/lib/errors";

import {
  executeAria2RelayDownload,
  executeDirectDownload,
  resolveBoundDownloadEndpoint,
  type DownloadServer,
} from "./execution";
import { isBadDownloadPort } from "./source-port";
import type { DownloadSourceResolution } from "./source-url";
import { getDownloadTargetRelativePath } from "./target-path";
import { isRecord } from "@/lib/type-guards";

const logger = createLogger("download-execution-worker");

// The fire-and-forget executeAria2RelayDownload / executeDirectDownload
// dispatches in src/app/api/downloads/route.ts have been migrated to durable
// jobs in the jobs table. The actual aria2 RPC + remote SCP/SSH work now runs
// from a worker poll loop (claim + lease + heartbeat) so the downloads center
// becomes observable in /operation-tasks and survives process restarts. The
// same shape is used by the other durable workers (command.execution, scheduled-
// task.tick, alert.evaluate, quick_service.lifecycle, backup.create/restore).
export { DOWNLOAD_EXECUTION_JOB_TYPE };

// Aria2 relay downloads can take up to 2 hours (maxWait = 7200 in execution.ts),
// so the worker lease must outlive the longest possible single dispatch by a
// safe margin. Direct downloads finish in seconds; the same lease is fine.
// 跨 worker lease 公式统一。computeLeaseMs 默认返 preset (= DOWNLOAD_EXECUTION_LEASE_MS 等同原值)。
const DOWNLOAD_EXECUTION_LEASE_MS = computeLeaseMs("download-execution");
const DOWNLOAD_EXECUTION_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:download-execution:${process.pid}`;
// Downloads run frequently; keep only the newest terminal job rows so the
// jobs table cannot grow unbounded (mirrors alert-worker's prune pattern).
const DOWNLOAD_EXECUTION_KEEP_LATEST = 25;

type DownloadExecutionMode = "aria2_relay" | "direct";

type DownloadExecutionJobPayload = {
  mode: DownloadExecutionMode;
  taskId: string;
  userId?: string | null;
  requestedAt?: string;
  sourceResolution?: DownloadSourceResolution;
};

let samplingDirect = false;
let nextDirectSample = 0;

function parseMode(value: unknown): DownloadExecutionMode {
  if (value === "aria2_relay" || value === "direct") return value;
  throw new Error("download.execute job payload is missing a valid mode");
}

export function parseDownloadExecutionJobPayload(
  payload: Prisma.JsonValue,
): DownloadExecutionJobPayload {
  if (!isRecord(payload)) throw new Error("Invalid download.execute job payload");
  const taskId =
    typeof payload.taskId === "string" && payload.taskId.trim()
      ? payload.taskId.trim()
      : null;
  if (!taskId) throw new Error("download.execute job missing taskId");
  const mode = parseMode(payload.mode);
  const userId =
    typeof payload.userId === "string" && payload.userId.trim()
      ? payload.userId.trim()
      : null;
  const sourcePort = typeof payload.sourcePort === "number" && !isBadDownloadPort(payload.sourcePort) ? payload.sourcePort : undefined;
  const sourceResolution =
    typeof payload.sourceHostname === "string" &&
    typeof payload.sourceAddress === "string" &&
    sourcePort !== undefined
      ? {
          hostname: payload.sourceHostname,
          address: payload.sourceAddress,
          port: sourcePort,
        }
      : undefined;
  return {
    mode,
    taskId,
    userId,
    requestedAt: typeof payload.requestedAt === "string" ? payload.requestedAt : undefined,
    ...(sourceResolution ? { sourceResolution } : {}),
  };
}

export async function enqueueDownloadExecutionJob(input: {
  mode: DownloadExecutionMode;
  taskId: string;
  previousJobId?: string | null;
  serverId?: string | null;
  userId?: string | null;
  teamId?: string | null;
  /**
   * Storage node the download is targeting, propagated to
   * the durable job so `claimNextJob` can apply the per-node concurrency
   * cap. Caller is responsible for resolving it (the downloads route
   * already has it on the joined `server.storageNode` row).
   */
  storageNodeId?: string | null;
  sourceResolution?: DownloadSourceResolution;
}, client?: Prisma.TransactionClient) {
  const taskId = input.taskId?.trim();
  if (!taskId) throw new Error("download.execute job missing taskId");
  const mode = input.mode;
  const enqueue = async (tx: Prisma.TransactionClient) => {
    const serverId = input.serverId ?? (await tx.downloadTask.findUniqueOrThrow({
      where: { id: taskId, teamId: input.teamId ?? null }, select: { serverId: true },
    })).serverId;
    const job = await enqueueJob({
      type: DOWNLOAD_EXECUTION_JOB_TYPE,
      title: mode === "aria2_relay" ? `Relay download ${taskId}` : `Direct download ${taskId}`,
      payload: {
        mode,
        taskId,
        serverId,
        userId: input.userId ?? null,
        teamId: input.teamId ?? null,
        requestedAt: new Date().toISOString(),
        sourceHostname: input.sourceResolution?.hostname ?? null,
        sourceAddress: input.sourceResolution?.address ?? null,
        sourcePort: input.sourceResolution?.port ?? null,
      },
      createdBy: input.userId ?? null,
      teamId: input.teamId ?? null,
      targetStorageNodeId: input.storageNodeId ?? null,
      targetServerId: serverId,
      priority: 0,
      maxAttempts: 3,
    }, tx);
    await attachDownloadJob(tx, { id: taskId, teamId: input.teamId ?? null, jobId: input.previousJobId ?? null }, job.id);
    return job;
  };
  return client ? enqueue(client) : prisma.$transaction(enqueue);
}

async function loadTaskRow(taskId: string) {
  return prisma.downloadTask.findUnique({
    where: { id: taskId },
    include: { server: { include: { sshKey: true, storageNode: true, agentFileShares: { select: { node: true } } } } },
  }).then(row => row ? resolveTaskDrive(row) : null);
}

function buildServerForExec(
  // Required here (the loaded row always carries the column): an Agent server's
  // identity check is keyed by its token hash, so a projection must not drop it.
  server: NonNullable<StorageSshCredentialNode["server"]> & { name?: string; origin: string; sshKeyId: string | null; agentTokenHash: string | null },
  node: Omit<StorageSshCredentialNode, "server"> & { id: string; basePath: string; driver: string },
  agentDrive: boolean,
): DownloadServer {
  if (!agentDrive && findStorageDriverCapabilities(node.driver)?.serverBinding !== "ssh") {
    throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
  }
  const credentials = agentDrive ? null : resolveBoundDownloadEndpoint({ ...node, server });
  return {
    id: server.id,
    name: server.name,
    teamId: server.teamId,
    origin: server.origin,
    host: credentials?.host ?? server.host,
    port: credentials?.port ?? server.port,
    username: credentials?.username ?? server.username,
    operatingSystem: server.operatingSystem,
    managementMode: server.managementMode,
    agentTokenHash: server.agentTokenHash,
    connectionType: server.connectionType,
    sshKeyId: server.sshKeyId,
    password: credentials?.password ?? null,
    hostKeySha256: credentials?.hostKeySha256 ?? null,
    storageNode: { id: node.id, basePath: node.basePath },
    sshKey: credentials?.privateKey ? {
      teamId: server.teamId, privateKey: credentials.privateKey, passphrase: credentials.passphrase,
    } : null,
  };
}

/** A task that can never start fails visibly instead of staying queued. */
async function failTaskBeforeStart(taskId: string, jobId: string, errorMessage: string) {
  await prisma.downloadTask.updateMany({
    where: { id: taskId, jobId, status: { in: ["PENDING", "RUNNING"] } },
    data: { status: "FAILED", errorMessage },
  }).catch((error: unknown) => logger.warn("Could not fail a download task that cannot start", { taskId, error: String(error) }));
}

async function handleClaimedJob({ job, claim, signal, reportProgress }: JobContext) {
  let payload: DownloadExecutionJobPayload;
  try {
    payload = parseDownloadExecutionJobPayload(job.payload);
  } catch (parseError) {
    const message = parseError instanceof Error ? parseError.message : "download.execute task payload parsing failed";
    logger.error("Download execution job payload invalid", { jobId: job.id, error: message });
    return { terminalError: encodeStructuredMessage({ code: "backend.stored.downloadInvalid" }) };
  }

  const { taskId, mode } = payload;
  const transfer = encodeStructuredMessage({ code: `backend.stored.transfer.${mode}` });
  try {
    await reportProgress(encodeStructuredMessage({ code: "backend.stored.downloadPrepare", params: { transfer, id: taskId } }));
    const task = await loadTaskRow(payload.taskId);
    signal.throwIfAborted();
    if (!task) return { terminalError: encodeStructuredMessage({ code: "backend.stored.downloadMissing", params: { id: taskId } }) };
    if (!ownsJobDetail(job, task)) {
      return { terminalError: encodeStructuredMessage({ code: "backend.stored.downloadReassigned" }) };
    }
    // Reconciliation only visits running tasks. Fail a task that cannot start here.
    if (!task.server) {
      await failTaskBeforeStart(taskId, job.id, encodeStructuredMessage({ code: "backend.downloads.taskServerMissing" }));
      return { terminalError: encodeStructuredMessage({ code: "backend.stored.downloadWithoutServer", params: { id: taskId } }) };
    }
    if (!task.server.storageNode) {
      await failTaskBeforeStart(taskId, job.id, encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
      return { terminalError: encodeStructuredMessage({ code: "backend.stored.downloadWithoutStorage", params: { id: taskId } }) };
    }

    // A retry can find that the executor already persisted a terminal outcome.
    if (task.status === "COMPLETED") {
      logger.info("Download execution job found the task already COMPLETED; completing job without re-dispatching",
        { jobId: job.id, taskId, mode });
      return { result: { taskId, mode, status: "already_completed" } };
    }
    if (task.status === "FAILED" || task.status === "CANCELLED") {
      logger.info(`Download execution job found the task already ${task.status}; failing job without retrying`,
        { jobId: job.id, taskId, errorMessage: localizeStoredText(task.errorMessage, "en") });
      const fallback = encodeStructuredMessage({ code: `backend.stored.download.${task.status}` });
      return { terminalError: task.errorMessage ?? fallback };
    }

    if (task.status === "PENDING" && directEndpointChanged(task)) {
      const message = encodeStructuredMessage({ code: "backend.downloads.storageEndpointMismatch" });
      await failTaskBeforeStart(taskId, job.id, message);
      return { terminalError: message };
    }

    // Queued work runs with the rights its creator has now: a disabled
    // account, a revoked grant, or a server disabled or moved to another
    // customer stops it before the platform's credentials are used.
    let targetRelativePath: string | null;
    try {
      targetRelativePath = getDownloadTargetRelativePath(task.server.storageNode.basePath, task.targetPath);
    } catch {
      // The node's root moved since the task was queued.
      targetRelativePath = null;
    }
    const actor = await loadExecutionActor(task.createdBy ?? payload.userId, task.teamId);
    const refusal = targetRelativePath === null
      ? encodeStructuredMessage({ code: "backend.execution.storageRevoked" })
      : await executionRefusal({
          actor,
          createdBy: task.createdBy ?? payload.userId,
          teamId: task.teamId,
          permission: "storage:write",
          serverIds: [task.serverId],
          writesTo: { storageNodeId: task.server.storageNode.id, relativePath: targetRelativePath },
        }, assertStorageAccess);
    if (refusal) {
      await prisma.downloadTask.updateMany({
        where: { id: task.id, jobId: job.id, status: { in: ["PENDING", "RUNNING"] } },
        data: { status: "FAILED", errorMessage: limitStoredMessage(refusal) },
      });
      return { terminalError: limitStoredMessage(refusal) };
    }

    // A remote download's size is only known as it runs: carry the creator's
    // per-file limit and what the quota has left into the transfer.
    const httpName = !isMagnetLink(task.url) ? task.fileName || deriveDownloadFileNameFromUrl(task.url) || "download" : null;
    const limits = actor && targetRelativePath !== null
      ? await downloadWriteCapacity({ session: actor, storageNodeId: task.server.storageNode.id, relativePath: targetRelativePath }, task.fileName || httpName)
      : undefined;

    if (task.agentStorageNodeId && (!task.agentRootIdentity || task.server.managementMode !== "AGENT" || payload.mode !== "aria2_relay" ||
        findStorageDriverCapabilities(task.server.storageNode.driver)?.serverBinding !== "file-share")) {
      const message = encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" });
      await failTaskBeforeStart(taskId, job.id, message);
      return { terminalError: message };
    }
    // A detached curl publishes on its own. Stage quota-bound HTTP with the pinned
    // downloader so the measured file goes through the same admission as a torrent.
    const stagedHttp = Boolean(httpName && !task.agentStorageNodeId && !task.aria2Gid
      && (task.relayMode || (task.status === "PENDING" && limits?.remainingBytes != null)));
    if (stagedHttp && !task.relayMode) {
      const switched = await prisma.downloadTask.updateMany({
        where: { id: task.id, jobId: job.id, status: "PENDING" }, data: { relayMode: true },
      });
      if (!switched.count) throw new Error(encodeStructuredMessage({ code: "backend.stored.downloadChanged" }));
    }
    let serverForExec: DownloadServer;
    try {
      serverForExec = buildServerForExec(task.server, task.server.storageNode, Boolean(task.agentStorageNodeId));
    } catch (error) {
      const message = error instanceof BusinessError ? error.message : encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" });
      await failTaskBeforeStart(taskId, job.id, message);
      return { terminalError: message };
    }
    if (task.agentStorageNodeId) {
      serverForExec.agentStorageNodeId = task.agentStorageNodeId;
      serverForExec.agentRootIdentity = task.agentRootIdentity!;
    }

    await reportProgress(encodeStructuredMessage({ code: "backend.stored.downloadRun", params: { transfer, id: taskId } }));
    if (payload.mode === "aria2_relay" || stagedHttp) {
      await executeAria2RelayDownload({
        taskId: payload.taskId, server: serverForExec, urls: [task.url], targetPath: task.targetPath, fileName: task.fileName,
        maxSpeedKb: task.maxSpeedKb, userId: payload.userId ?? task.createdBy ?? undefined, signal, limits, stagedHttp, claim,
      });
    } else {
      await executeDirectDownload({
        taskId: payload.taskId, server: serverForExec, url: task.url, targetPath: task.targetPath, fileName: task.fileName,
        userId: payload.userId ?? task.createdBy ?? undefined, sourceResolution: payload.sourceResolution, limits, maxSpeedKb: task.maxSpeedKb, signal, claim,
      });
    }

    // Executors persist business failures and may resolve normally.
    signal.throwIfAborted();
    const outcome = await loadTaskRow(payload.taskId);
    if (!outcome || outcome.status === "FAILED" || outcome.status === "CANCELLED") {
      const fallback = outcome
        ? encodeStructuredMessage({ code: `backend.stored.download.${outcome.status}` })
        : encodeStructuredMessage({ code: "backend.stored.downloadMissing", params: { id: taskId } });
      return { terminalError: outcome?.errorMessage ?? fallback };
    }
    if (outcome.status === "RUNNING" && !outcome.relayMode && !outcome.pid && !directLaunchReceipt(outcome.transferManifest)?.dispatched) {
      throw new Error(encodeStructuredMessage({ code: "backend.stored.downloadUnconfirmed" }));
    }
    return { result: { taskId, mode, status: outcome.status === "COMPLETED" ? "completed" : "dispatched" } };
  } catch (error) {
    if (error instanceof LeaseLostError || signal.aborted) throw new LeaseLostError(job.id);
    if (error instanceof DownloadBandwidthBusy) return { deferUntil: new Date(Date.now() + 30_000) };
    const message = error instanceof Error ? error.message : String(error);
    // A dispatch exception can arrive after the executor recorded a final business outcome.
    const postTask = await loadTaskRow(taskId);
    if (postTask && !ownsJobDetail(job, postTask)) return { terminalError: encodeStructuredMessage({ code: "backend.stored.downloadReassigned" }) };
    if (postTask && (postTask.status === "FAILED" || postTask.status === "CANCELLED" || postTask.status === "COMPLETED")) {
      logger.info("Download execution job threw but the business row already reached a terminal state; not retrying",
        { jobId: job.id, taskId, mode, businessStatus: postTask.status });
      if (postTask.status === "COMPLETED") return { result: { taskId, mode, status: "already_completed_after_error" } };
      return { terminalError: postTask.errorMessage ?? message };
    }
    return {
      retryError: message,
      async afterFailure() {
        logger.error("Download execution job failed", { jobId: job.id, taskId, mode, error: localizeStoredSentence(message, "en") });
        if (!postTask || (!postTask.relayMode && mode !== "aria2_relay") || job.attempts < job.maxAttempts) return;
        const reason = encodeStructuredMessage({ code: "backend.downloads.error.executionFailed" });
        const changed = await failRelayTask(postTask, reason, true);
        const userId = postTask.createdBy ?? payload.userId;
        if (changed && userId) {
          await notifyDownloadResult(userId, downloadSourceLabel(postTask.url), "failed", reason, postTask.teamId)
            .catch(err => logger.warn("Download failure notification failed", { taskId: postTask.id, error: String(err) }));
        }
      },
    };
  }
}

const worker = defineJob({
  type: DOWNLOAD_EXECUTION_JOB_TYPE,
  workerId: DOWNLOAD_EXECUTION_WORKER_ID,
  globalKey: "__vcontrolhubDownloadExecutionWorker",
  get intervalMs() { return config.worker.downloadExecutionIntervalMs; },
  leaseMs: DOWNLOAD_EXECUTION_LEASE_MS,
  // One slow torrent must leave slots for other customers' downloads.
  concurrency: 3,
  run: handleClaimedJob,
  async onTick() {
    if (samplingDirect || Date.now() < nextDirectSample) return;
    samplingDirect = true;
    nextDirectSample = Date.now() + 10_000;
    try {
      await reconcileStaleRunningDownloadTasks({ directProgressOnly: true, limit: 4 });
    } catch (error) {
      logger.warn("Direct download progress probe failed", { error });
    } finally {
      samplingDirect = false;
    }
  },
  // Keep failed and cancelled downloads for the full maintenance retention window.
  afterSettled: () => pruneTerminalJobsByType({
    type: DOWNLOAD_EXECUTION_JOB_TYPE,
    statuses: [JobStatus.COMPLETED],
    keepLatest: DOWNLOAD_EXECUTION_KEEP_LATEST,
  }),
  onBusy() {
    logger.warn("Skipping download execution tick because a previous tick is still running");
  },
  onStarted(intervalMs) {
    logger.info("download execution durable job worker started", {
      intervalMs, workerId: DOWNLOAD_EXECUTION_WORKER_ID, leaseMs: DOWNLOAD_EXECUTION_LEASE_MS,
    });
  },
});

export function runDownloadExecutionJobWorkerOnce() {
  return worker.runNext().catch(error => {
    logger.error("Download execution worker tick failed", error);
    return false;
  });
}

export async function startDownloadJobWorker(options: { intervalMs?: number } = {}) {
  return (await worker.startWorker(options)).state;
}

export const stopDownloadJobWorkerForTests = worker.stop;

