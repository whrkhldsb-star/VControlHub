/**
 * SFTP stale inventory durable job worker.
 *
 * 每 30 分钟扫一轮 SFTP 节点, 给每个健康节点排一个
 * `storage.sftp-stale-inventory` job, worker 调
 * `detectAndPruneSftpStaleInventory` 走 read-only 远端扫描 + DB diff
 * + 软删除 stale 条目。
 *
 * 跟 `sftp-sync-job` 区别: 那个是用户主动触发的"补全 + 清理"全栈同步
 * (有 upsert), 本模块是后台周期的"只清理不补全" 兜底。
 *
 * 范式跟 `sftp-sync-job.ts` 一致: `defineJob` 负责领取、续租、完成与重试,
 * 本模块只提供每个 job 的扫描逻辑。
 */
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { JobStatus, Prisma } from "@prisma/client";

import { config } from "@/lib/config/env";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob, type JobContext } from "@/lib/job/runner";
import { enqueueJob } from "@/lib/job/service";
import { ForbiddenError } from "@/lib/errors";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { assertSftpJobTargets, readSftpJobScope, requireSftpJobActor, type SftpJob } from "./sftp-job-scope";
import { createLogger } from "@/lib/logging";

import {
  detectAndPruneSftpStaleInventory,
  findSftpNodeForStaleInventory,
  listSftpNodesForStaleInventory,
  type SftpStaleInventoryResult,
} from "./sftp-stale-inventory";
import { toJsonValue } from "@/lib/db/json";
import { isRecord } from "@/lib/type-guards";

const logger = createLogger("sftp-stale-inventory-job-worker");

export const SFTP_STALE_INVENTORY_JOB_TYPE = "storage.sftp-stale-inventory";

const SFTP_STALE_INVENTORY_INTERVAL_MS = 30 * 60_000; // 30 min
// 跨 worker lease 公式统一。full-tree 扫描大目录可能要 1-2 min。
const SFTP_STALE_INVENTORY_LEASE_MS = computeLeaseMs("sftp-stale-inventory");
const SFTP_STALE_INVENTORY_WORKER_ID = `${
  config.app.hostname || "vcontrolhub"
}:sftp-stale-inventory:${process.pid}`;

const DEFAULT_MAX_DEPTH = 5;
const PERIODIC_SWEEP_TITLE = "SFTP stale inventory sweep (all nodes)";
/** Nodes one periodic sweep scans; the rest wait for the next run. */
const PERIODIC_SWEEP_NODES_PER_RUN = 4;
const lastSweepAt = new Map<string, number>();

type SftpStaleInventoryJobPayload = {
  nodeId?: string;
  /** When set (including empty), only these node ids are scanned — used for team-scoped API "all" jobs. */
  nodeIds?: string[];
  maxDepth?: number;
  dryRun?: boolean;
  reason?: string;
};

export function parseSftpStaleInventoryJobPayload(
  payload: Prisma.JsonValue,
): SftpStaleInventoryJobPayload {
  if (!isRecord(payload)) return {};
  const rawNodeIds = payload.nodeIds;
  const nodeIds = Array.isArray(rawNodeIds)
    ? rawNodeIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      )
    : undefined;
  return {
    nodeId: typeof payload.nodeId === "string" ? payload.nodeId : undefined,
    // Preserve empty array: team-scoped "all" with zero visible nodes must not widen to global.
    nodeIds: Array.isArray(rawNodeIds) ? nodeIds : undefined,
    maxDepth:
      typeof payload.maxDepth === "number" && Number.isFinite(payload.maxDepth)
        ? Math.max(0, Math.min(10, Math.floor(payload.maxDepth)))
        : undefined,
    dryRun: typeof payload.dryRun === "boolean" ? payload.dryRun : undefined,
    reason: typeof payload.reason === "string" ? payload.reason : undefined,
  };
}

async function scanOneNode(input: {
  signal: AbortSignal;
  node: Awaited<ReturnType<typeof listSftpNodesForStaleInventory>>[number];
  maxDepth?: number;
  dryRun?: boolean;
}): Promise<SftpStaleInventoryResult> {
  // Skip unhealthy nodes (失败节点不重复扫描)
  if (input.node.healthStatus === "UNHEALTHY") {
    logger.warn("Skipping stale inventory for unhealthy SFTP node", {
      nodeId: input.node.id,
      nodeName: input.node.name,
      lastError: input.node.lastHealthError,
    });
    return {
      nodeId: input.node.id,
      nodeName: input.node.name,
      basePath: input.node.basePath,
      scanned: 0,
      stale: 0,
      errors: [
        `Node health status is UNHEALTHY, skipped: ${input.node.lastHealthError ?? "unknown"}`,
      ],
      durationMs: 0,
      dryRun: input.dryRun ?? false,
    };
  }

  return detectAndPruneSftpStaleInventory({
    signal: input.signal,
    node: input.node,
    maxDepth: input.maxDepth,
    dryRun: input.dryRun,
  });
}

/** The runner renews the lease for the whole sweep; progress names the node being scanned. */
async function executeStaleInventoryJob(job: SftpJob & { title: string }, reportProgress: JobContext["reportProgress"], signal: AbortSignal) {
  const payload = parseSftpStaleInventoryJobPayload(job.payload);
  const maxDepth = payload.maxDepth ?? DEFAULT_MAX_DEPTH;
  const dryRun = payload.dryRun ?? false;

  await reportProgress(encodeStructuredMessage(payload.nodeId
    ? { code: "backend.stored.progress.scanNode", params: { node: payload.nodeId } }
    : payload.nodeIds
      ? { code: "backend.stored.scanScoped", params: { count: payload.nodeIds.length } }
      : { code: "backend.stored.scanAll" }));

  // Early API jobs also stored just a reason. Their titles differ from the
  // periodic producer's even after account deletion clears the creator FK.
  const periodic = job.title === PERIODIC_SWEEP_TITLE && job.createdBy === null && job.teamId === null && isRecord(job.payload)
    && typeof job.payload.reason === "string" && Object.keys(job.payload).length === 1;
  const nodeIds = payload.nodeId ? [payload.nodeId] : payload.nodeIds;
  const scope = periodic ? null : readSftpJobScope(job, nodeIds, "storage:manage-node");
  const actor = scope ? await requireSftpJobActor(scope) : undefined;

  let nodes;
  if (payload.nodeId) {
    const node = await findSftpNodeForStaleInventory(payload.nodeId, actor);
    nodes = node ? [node] : [];
  } else {
    nodes = await listSftpNodesForStaleInventory(actor, nodeIds);
  }
  if (scope) {
    assertSftpJobTargets(scope.targetTeams, nodes);
  } else {
    nodes.sort((a, b) => (lastSweepAt.get(a.id) ?? 0) - (lastSweepAt.get(b.id) ?? 0));
    nodes = nodes.slice(0, PERIODIC_SWEEP_NODES_PER_RUN);
  }

  const results: SftpStaleInventoryResult[] = [];
  for (let node of nodes) {
    signal.throwIfAborted();
    // A previous node may have taken minutes to scan. Recheck before opening
    // the next connection, including when an administrator queued a fleet job.
    if (scope && results.length > 0) {
      const currentActor = await requireSftpJobActor(scope);
      const currentNode = await findSftpNodeForStaleInventory(node.id, currentActor);
      if (!currentNode || currentNode.teamId !== node.teamId) throw new ForbiddenError(encodeStructuredMessage({ code: "backend.storage.sftpJobTargetChanged" }));
      node = currentNode;
    }
    lastSweepAt.set(node.id, Date.now());
    await reportProgress(encodeStructuredMessage({
      code: "backend.stored.progress.scanNodeOf", params: { node: node.name, index: results.length + 1, total: nodes.length },
    }));
    results.push(await scanOneNode({ node, maxDepth, dryRun, signal }));
  }

  const mode = payload.nodeId ? "single" : scope ? "scoped" : "all";
  logSweepNodeErrors(job.id, mode, results);
  return toJsonValue({ mode, results, totals: summarize(results) });
}

function summarize(results: SftpStaleInventoryResult[]) {
  return {
    nodes: results.length,
    scanned: results.reduce((sum, r) => sum + r.scanned, 0),
    stale: results.reduce((sum, r) => sum + r.stale, 0),
    errors: results.reduce((sum, r) => sum + r.errors.length, 0),
    durationMs: results.reduce((sum, r) => sum + r.durationMs, 0),
  };
}

/**
 * A node result carrying only an "…skipped" error (UNHEALTHY node, non-SFTP
 * type) is a BENIGN, by-design skip (don't repeatedly scan failed
 * nodes — health is tracked separately). A node with any other error string
 * had a *real* scan failure (credentials unavailable, DB diff failed, a
 * directory listing threw).
 */
function realErrorsOf(result: SftpStaleInventoryResult): string[] {
  return result.errors.filter((e) => !/\bskipped\b/i.test(e));
}

/**
 * Except for cancellation, scanOneNode records per-node failures in `result.errors`
 * so the job can still completeJob and persist the structured per-node
 * diagnostics (a failJob would drop that payload for a bare error string).
 * The tradeoff is that a sweep whose nodes all failed to scan still reports
 * COMPLETED, indistinguishable from a healthy sweep at the job.status level —
 * invisible to status-based alerting. Surface real (non-skip) per-node errors
 * into the log so they are not silently buried in the result JSON.
 */
function logSweepNodeErrors(
  jobId: string,
  mode: string,
  results: SftpStaleInventoryResult[],
): void {
  const failedNodes = results
    .map((r) => ({ result: r, real: realErrorsOf(r) }))
    .filter((x) => x.real.length > 0);
  if (failedNodes.length === 0) return;
  logger.warn("SFTP stale inventory sweep completed with per-node scan errors", {
    jobId,
    mode,
    failedNodeCount: failedNodes.length,
    totalNodes: results.length,
    nodes: failedNodes.map((x) => ({
      nodeId: x.result.nodeId,
      nodeName: x.result.nodeName,
      scanned: x.result.scanned,
      errors: x.real,
    })),
  });
}

/**
 * Periodic PRODUCER for the background stale-inventory sweep.
 *
 * The queue consumer only claims; without a producer,
 * nothing enqueues a system-wide sweep, so the "background periodic cleanup"
 * documented at the top of this module only ran when a human hit the API route.
 * Mirror of health sampling's `enqueueHealthSampleIfIdle`: enqueue at most one
 * GLOBAL (all-nodes) sweep at a time, gated by an advisory lock plus an
 * already-in-flight check, so repeated ticks (and manual API jobs) never stack.
 *
 * A global sweep carries no `nodeId`/`nodeIds` in its payload, so
 * `executeStaleInventoryJob` scans every node returned by
 * `listSftpNodesForStaleInventory()`.
 */
export async function enqueueSftpStaleInventorySweepIfIdle(
  reason: string,
): Promise<boolean> {
  const release = await acquireAdvisoryLock(
    "sftp-stale-inventory-enqueue",
    "global",
  );
  try {
    const active = await prisma.job.findFirst({
      where: {
        type: SFTP_STALE_INVENTORY_JOB_TYPE,
        status: { in: [JobStatus.PENDING, JobStatus.RUNNING] },
      },
      select: { id: true },
    });
    if (active) return false;
    await enqueueJob({
      type: SFTP_STALE_INVENTORY_JOB_TYPE,
      title: PERIODIC_SWEEP_TITLE,
      payload: { reason },
      maxAttempts: 1,
    });
    return true;
  } finally {
    await release();
  }
}

const worker = defineJob({
  type: SFTP_STALE_INVENTORY_JOB_TYPE,
  workerId: SFTP_STALE_INVENTORY_WORKER_ID,
  globalKey: "__vcontrolhubSftpStaleInventoryWorker",
  intervalMs: SFTP_STALE_INVENTORY_INTERVAL_MS,
  leaseMs: SFTP_STALE_INVENTORY_LEASE_MS,
  retryAfterMs: 5 * 60_000,
  // Without this producer the queue is a pure consumer, and a system-wide sweep only ran when someone used the API.
  beforePoll: (reason) => enqueueSftpStaleInventorySweepIfIdle(reason),
  async run({ job, reason, reportProgress, signal }) {
    try {
      return { result: await executeStaleInventoryJob(job, reportProgress, signal) };
    } catch (error) {
      // A revoked actor or a node that changed hands will not come back on a retry.
      if (!(error instanceof ForbiddenError)) throw error;
      logger.error("SFTP stale inventory job failed", { reason, jobId: job.id, error: localizeStoredSentence(error.message, "en") });
      return { terminalError: error.message };
    }
  },
  afterFailure(job, error, reason) {
    logger.error("SFTP stale inventory job failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping SFTP stale inventory tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("SFTP stale inventory worker started", { intervalMs, workerId: SFTP_STALE_INVENTORY_WORKER_ID });
  },
});

/** Whether a job was claimed, including one that then failed. */
export function runSftpStaleInventoryJobWorkerOnce(reason = "manual") {
  return worker.runNext(reason);
}

export async function startSftpStaleInventoryWorker() {
  return (await worker.startWorker()).state;
}

export const stopSftpStaleInventoryWorkerForTests = worker.stop;
