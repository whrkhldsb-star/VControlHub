import { directLaunchReceipt } from "./direct-identity";
import { resolveTaskDrive } from "@/lib/downloads/destination";
import { JobStatus, Prisma } from "@prisma/client";

import { config } from "@/lib/config/env";
import { computeLeaseMs } from "@/lib/job/lease";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import {
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  failJobTerminal,
  heartbeatJob,
  pruneTerminalJobsByType,
} from "@/lib/job/service";
import { notifyDownloadResult } from "@/lib/notification/service";
import { failRelayTask, reconcileStaleRunningDownloadTasks } from "./reconcile";
import { executionRefusal, loadExecutionActor } from "@/lib/auth/execution-actor";
import { downloadNotificationSource, deriveDownloadFileNameFromUrl, isMagnetLink } from "./helpers";
import { downloadWriteCapacity } from "./write-capacity";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { prisma } from "@/lib/db";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";
import type { StorageSshCredentialNode } from "@/lib/storage/ssh-credentials";
import { BusinessError } from "@/lib/errors";

import {
  executeAria2RelayDownload,
  executeDirectDownload,
  resolveBoundDownloadEndpoint,
  type DownloadServer,
} from "./execution";
import type { DownloadSourceResolution } from "./source-url";
import { getDownloadTargetRelativePath } from "./target-path";

const logger = createLogger("download-execution-worker");

// TR-001 (T12): the fire-and-forget executeAria2RelayDownload / executeDirectDownload
// dispatches in src/app/api/downloads/route.ts have been migrated to durable
// jobs in the jobs table. The actual aria2 RPC + remote SCP/SSH work now runs
// from a worker poll loop (claim + lease + heartbeat) so the downloads center
// becomes observable in /operation-tasks and survives process restarts. The
// same shape is used by the other TR-001 workers (command.execution, scheduled-
// task.tick, alert.evaluate, quick_service.lifecycle, backup.create/restore).
export const DOWNLOAD_EXECUTION_JOB_TYPE = "download.execute";

// Aria2 relay downloads can take up to 2 hours (maxWait = 7200 in execution.ts),
// so the worker lease must outlive the longest possible single dispatch by a
// safe margin. Direct downloads finish in seconds; the same lease is fine.
// TR-002 R2: 跨 worker lease 公式统一。computeLeaseMs 默认返 preset (= DOWNLOAD_EXECUTION_LEASE_MS 等同原值)。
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
const downloadExecutionWorker = createSingletonIntervalWorker({
  globalKey: "__vcontrolhubDownloadExecutionWorker",
  resolveIntervalMs: () => config.worker.downloadExecutionIntervalMs,
  tick: (_state, reason) => {
    if (!samplingDirect && Date.now() >= nextDirectSample) {
      samplingDirect = true;
      nextDirectSample = Date.now() + 10_000;
      void reconcileStaleRunningDownloadTasks({ directProgressOnly: true, limit: 4 })
        .catch(error => logger.warn("Direct download progress probe failed", { error }))
        .finally(() => { samplingDirect = false; });
    }
    void runDownloadExecutionJobWorkerOnce().catch((error) => {
      logger.error(
        reason === "startup" ? "Download execution worker startup tick failed" : "Download execution worker interval tick failed",
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
    });
  },
  onStarted: (_state, intervalMs) => {
    logger.info("download execution durable job worker started", {
      intervalMs,
      workerId: DOWNLOAD_EXECUTION_WORKER_ID,
      leaseMs: DOWNLOAD_EXECUTION_LEASE_MS,
    });
  },
});

function getWorkerState() {
  return downloadExecutionWorker.getState();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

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
  const sourcePort: 80 | 443 | undefined =
    payload.sourcePort === 80 ? 80 : payload.sourcePort === 443 ? 443 : undefined;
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
  userId?: string | null;
  teamId?: string | null;
  /**
   * TR-001 T13b: storage node the download is targeting, propagated to
   * the durable job so `claimNextJob` can apply the per-node concurrency
   * cap. Caller is responsible for resolving it (the downloads route
   * already has it on the joined `server.storageNode` row).
   */
  storageNodeId?: string | null;
  sourceResolution?: DownloadSourceResolution;
}, client?: Prisma.TransactionClient) {
  // Defensive trim + non-empty check: an empty/whitespace taskId would
  // create a real durable job row that the worker cannot dispatch against
  // (the worker re-fetches by id). Keep this as a hard contract — the
  // download route is the only caller today, but the test `rejects an
  // empty taskId to surface caller bugs early` enforces it, and removing
  // the check lets a future caller silently enqueue a dead job.
  const taskId = input.taskId?.trim();
  if (!taskId) throw new Error("download.execute job missing taskId");
  const mode = input.mode;
  return enqueueJob({
    type: DOWNLOAD_EXECUTION_JOB_TYPE,
    title: mode === "aria2_relay" ? `Relay download ${taskId}` : `Direct download ${taskId}`,
    payload: {
      mode,
      taskId,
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
    priority: 0,
    maxAttempts: 3,
  }, ...(client ? [client] as const : []));
}

async function loadTaskRow(taskId: string) {
  const { prisma } = await import("@/lib/db");
  return prisma.downloadTask.findUnique({
    where: { id: taskId },
    include: { server: { include: { sshKey: true, storageNode: true, agentFileShares: { select: { node: true } } } } },
  }).then(row => row ? resolveTaskDrive(row) : null);
}

function buildServerForExec(
  // Required here (the loaded row always carries the column): an Agent server's
  // identity check is keyed by its token hash, so a projection must not drop it.
  server: NonNullable<StorageSshCredentialNode["server"]> & { origin: string; sshKeyId: string | null; agentTokenHash: string | null },
  node: Omit<StorageSshCredentialNode, "server"> & { id: string; basePath: string; driver: string },
  agentDrive: boolean,
): DownloadServer {
  if (!agentDrive && node.driver !== "SFTP") throw new BusinessError(t("backend.downloads.taskStorageMissing"));
  const credentials = agentDrive ? null : resolveBoundDownloadEndpoint({ ...node, server });
  return {
    id: server.id,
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
async function failTaskBeforeStart(taskId: string, errorMessage: string) {
  await prisma.downloadTask.updateMany({
    where: { id: taskId, status: { in: ["PENDING", "RUNNING"] } },
    data: { status: "FAILED", errorMessage },
  }).catch((error: unknown) => logger.warn("Could not fail a download task that cannot start", { taskId, error: String(error) }));
}

async function handleClaimedJob(
  job: NonNullable<Awaited<ReturnType<typeof claimNextJob>>>,
) {
  let payload: DownloadExecutionJobPayload;
  try {
    payload = parseDownloadExecutionJobPayload(job.payload);
  } catch (parseError) {
    const message =
      parseError instanceof Error ? parseError.message : "download.execute task payload parsing failed";
    await failJobTerminal(job.id, DOWNLOAD_EXECUTION_WORKER_ID, message.slice(0, 2000), { attempts: job.attempts });
    logger.error("Download execution job payload invalid", { jobId: job.id, error: message });
    return true;
  }

  try {
    const initialLease = await heartbeatJob(job.id, DOWNLOAD_EXECUTION_WORKER_ID, {
      attempts: job.attempts,
      leaseMs: DOWNLOAD_EXECUTION_LEASE_MS,
      progress:
        payload.mode === "aria2_relay"
          ? `Preparing aria2 relay download ${payload.taskId}`
          : `Preparing direct download ${payload.taskId}`,
    });

    if (!initialLease.count) throw new LeaseLostError(job.id);
    const task = await loadTaskRow(payload.taskId);
    if (!task) {
      await failJobTerminal(job.id, DOWNLOAD_EXECUTION_WORKER_ID, `Download task ${payload.taskId} does not exist`, { attempts: job.attempts });
      return true;
    }
    // The task itself fails with the reason (A5-03): only the job did before,
    // and the task sat in "queued" for ever since reconciliation only looks at
    // RUNNING rows.
    if (!task.server) {
      await failTaskBeforeStart(payload.taskId, t("backend.downloads.taskServerMissing"));
      await failJobTerminal(job.id, DOWNLOAD_EXECUTION_WORKER_ID, `Download task ${payload.taskId} is missing a VPS node`, { attempts: job.attempts });
      return true;
    }
    if (!task.server.storageNode) {
      await failTaskBeforeStart(payload.taskId, t("backend.downloads.taskStorageMissing"));
      await failJobTerminal(
        job.id,
        DOWNLOAD_EXECUTION_WORKER_ID,
        `The VPS for download task ${payload.taskId} is not bound to a storage node`,
        { attempts: job.attempts },
      );
      return true;
    }

    // New-C (2026-06-15): idempotency guard. The execute* helpers mark the
    // downloadTask FAILED / CANCELLED on their own catch chains and
    // return normally (no throw). With TR-001 T13b bumping
    // `enqueueDownloadExecutionJob.maxAttempts` from 1 to 3, the durable
    // job layer now retries transient dispatch errors, so a worker
    // tick can come back and find the business row in a terminal state
    // even though the durable job itself is still "RUNNING" (this is
    // exactly the symptom another AI reviewer flagged as "operation
    // job 成功、业务下载失败"). Cross-check here and pick the right
    // outcome so the user-visible state stays consistent:
    //
    //   - COMPLETED  → business already done, just complete the job
    //                   without re-running the dispatch side effects.
    //   - FAILED     → business already failed, fail the job without
    //                   a retry that would re-trigger execute*.
    //   - CANCELLED  → user cancelled, fail the job and don't retry.
    //   - PENDING /
    //     RUNNING    → still in-flight (e.g. aria2 relay long-poll).
    //                   complete the job because the worker has
    //                   kicked off the dispatch; the execute* helpers
    //                   will mark COMPLETED / FAILED in their own
    //                   catch chains as the aria2 RPC progresses.
    if (task.status === "COMPLETED") {
      await completeJob(job.id, DOWNLOAD_EXECUTION_WORKER_ID, {
        taskId: payload.taskId,
        mode: payload.mode,
        status: "already_completed",
      }, job.attempts);
      logger.info(
        "Download execution job found the task already COMPLETED; completing job without re-dispatching",
        { jobId: job.id, taskId: payload.taskId, mode: payload.mode },
      );
      return true;
    }
    if (task.status === "FAILED") {
      // The execute* helper already recorded the failure on the
      // downloadTask row. Fail terminally with the row's last error so the
      // job's `lastError` matches the user-visible message.
      await failJobTerminal(
        job.id,
        DOWNLOAD_EXECUTION_WORKER_ID,
        (task.errorMessage ?? "Download task failed").slice(0, 2000),
        { attempts: job.attempts },
      );
      logger.info(
        "Download execution job found the task already FAILED; failing job without retrying",
        { jobId: job.id, taskId: payload.taskId, errorMessage: task.errorMessage },
      );
      return true;
    }
    if (task.status === "CANCELLED") {
      await failJobTerminal(
        job.id,
        DOWNLOAD_EXECUTION_WORKER_ID,
        (task.errorMessage ?? "Download task cancelled").slice(0, 2000),
        { attempts: job.attempts },
      );
      logger.info(
        "Download execution job found the task CANCELLED; failing job without retrying",
        { jobId: job.id, taskId: payload.taskId, errorMessage: task.errorMessage },
      );
      return true;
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
      ? t("backend.execution.storageRevoked")
      : await executionRefusal({
          actor,
          createdBy: task.createdBy ?? payload.userId,
          teamId: task.teamId,
          permission: "storage:write",
          serverIds: [task.serverId],
          writesTo: { storageNodeId: task.server.storageNode.id, relativePath: targetRelativePath },
        });
    if (refusal) {
      const { prisma } = await import("@/lib/db");
      await prisma.downloadTask.updateMany({
        where: { id: task.id, status: { in: ["PENDING", "RUNNING"] } },
        data: { status: "FAILED", errorMessage: refusal.slice(0, 2000) },
      });
      await failJobTerminal(job.id, DOWNLOAD_EXECUTION_WORKER_ID, refusal.slice(0, 2000), { attempts: job.attempts });
      return true;
    }

    // A remote download's size is only known as it runs: carry the creator's
    // per-file limit and what the quota has left into the transfer.
    const httpName = !isMagnetLink(task.url) ? task.fileName || deriveDownloadFileNameFromUrl(task.url) || "download" : null;
    const limits = actor && targetRelativePath !== null
      ? await downloadWriteCapacity({ session: actor, storageNodeId: task.server.storageNode.id, relativePath: targetRelativePath }, task.fileName || httpName)
      : undefined;

    if (task.agentStorageNodeId && (!task.agentRootIdentity || task.server.managementMode !== "AGENT" || payload.mode !== "aria2_relay" || task.server.storageNode.driver !== "AGENT")) {
      const message = t("backend.downloads.taskStorageMissing");
      await failTaskBeforeStart(task.id, message);
      await failJobTerminal(job.id, DOWNLOAD_EXECUTION_WORKER_ID, message, { attempts: job.attempts });
      return true;
    }
    // A detached curl publishes on its own. Stage quota-bound HTTP with the pinned
    // downloader so the measured file goes through the same admission as a torrent.
    const stagedHttp = Boolean(httpName && !task.agentStorageNodeId && !task.aria2Gid
      && (task.relayMode || (task.status === "PENDING" && limits?.remainingBytes != null)));
    if (stagedHttp && !task.relayMode) {
      const switched = await prisma.downloadTask.updateMany({ where: { id: task.id, status: "PENDING" }, data: { relayMode: true } });
      if (!switched.count) throw new Error("Download changed before relay selection");
    }
    let serverForExec: DownloadServer;
    try {
      serverForExec = buildServerForExec(task.server, task.server.storageNode, Boolean(task.agentStorageNodeId));
    } catch (error) {
      const message = error instanceof BusinessError ? error.message : t("backend.downloads.taskStorageMissing");
      await failTaskBeforeStart(task.id, message);
      await failJobTerminal(job.id, DOWNLOAD_EXECUTION_WORKER_ID, message, { attempts: job.attempts });
      return true;
    }
    if (task.agentStorageNodeId) {
      serverForExec.agentStorageNodeId = task.agentStorageNodeId;
      serverForExec.agentRootIdentity = task.agentRootIdentity!;
    }

    // Continuous lease heartbeat for the transfer body. Aria2 relays can run
    // for up to ~2h; a single opening heartbeat left the lease exposed for the
    // entire remaining window (DEFAULT preset is 150m for this job type).
    const transferProgress =
      payload.mode === "aria2_relay"
        ? `Running aria2 relay download ${payload.taskId}`
        : `Running direct download ${payload.taskId}`;
    await runWithLeaseHeartbeat({
      jobId: job.id,
      leaseMs: DOWNLOAD_EXECUTION_LEASE_MS,
      attempts: job.attempts,
      heartbeat: (attempts) =>
        heartbeatJob(job.id, DOWNLOAD_EXECUTION_WORKER_ID, {
          attempts,
          leaseMs: DOWNLOAD_EXECUTION_LEASE_MS,
          progress: transferProgress,
        }),
      run: async (signal) => {
        if (payload.mode === "aria2_relay" || stagedHttp) {
          await executeAria2RelayDownload(
            payload.taskId,
            serverForExec,
            [task.url],
            task.targetPath,
            task.fileName,
            task.maxSpeedKb,
            payload.userId ?? task.createdBy ?? undefined,
            signal,
            limits,
            stagedHttp, { id: job.id, workerId: DOWNLOAD_EXECUTION_WORKER_ID, attempts: job.attempts },
          );
        } else {
          await executeDirectDownload(
            payload.taskId,
            serverForExec,
            task.url,
            task.targetPath,
            task.fileName,
            payload.userId ?? task.createdBy ?? undefined,
            payload.sourceResolution,
            limits,
            task.maxSpeedKb,
            signal,
          );
        }
      },
    });

    // Executors persist business failures and may resolve normally. The durable
    // dispatch result must reflect that outcome instead of unconditionally succeeding.
    const outcome = await loadTaskRow(payload.taskId);
    if (!outcome || outcome.status === "FAILED" || outcome.status === "CANCELLED") {
      await failJobTerminal(
        job.id,
        DOWNLOAD_EXECUTION_WORKER_ID,
        (outcome?.errorMessage ?? `Download task ${outcome?.status ?? "no longer exists"}`).slice(0, 2000),
        { attempts: job.attempts },
      );
      return true;
    }
    if (outcome.status === "RUNNING" && !outcome.relayMode && !outcome.pid && !directLaunchReceipt(outcome.transferManifest)?.dispatched) {
      throw new Error("Remote download launch has not been acknowledged");
    }
    await completeJob(job.id, DOWNLOAD_EXECUTION_WORKER_ID, {
      taskId: payload.taskId,
      mode: payload.mode,
      status: outcome.status === "COMPLETED" ? "completed" : "dispatched",
    }, job.attempts);
    return true;
  } catch (error) {
    if (error instanceof LeaseLostError) {
      logger.warn("Download execution lost its lease mid-transfer; not retrying from this worker", {
        jobId: job.id,
        taskId: payload.taskId,
        mode: payload.mode,
      });
      return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    // New-C (2026-06-15): if our own dispatch path threw (i.e. the
    // execute* helper itself crashed, not the underlying download), the
    // business row may or may not already be FAILED. Re-fetch and only
    // fail the durable job if the business row is still in-flight; if
    // the business side already recorded FAILED, do not retry (avoids
    // double-launching the side effects the next worker tick would
    // otherwise pull in via T13b's bumped maxAttempts).
    const postTask = await loadTaskRow(payload.taskId);
    if (postTask && (postTask.status === "FAILED" || postTask.status === "CANCELLED" || postTask.status === "COMPLETED")) {
      if (postTask.status === "COMPLETED") {
        await completeJob(job.id, DOWNLOAD_EXECUTION_WORKER_ID, {
          taskId: payload.taskId,
          mode: payload.mode,
          status: "already_completed_after_error",
        }, job.attempts);
      } else {
        await failJobTerminal(
          job.id,
          DOWNLOAD_EXECUTION_WORKER_ID,
          (postTask.errorMessage ?? message).slice(0, 2000),
          { attempts: job.attempts },
        );
      }
      logger.info(
        "Download execution job threw but the business row already reached a terminal state; not retrying",
        {
          jobId: job.id,
          taskId: payload.taskId,
          mode: payload.mode,
          businessStatus: postTask.status,
        },
      );
      return true;
    }
    const failed = await failJob(job.id, DOWNLOAD_EXECUTION_WORKER_ID, message.slice(0, 2000), { attempts: job.attempts });
    if (postTask && (postTask.relayMode || payload.mode === "aria2_relay") && failed.count && job.attempts >= job.maxAttempts) {
      const reason = t("backend.downloads.error.executionFailed");
      const changed = await failRelayTask(postTask, reason, true);
      const userId = postTask.createdBy ?? payload.userId;
      if (changed && userId) {
        await notifyDownloadResult(userId, downloadNotificationSource(postTask.url), "failed", reason, postTask.teamId)
          .catch(err => logger.warn("Download failure notification failed", { taskId: postTask.id, error: String(err) }));
      }
    }
    logger.error("Download execution job failed", {
      jobId: job.id,
      taskId: payload.taskId,
      mode: payload.mode,
      error: message,
    });
    return true;
  }
}

/**
 * Downloads handled at once. One place meant a magnet link with no seeders (up to two hours) queued every
 * other download behind it, for every customer, though a direct download needs only a few seconds.
 */
const MAX_CONCURRENT_DOWNLOAD_JOBS = 3;
let activeDownloadJobs = 0;

export async function runDownloadExecutionJobWorkerOnce() {
  const state = getWorkerState();
  // `running` guards the claim only (two ticks must not claim at the same moment); the job itself then runs
  // beside the others.
  if (state.running) {
    logger.warn("Skipping download execution tick because a previous tick is still running");
    return false;
  }
  if (activeDownloadJobs >= MAX_CONCURRENT_DOWNLOAD_JOBS) return false;

  state.running = true;
  let counted = false;
  try {
    const job = await claimNextJob({
      workerId: DOWNLOAD_EXECUTION_WORKER_ID,
      types: [DOWNLOAD_EXECUTION_JOB_TYPE],
      leaseMs: DOWNLOAD_EXECUTION_LEASE_MS,
    });
    if (!job) return false;
    activeDownloadJobs += 1;
    counted = true;
    state.running = false;
    const handled = await handleClaimedJob(job);
    // Runs on both the success and the failure path (handleClaimedJob always
    // resolves the job to a terminal state); best-effort so a prune hiccup
    // never turns a finished download into a worker error. FAILED/CANCELLED
    // rows keep their full 30d window via the job-maintenance terminal sweep
    // (pruneTerminalJobs) — failure history must not vanish after 25 jobs.
    try {
      await pruneTerminalJobsByType({
        type: DOWNLOAD_EXECUTION_JOB_TYPE,
        statuses: [JobStatus.COMPLETED],
        keepLatest: DOWNLOAD_EXECUTION_KEEP_LATEST,
      });
    } catch (pruneError) {
      logger.warn("Failed to prune download.execute terminal jobs", {
        error: pruneError instanceof Error ? pruneError.message : String(pruneError),
      });
    }
    return handled;
  } catch (error) {
    logger.error("Download execution worker tick failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  } finally {
    if (counted) activeDownloadJobs -= 1;
    else state.running = false; // A dispatched job already released its claim guard.
  }
}

export async function startDownloadJobWorker(options: { intervalMs?: number } = {}) {
  return (await downloadExecutionWorker.start(options)).state;
}

export function stopDownloadJobWorkerForTests() {
  activeDownloadJobs = 0;
  downloadExecutionWorker.stopForTests();
}

