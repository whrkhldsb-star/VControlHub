import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { apiCopy, withApiCopyLocale } from "@/lib/i18n/api-copy";
import { prisma } from "@/lib/db";
import { cancelJob } from "@/lib/job/service";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { jobTokenSession } from "@/lib/auth/job-token-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { moveFileWithPolicy } from "./move-with-policy";
import { executeDeleteFile } from "./delete-operation";
import {
  FileOperationUncertainError,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  STORAGE_OPERATION_JOB_WAIT_MS,
} from "@/lib/storage";
import { copyFileEntry } from "./copy-operation";
import { leavesNode, transferFileEntry } from "./transfer-operation";
import { FILE_OPERATION_JOB_TYPE, FileOperationBusyError, fileOperationSchema, type FileOperationResult } from "./operation-schema";
import { createLogger } from "@/lib/logging";
import type { JobEvent } from "@/lib/job/events";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";

const logger = createLogger("file-operation-worker");

/** Historical item names are source paths; copy results may name a different destination.
 * Resolve the entry and authorize all disclosed paths. Free-form errors have no verifiable path binding. */
export async function projectFileOperationEvents(events: JobEvent[], session: SessionPayload) {
  const perEvent = events.map(event => {
    const payload = event.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.items)) return [];
    return payload.items.slice(0, 1000).flatMap(item => {
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string" || typeof item.state !== "string") return [];
      return [{ id: item.id, state: item.state, name: typeof item.name === "string" ? item.name : null, path: typeof item.path === "string" ? item.path : null }];
    });
  });
  const ids = [...new Set(perEvent.flat().map(item => item.id))];
  const entries = ids.length && sessionHasPermission(session, "storage:read") ? await prisma.fileEntry.findMany({
    where: { id: { in: ids.slice(0, 1000) }, storageNode: activeCustomerTeamWhere(session) }, select: { id: true, storageNodeId: true, relativePath: true },
  }) : [];
  const byId = new Map(entries.map(row => [row.id, row]));
  const paths = (item: (typeof perEvent)[number][number]) => {
    const row = byId.get(item.id);
    return row ? [row.relativePath, item.name, item.path].flatMap(p => p === null ? [] : [{ storageNodeId: row.storageNodeId, relativePath: p }]) : [];
  };
  const caps = await getStorageAccessCapabilities({ session, targets: perEvent.flat().flatMap(paths) });
  return events.map((event, index) => ({ ...event,
    message: event.type === "failed" || event.type === "retrying" ? apiCopy("apiCopy.files.op.failed") : event.message,
    payload: perEvent[index]!.length ? { items: perEvent[index]!.flatMap(item => {
      const targets = paths(item);
      if (!targets.length || !targets.every(target => { const k = getStorageAccessCapabilityKey(target); return k && caps.get(k)?.canRead; })) return [];
      return [{ id: item.id, state: item.state, ...(item.name && { name: item.name }), ...(item.path && { path: item.path }) }];
    }) } : null,
  }));
}
const workerId = `file-operations:${process.pid}`;
const leaseMs = computeLeaseMs("file-operations");
/**
 * Jobs run side by side up to this many. One at a time meant a long
 * copy on one node kept every queued copy, move and delete on every other node
 * waiting behind it. Two jobs that work on the same folder still take turns:
 * each item holds the lock of the subtree it changes.
 */
export const FILE_OPERATION_CONCURRENCY = 3;
/** How long an item keeps waiting for another operation on the same paths before it is reported as busy. */
const BUSY_RETRY_BUDGET_MS = 10 * 60_000;
const BUSY_RETRY_PAUSE_MS = 2_000;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(handle);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const handle = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const worker = defineJob({
  type: FILE_OPERATION_JOB_TYPE,
  workerId,
  globalKey: "__vcontrolhubFileOperationWorker",
  intervalMs: 3000,
  leaseMs,
  concurrency: FILE_OPERATION_CONCURRENCY,
  run: ({ job, claim, signal, reportProgress }) => withApiCopyLocale(
    (job.payload as Record<string, unknown>)?.locale === "zh" ? "zh" : "en",
    async () => {
      const input = fileOperationSchema.parse(job.payload);
      // An uncertain item may precede successful moves or pending recycle receipts.
      // Every checkpoint must preserve those later entries, even if this attempt stops early.
      const previous = (job.result as { items?: FileOperationResult[] } | null)?.items ?? [];
      const byId = new Map(previous.map(item => [item.id, item]));
      const orderedResults = () => input.fileEntryIds.map(id => byId.get(id)).filter(item => item !== undefined);
      let processed = orderedResults().filter(item => item.state !== "running").length;
      const bytes = { done: 0, total: 0 };
      const stop = new AbortController();
      const progress = (detail = "") => {
        const text = `${processed}/${input.fileEntryIds.length}${detail}`;
        return input.targetNodeId ? `${text} ${bytes.done}/${bytes.total}B` : text;
      };
      const liveAttempt = () => ({ ...claim, status: "RUNNING" as const, leaseExpiresAt: { gt: new Date() } });
      const cancel = (session: SessionPayload) => ({ settle: () => cancelJob(job.id, session, liveAttempt()) });
      async function cancellationRequested() {
        signal.throwIfAborted();
        const current = await prisma.job.findUnique({ where: liveAttempt(), select: { payload: true } });
        if (!current) throw new LeaseLostError(job.id);
        signal.throwIfAborted();
        return Boolean((current.payload as Record<string, unknown>).cancelRequested);
      }
      async function saveProgress() {
        signal.throwIfAborted();
        const saved = await prisma.job.updateMany({
          where: liveAttempt(),
          data: { result: { items: orderedResults() }, progress: progress() },
        });
        if (!saved.count) throw new LeaseLostError(job.id);
        signal.throwIfAborted();
      }
      let itemProgress = "";
      const onProgress = (done: number, total: number) => {
        itemProgress = ` (${done}/${total})`;
        return reportProgress(progress(itemProgress), null);
      };
      let polled = 0;
      // Every second of a long file: the bytes so far, and whether the person asked to stop.
      const addBytes = (count: number) => {
        bytes.done += count;
        if (Date.now() - polled < 1000) return;
        polled = Date.now();
        void cancellationRequested().then(cancelled => {
          if (cancelled) stop.abort(new Error(encodeStructuredMessage({ code: "apiCopy.files.transfer.stopped" })));
          return reportProgress(progress(itemProgress), null);
        }).catch(() => undefined);
      };

      async function requireOwner(waiting?: FileOperationResult) {
        // A null team denotes the administrator's all-customers view.
        const owner = job.createdBy ? await loadJobOwnerSession(job.createdBy, job.teamId) : null;
        const required = input.action === "delete" ? "storage:delete" : "storage:write";
        const session = owner && Object.hasOwn(payload, "apiTokenId")
          ? await jobTokenSession(owner, payload.apiTokenId, required, { optional: input.action === "delete" ? [] : ["storage:read", "storage:delete"] })
          : owner;
        signal.throwIfAborted();
        if (session && sessionHasPermission(session, required)) {
          return session;
        }
        const message = encodeStructuredMessage({ code: "apiCopy.files.op.revoked" });
        if (waiting) {
          // The busy attempt made no changes, so this item can safely be retried later.
          waiting.state = "error";
          waiting.error = message;
          await saveProgress();
        }
        throw new Error(message);
      }

      const payload = job.payload as Record<string, unknown>;
      const names = payload.names as Record<string, string> | undefined;
      const locale = payload.locale === "zh" ? "zh" : "en";
      for (const id of input.fileEntryIds) {
        const settled = byId.get(id);
        if (settled && settled.state !== "running") continue;
        const cancelled = await cancellationRequested();
        let session = await requireOwner();
        if (cancelled) return cancel(session);

        const result: FileOperationResult = {
          id, name: names?.[id] ?? settled?.name, state: "running",
          ...(settled?.since && {
            path: settled.path, since: settled.since, moveBinding: settled.moveBinding,
            arrived: settled.arrived, deleteBatchId: settled.deleteBatchId,
          }),
        };
        byId.set(id, result);
        await saveProgress();
        const transfer = input.action !== "delete" && input.targetNodeId && (result.since || await leavesNode(id, input.targetNodeId));
        // The entry joins the byte total once its files are known; a takeover counts what arrived before again.
        const before = { done: bytes.done, total: bytes.total };
        const busySince = Date.now();
        for (;;) try {
          if (transfer && input.targetNodeId) {
            const moved = await transferFileEntry({
              session, claim, fileEntryId: id, sourcePath: result.name, targetNodeId: input.targetNodeId, targetDir: input.targetDir, policy: input.policy,
              move: input.action === "move", locale, signal: AbortSignal.any([signal, stop.signal]),
              lockWaitMs: STORAGE_OPERATION_JOB_WAIT_MS, onProgress, bytes: { add: addBytes },
              onPlanned(planned) {
                bytes.done = before.done;
                bytes.total = before.total + planned;
              },
              async onRoot(root, moveBinding) {
                result.path = root;
                result.moveBinding = moveBinding;
                result.since ??= new Date().toISOString();
                await saveProgress();
              },
              async onArrived(deleteBatchId) {
                result.arrived = true;
                result.deleteBatchId = deleteBatchId;
                await saveProgress();
              },
              resume: result.path && result.since ? {
                root: result.path, since: new Date(result.since), moveBinding: result.moveBinding,
                arrived: result.arrived, deleteBatchId: result.deleteBatchId,
              } : undefined,
            });
            result.state = moved.skipped ? "skipped" : "success";
            result.path = moved.path;
          } else if (input.action === "copy") {
            const copied = await copyFileEntry({
              session,
              claim,
              fileEntryId: id,
              targetDir: input.targetDir,
              policy: input.policy,
              signal,
              lockWaitMs: STORAGE_OPERATION_JOB_WAIT_MS,
              onProgress,
            });
            result.state = copied.skipped ? "skipped" : "success";
            result.path = copied.path;
          } else if (input.action === "move") {
            const outcome = await moveFileWithPolicy({
              session,
              fileEntryId: id,
              targetDir: input.targetDir,
              policy: input.policy,
              locale,
              signal,
              claim,
              onProgress,
              lockWaitMs: STORAGE_OPERATION_JOB_WAIT_MS,
            });
            if (outcome.busy) throw new FileOperationBusyError(outcome.error);
            if (outcome.needsReconcile) throw new FileOperationUncertainError(outcome.error);
            if (outcome.error) throw new Error(outcome.error);
            result.state = outcome.skipped ? "skipped" : "success";
          } else {
            const outcome = await executeDeleteFile(session, { fileEntryId: id }, locale, {
              lockWaitMs: STORAGE_OPERATION_JOB_WAIT_MS, attempt: { claim, signal },
            });
            if (outcome.busy) throw new FileOperationBusyError(outcome.error);
            if (outcome.error) throw new Error(outcome.error);
            result.state = "success";
          }
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof LeaseLostError) throw error;
          // A busy item has made no changes. Keep it eligible for retry after cancellation.
          if (error instanceof FileOperationBusyError && Date.now() - busySince < BUSY_RETRY_BUDGET_MS) {
            await pause(BUSY_RETRY_PAUSE_MS, signal);
            if (!await cancellationRequested()) {
              session = await requireOwner(result);
              continue;
            }
            result.state = "error";
            result.error = limitStoredMessage(error.message, 1000);
            await saveProgress();
            return cancel(session);
          }
          result.state = error instanceof FileOperationUncertainError ? "running" : "error";
          result.error = limitStoredMessage(error instanceof Error ? error.message : String(error), 1000);
          break;
        }
        processed++;
        itemProgress = "";
        await saveProgress();
        if (stop.signal.aborted) return cancel(session);
      }
      const results = orderedResults();
      const unsettled = results.filter((item) => item.state === "error" || item.state === "running").length;
      const failed = encodeStructuredMessage({ code: "apiCopy.files.op.failedCount", params: { v0: unsettled } });
      // A copy to another node may be taken over after a crash, never repeated because an entry failed.
      if (unsettled) return input.targetNodeId ? { terminalError: failed, result: { items: results } } : { retryError: failed };
      return { result: { items: results } };
    },
  ),
  afterFailure(job, error) {
    logger.error("File operation job failed", { jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
});

export function runFileOperationWorkerOnce(reason = "manual") {
  return worker.runNext(reason);
}

export async function startFileOperationWorker() {
  await worker.startWorker();
}

export function stopFileOperationWorker() {
  worker.stop();
}
