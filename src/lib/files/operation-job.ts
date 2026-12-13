import { apiCopy, withApiCopyLocale } from "@/lib/i18n/api-copy";
import { prisma } from "@/lib/db";
import { cancelJob } from "@/lib/job/service";
import { defineJob } from "@/lib/job/runner";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { moveFileWithPolicy } from "./move-with-policy";
import { executeDeleteFile } from "./delete-operation";
import { STORAGE_OPERATION_JOB_WAIT_MS } from "@/lib/storage/operation-lock";
import { copyFileEntry } from "./copy-operation";
import { FILE_OPERATION_JOB_TYPE, FileOperationBusyError, fileOperationSchema, type FileOperationResult } from "./operation-schema";
import { FileOperationUncertainError } from "@/lib/storage/operation-result";
import { createLogger } from "@/lib/logging";
import type { JobEvent } from "@/lib/job/events";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "@/lib/storage/access-control";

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
const leaseMs = 120000;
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
  run: ({ job, signal, reportProgress }) => withApiCopyLocale(
    (job.payload as Record<string, unknown>)?.locale === "zh" ? "zh" : "en",
    async () => {
          const input = fileOperationSchema.parse(job.payload);
          const results: FileOperationResult[] = [];
          let progress = `0/${input.fileEntryIds.length}`;
          await (async () => {
              for (const id of input.fileEntryIds) {
                signal.throwIfAborted();
                const latest = await prisma.job.findUnique({
                  where: { id: job.id },
                  select: { payload: true, status: true },
                });
                if (!latest || latest.status !== "RUNNING") return;
                // A job without a customer is an administrator's from the
                // all-customers view and runs across all customers, as every
                // other job kind does. It used to be refused as a revoked
                // membership, so no bulk copy, move or delete started there
                // ever ran.
                const session = job.createdBy
                  ? await loadJobOwnerSession(job.createdBy, job.teamId)
                  : null;
                if (
                  !session ||
                  !sessionHasPermission(
                    session,
                    input.action === "delete"
                      ? "storage:delete"
                      : "storage:write",
                  )
                )
                  throw new Error(apiCopy("apiCopy.files.op.revoked"));
                if (
                  (latest.payload as Record<string, unknown>).cancelRequested
                ) {
                  await cancelJob(job.id, session);
                  return;
                }
                const names = (job.payload as Record<string, unknown>).names as
                  Record<string, string> | undefined;
                const result: FileOperationResult = {
                  id,
                  name: names?.[id],
                  state: "running",
                };
                results.push(result);
                const checkpoint = await prisma.job.updateMany({
                  where: { id: job.id, status: "RUNNING", workerId },
                  data: { result: { items: results }, progress },
                });
                if (!checkpoint.count) return;
                const locale = (job.payload as Record<string, unknown>).locale === "zh" ? "zh" : "en";
                const busySince = Date.now();
                for (;;) try {
                  if (input.action === "copy") {
                    const copied = await copyFileEntry({
                      session,
                      fileEntryId: id,
                      targetDir: input.targetDir,
                      policy: input.policy,
                      signal,
                      lockWaitMs: STORAGE_OPERATION_JOB_WAIT_MS,
                      onProgress: async (done, total) => {
                        progress = `${results.length - 1}/${input.fileEntryIds.length} (${done}/${total})`;
                        await reportProgress(progress);
                      },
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
                      lockWaitMs: STORAGE_OPERATION_JOB_WAIT_MS,
                    });
                    if (outcome.busy) throw new FileOperationBusyError(outcome.error);
                    if (outcome.error) throw new Error(outcome.error);
                    result.state = outcome.skipped ? "skipped" : "success";
                  } else {
                    const form = new FormData();
                    form.set("fileEntryId", id);
                    form.set("targetDir", input.targetDir);
                    const outcome = await executeDeleteFile(session, form, locale, { lockWaitMs: STORAGE_OPERATION_JOB_WAIT_MS });
                    if (outcome.busy) throw new FileOperationBusyError(outcome.error);
                    if (outcome.error) throw new Error(outcome.error);
                    result.state = "success";
                  }
                  break;
                } catch (error) {
                  // Another operation holds the same paths and nothing was changed: wait for it and try again.
                  if (error instanceof FileOperationBusyError && !signal.aborted && Date.now() - busySince < BUSY_RETRY_BUDGET_MS) {
                    await pause(BUSY_RETRY_PAUSE_MS, signal);
                    const waiting = await prisma.job.findUnique({ where: { id: job.id }, select: { payload: true, status: true } });
                    if (waiting?.status === "RUNNING" && !(waiting.payload as Record<string, unknown>).cancelRequested) continue;
                  }
                  result.state =
                    error instanceof FileOperationUncertainError
                      ? "running"
                      : "error";
                  result.error = (
                    error instanceof Error ? error.message : String(error)
                  ).slice(0, 1000);
                  break;
                }
                progress = `${results.length}/${input.fileEntryIds.length}`;
                await prisma.job.updateMany({
                  where: { id: job.id, status: "RUNNING", workerId },
                  data: { result: { items: results }, progress },
                });
              }
          })();
          const unsettled = results.filter((item) => item.state === "error" || item.state === "running").length;
          // Failed and ambiguous items stay in the result for the retry dialog; the attempt is retried within its budget.
          if (unsettled) return { retryError: apiCopy("apiCopy.files.op.failedCount", { v0: unsettled }) };
          return { result: { items: results } };
    },
  ),
  afterFailure(job, error) {
    logger.error("File operation job failed", { jobId: job.id, error });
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
