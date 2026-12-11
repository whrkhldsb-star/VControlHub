import { hostname } from "node:os";
import { Prisma, type Job } from "@prisma/client";
import { z } from "zod";
import { loadJobOwnerSession } from "@/lib/api-token/authorization";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, seesAllCustomers, type TeamSession } from "@/lib/auth/team-scope";
import { writeAuditLog } from "@/lib/audit/service";
import { lockForTransaction, tryAcquireAdvisoryLock, tryLockForTransactionShared } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { toJsonValue } from "@/lib/db/json";
import { ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { claimNextJob, completeJob, enqueueJob, failJob, failJobTerminal, heartbeatJob } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { getReadableStorageScope, readableStoragePath } from "@/lib/storage/readable-scope";
import { createRecursiveIndexBudget, emptyRecursiveIndexResult, indexStorageTree, mergeRecursiveIndexResults } from "@/lib/storage/recursive-index";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";
import { emptyMediaScanResult, MEDIA_SCAN_INDEX_LIMITS, scanMediaPage, type MediaScanCursor, type MediaScanIndexing, type MediaScanResult } from "./service";
import { MEDIA_SCAN_JOB_TYPE as TYPE } from "./job-type";

export { MEDIA_SCAN_JOB_TYPE } from "./job-type";
const ACTIVE = ["PENDING", "RUNNING"] satisfies Job["status"][];
const LEGACY_FENCE = "legacy-request";
const LEASE_MS = computeLeaseMs("media-scan");
const WORKER_ID = `${hostname()}:media-scan:${process.pid}`;
const logger = createLogger("media-scan");
const conflict = () => new ConflictError(t("backend.media.scanInProgress"));
const denied = () => new ForbiddenError(t("backend.execution.permissionRevoked"));
const scopeSchema = z.object({ userId: z.string(), teamId: z.string().nullable(), nodeId: z.string().nullable(), nodeTeamId: z.string().nullable() });

type Checkpoint = {
  stage: "indexing" | "scanning"; afterNode?: string; indexMs: number; cursor: MediaScanCursor;
  result: MediaScanResult & { indexing: MediaScanIndexing };
};

function newCheckpoint(): Checkpoint {
  return { stage: "indexing", indexMs: 0, cursor: { phase: "entries" },
    result: { ...emptyMediaScanResult(), indexing: { ...emptyRecursiveIndexResult(), nodes: 0 } } };
}

function statusOf(job: Job) {
  const complete = job.status === "COMPLETED";
  const checkpoint = complete ? null : job.result as Checkpoint | null;
  const stage: Checkpoint["stage"] | "queued" = complete ? "scanning" : checkpoint?.stage ?? (job.status === "PENDING" ? "queued" : "indexing");
  return { id: job.id, status: job.status, stage,
    startedAt: (job.startedAt ?? job.createdAt).toISOString(),
    result: complete ? job.result as MediaScanResult : checkpoint?.result ?? null,
    error: job.status === "FAILED" ? job.errorMessage : null };
}
export type MediaScanStatus = ReturnType<typeof statusOf>;

async function targetFor(session: TeamSession, id: string, readable: Awaited<ReturnType<typeof getReadableStorageScope>>) {
  const node = await prisma.storageNode.findFirst({ where: { id, ...activeCustomerTeamWhere(session) }, select: { id: true, teamId: true } });
  if (!node || !readableStoragePath(readable, id, "", true)) throw new NotFoundError(t("backend.storage.nodeNotFound"));
  return node;
}

function owned(session: TeamSession): Prisma.JobWhereInput {
  // Check the immutable binding too: deleting a customer can SET NULL the Job's FK.
  const teamId = session.currentTeamId ?? null;
  return { type: TYPE, createdBy: session.userId, teamId, payload: teamId === null
    ? { path: ["teamId"], equals: Prisma.JsonNull } : { path: ["teamId"], equals: teamId } };
}

export async function mediaScanStatus(session: TeamSession, id?: string) {
  if (!sessionHasPermission(session, "media:manage") || (!session.currentTeamId && !seesAllCustomers(session))) throw denied();
  const job = await prisma.job.findFirst({ where: { ...owned(session), ...(id ? { id } : { targetStorageNodeId: null }) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  if (!job && id) throw new NotFoundError(apiCopy("apiCopy.task.not.found.b19fa293"));
  return job ? statusOf(job) : null;
}

/** The transaction serializes admission only. No inventory is loaded or traversed here. */
export async function enqueueMediaScan(session: TeamSession, nodeId: string | null, requestKey: string | null) {
  if (!sessionHasPermission(session, "media:manage") || (!session.currentTeamId && !seesAllCustomers(session))) throw denied();
  const target = nodeId ? await targetFor(session, nodeId, await getReadableStorageScope(session)) : null;
  const teamId = session.currentTeamId ?? null;
  return prisma.$transaction(async tx => {
    await lockForTransaction(tx, TYPE, "admission");
    const same = { ...owned(session), targetStorageNodeId: nodeId };
    // A response may be lost after completion. Remember even keys coalesced into another request's job.
    if (requestKey) {
      const prior = await tx.job.findFirst({ where: { ...same, events: { some: { type: "media.scan.request", message: requestKey } } } });
      if (prior) return statusOf(prior);
    }
    if (!await tryLockForTransactionShared(tx, TYPE, LEGACY_FENCE)) throw conflict();
    const active = { type: TYPE, status: { in: ACTIVE } };
    const existing = await tx.job.findFirst({ where: { ...active, ...same } });
    if (!existing) {
      // The selected team is the scope of a FULL scan only. A node scan has its own
      // immutable customer binding, including when submitted from the all-customers view.
      const fullInScope = (team: string | null): Prisma.JobWhereInput => ({ targetStorageNodeId: null, OR: [
        { payload: { path: ["teamId"], equals: Prisma.JsonNull } }, ...(team ? [{ payload: { path: ["teamId"], equals: team } }] : []),
      ] });
      const overlap: Prisma.JobWhereInput = target ? { OR: [{ targetStorageNodeId: target.id }, fullInScope(target.teamId)] }
        : teamId ? { OR: [fullInScope(teamId), { targetStorageNodeId: { not: null }, payload: { path: ["nodeTeamId"], equals: teamId } }] } : {};
      if (await tx.job.findFirst({ where: { ...active, ...overlap }, select: { id: true } })) throw conflict();
    }
    const job = existing ?? await enqueueJob({ type: TYPE, title: TYPE, createdBy: session.userId, teamId, targetStorageNodeId: nodeId,
      payload: { userId: session.userId, teamId, nodeId, nodeTeamId: target?.teamId ?? null } }, tx);
    if (requestKey) await tx.jobEvent.create({ data: { jobId: job.id, type: "media.scan.request", message: requestKey } });
    return statusOf(job);
  });
}

/** Legacy callers run synchronously and have no durable scope row. Hold one global session lock
 * through that request; durable admission checks its shared counterpart before it commits. */
export async function admitLegacyMediaScan() {
  const release = await tryAcquireAdvisoryLock(TYPE, LEGACY_FENCE);
  if (!release) throw conflict();
  try {
    if (await prisma.job.findFirst({ where: { type: TYPE, status: { in: ACTIVE } }, select: { id: true } })) throw conflict();
    return release;
  } catch (error) { await release(); throw error; }
}

/** Reclaim resumes the first uncommitted node or media page. Media writes and their checkpoint
 * share a transaction, fenced by worker, claim generation and lease; a stale attempt rolls back. */
export async function executeMediaScan(job: Job, workerId: string, shutdown?: AbortSignal) {
  const scope = scopeSchema.safeParse(job.payload);
  if (!scope.success || scope.data.teamId !== job.teamId || scope.data.userId !== job.createdBy || scope.data.nodeId !== job.targetStorageNodeId) throw denied();
  const { userId, teamId, nodeId, nodeTeamId } = scope.data;
  const actorForStage = async () => {
    const actor = await loadJobOwnerSession(userId, teamId);
    if (!actor || actor.currentTeamId !== teamId || !sessionHasPermission(actor, "media:manage")) throw denied();
    const readable = await getReadableStorageScope(actor);
    if (nodeId && (await targetFor(actor, nodeId, readable)).teamId !== nodeTeamId) throw denied();
    return { actor, readable };
  };
  const cp = job.result as Checkpoint | null ?? newCheckpoint();
  const started = (job.startedAt ?? new Date()).getTime();
  const save = async (tx: Prisma.TransactionClient, stageChange = false) => {
    cp.result.durationMs = Math.max(0, Date.now() - started);
    const saved = await tx.job.updateMany({ where: { id: job.id, workerId, attempts: job.attempts, status: "RUNNING", leaseExpiresAt: { gt: new Date() } },
      data: { result: toJsonValue(cp), progress: cp.stage } });
    if (!saved.count) throw new LeaseLostError(job.id);
    if (stageChange) await tx.jobEvent.create({ data: { jobId: job.id, workerId, type: "progress", message: cp.stage } });
  };

  await runWithLeaseHeartbeat({ jobId: job.id, attempts: job.attempts, leaseMs: LEASE_MS,
    heartbeat: attempts => heartbeatJob(job.id, workerId, { attempts, leaseMs: LEASE_MS }),
    run: async lease => {
      const signal = shutdown ? AbortSignal.any([shutdown, lease]) : lease;
      signal.throwIfAborted();
      if (cp.stage === "indexing") {
        const { actor, readable } = await actorForStage();
        const total = cp.result.indexing;
        const start = Date.now(), previousMs = cp.indexMs;
        const budget = createRecursiveIndexBudget({ ...MEDIA_SCAN_INDEX_LIMITS,
          maxDirectories: MEDIA_SCAN_INDEX_LIMITS.maxDirectories - total.directories, maxDurationMs: MEDIA_SCAN_INDEX_LIMITS.maxDurationMs - previousMs });
        await prisma.$transaction(tx => save(tx, !job.result));
        inventory: for (;;) {
          const nodes = await prisma.storageNode.findMany({ where: { ...activeCustomerTeamWhere(actor),
            ...(nodeId && { id: nodeId, teamId: nodeTeamId }), ...(cp.afterNode && { AND: [{ id: { gt: cp.afterNode } }] }) },
            orderBy: { id: "asc" }, take: 500, select: { id: true, driver: true } });
          for (const node of nodes) {
            signal.throwIfAborted();
            if (readableStoragePath(readable, node.id, "", true)) {
              if (budget.directoriesLeft <= 0 || Date.now() >= budget.deadline) {
                const reason = budget.directoriesLeft <= 0 ? "directoryLimit" : "timeLimit";
                total.partial = true;
                if (!total.reasons.includes(reason)) total.reasons.push(reason);
                break inventory;
              }
              const indexed = await indexStorageTree({ node, session: actor, readable, budget, signal });
              signal.throwIfAborted();
              total.nodes++;
              // Only coverage and counters leave the worker, never remote paths or transport errors.
              mergeRecursiveIndexResults(total, { ...indexed, errors: [] });
            }
            cp.afterNode = node.id;
            cp.indexMs = previousMs + Date.now() - start;
            await prisma.$transaction(tx => save(tx));
          }
          if (nodes.length < 500) break;
        }
        cp.stage = "scanning";
        await prisma.$transaction(tx => save(tx, true));
      }
      for (;;) {
        signal.throwIfAborted();
        if (cp.cursor.phase === "done") break; // A reclaimed final page has already been authorized and audited.
        const { actor, readable } = await actorForStage();
        await prisma.$transaction(async tx => {
          cp.cursor = await scanMediaPage({ tx, userId, session: actor, readable, target: nodeId ? { id: nodeId, teamId: nodeTeamId } : null,
            cursor: cp.cursor, result: cp.result });
          signal.throwIfAborted();
          await save(tx);
          if (cp.cursor.phase === "done") await writeAuditLog({ actorType: "USER", actorId: userId, teamId, action: TYPE,
            detail: { jobId: job.id, ...cp.result } }, tx);
        }, { timeout: 30_000 });
      }
      signal.throwIfAborted();
      if (!(await completeJob(job.id, workerId, toJsonValue(cp.result), job.attempts)).count) throw new LeaseLostError(job.id);
    } });
}

let current: AbortController | null = null;
const worker = createSingletonIntervalWorker({ globalKey: "__vcontrolhubMediaScanWorker", resolveIntervalMs: () => 5_000,
  tick: () => { void runMediaScanWorkerOnce().catch(error => logger.error("Media scan worker tick failed", error)); } });

export async function runMediaScanWorkerOnce() {
  if (current) return;
  const controller = new AbortController();
  current = controller;
  try {
    const job = await claimNextJob({ types: [TYPE], workerId: WORKER_ID, leaseMs: LEASE_MS });
    if (!job) return;
    try { await executeMediaScan(job, WORKER_ID, controller.signal); }
    catch (error) {
      if (controller.signal.aborted || error instanceof LeaseLostError) return;
      logger.error("Media scan failed", error, { jobId: job.id });
      if (error instanceof ForbiddenError || error instanceof NotFoundError) await failJobTerminal(job.id, WORKER_ID, error.message, { attempts: job.attempts });
      else await failJob(job.id, WORKER_ID, apiCopy("apiCopy.operation.failed.4e1af7c7"), { attempts: job.attempts });
    }
  } finally { current = null; }
}

export const startMediaScanWorker = worker.start;
export function stopMediaScanWorker() { current?.abort(); worker.stopForTests(); }
