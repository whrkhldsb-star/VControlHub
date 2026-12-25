import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { Prisma } from "@prisma/client";

import { config } from "@/lib/config/env";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob, type JobContext } from "@/lib/job/runner";
import { ForbiddenError } from "@/lib/errors";
import { assertStorageAccess } from "./access-control";
import { storageDirectoryListing } from "./drivers/capabilities";
import { assertSftpJobTargets, readSftpJobScope, requireSftpJobActor, type SftpJob } from "./sftp-job-scope";
import { normalizeRemoteRelativePath } from "./remote-path";
import { createLogger } from "@/lib/logging";
import { getSftpSyncNode, syncSftpDirectoryEntries, type SftpSyncResult } from "./sftp-sync";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { toJsonValue } from "@/lib/db/json";
import { isRecord } from "@/lib/type-guards";

const logger = createLogger("sftp-sync-job-worker");

export const SFTP_SYNC_JOB_TYPE = "storage.sftp-sync";
const SFTP_SYNC_WORKER_INTERVAL_MS = 15_000;
// 跨 worker lease 公式统一。computeLeaseMs 默认返 preset (= SFTP_SYNC_WORKER_LEASE_MS 等同原值)。
const SFTP_SYNC_WORKER_LEASE_MS = computeLeaseMs("sftp-sync");
const SFTP_SYNC_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:sftp-sync:${process.pid}`;

type SftpSyncJobPayload = {
  nodeId: string;
  remotePath?: string;
  recursive?: boolean;
  maxDepth?: number;
};

export function parseSftpSyncJobPayload(
  payload: Prisma.JsonValue,
): SftpSyncJobPayload {
  if (
    !isRecord(payload) ||
    typeof payload.nodeId !== "string" ||
    payload.nodeId.trim().length === 0
  ) {
    throw new Error(encodeStructuredMessage({ code: "backend.storage.syncJobMissingNode" }));
  }
  return {
    nodeId: payload.nodeId,
    remotePath:
      typeof payload.remotePath === "string" ? payload.remotePath : undefined,
    recursive:
      typeof payload.recursive === "boolean" ? payload.recursive : false,
    maxDepth: typeof payload.maxDepth === "number" ? payload.maxDepth : 1,
  };
}

/** At most this many individual entry failures are quoted in the job error. */
const MAX_REPORTED_SYNC_ERRORS = 10;

/**
 * A scan collects per-entry failures (an unreadable subdirectory, one row that
 * would not upsert) next to the rows it did write, so the job error has to carry
 * both halves: joining the raw list dropped the counts, leaving an operator
 * unable to tell "nothing synced" from "9 998 synced, 2 directories
 * unreadable", and one message per failed file made the string unbounded.
 * Mirrors the synchronous `?wait=1` route, which answers 207 with counts plus
 * errors when a run only partially succeeds.
 */
export function formatSftpSyncFailure(result: SftpSyncResult): string {
  const wrote =
    result.synced > 0 ||
    result.created > 0 ||
    result.updated > 0 ||
    result.deleted > 0;
  const shown = result.errors.slice(0, MAX_REPORTED_SYNC_ERRORS);
  const omitted = result.errors.length - shown.length;
  const reasons = shown.join("; ");
  const detail = omitted ? encodeStructuredMessage({ code: "backend.stored.syncMore", params: { reasons, omitted } }) : reasons;
  const { synced, created, updated, deleted } = result;
  return limitStoredMessage(encodeStructuredMessage({
    code: wrote ? "backend.stored.syncPartial" : "backend.stored.syncFailed",
    params: { synced, created, updated, deleted, errors: result.errors.length, detail },
  }));
}

/** The runner renews the lease while the directory sync runs. */
async function executeSftpSyncJob(job: SftpJob, reportProgress: JobContext["reportProgress"], signal: AbortSignal) {
  const payload = parseSftpSyncJobPayload(job.payload);
  await reportProgress(encodeStructuredMessage({ code: "backend.stored.progress.sftpNodes" }));

  const scope = readSftpJobScope(job, [payload.nodeId], "storage:write");
  const actor = await requireSftpJobActor(scope);
  const node = await getSftpSyncNode(payload.nodeId, actor);
  if (!node) throw new ForbiddenError(encodeStructuredMessage({ code: "backend.storage.sftpJobTargetChanged" }));
  assertSftpJobTargets(scope.targetTeams, [node]);
  if (storageDirectoryListing(node.driver) !== "sftp") throw new Error(encodeStructuredMessage({ code: "backend.storage.notSftpNode" }));

  const remotePath = normalizeRemoteRelativePath(payload.remotePath);
  const access = await assertStorageAccess({ session: actor, storageNodeId: node.id, relativePath: remotePath, operation: "write" });
  if (!access.allowed) throw new ForbiddenError(encodeStructuredMessage({ code: "backend.execution.storageRevoked" }));
  await reportProgress(encodeStructuredMessage({ code: "backend.stored.progress.syncNode", params: { node: node.name } }));
  const result = await syncSftpDirectoryEntries({
    node,
    remotePath,
    recursive: payload.recursive,
    maxDepth: payload.maxDepth,
    signal,
  });

  if (result.errors.length > 0) {
    throw new Error(formatSftpSyncFailure(result));
  }
  return toJsonValue(result);
}

const worker = defineJob({
  type: SFTP_SYNC_JOB_TYPE,
  workerId: SFTP_SYNC_WORKER_ID,
  globalKey: "__vcontrolhubSftpSyncWorker",
  intervalMs: SFTP_SYNC_WORKER_INTERVAL_MS,
  leaseMs: SFTP_SYNC_WORKER_LEASE_MS,
  retryAfterMs: 60_000,
  async run({ job, reason, reportProgress, signal }) {
    try {
      return { result: await executeSftpSyncJob(job, reportProgress, signal) };
    } catch (error) {
      // A revoked actor or a node that changed hands will not come back on a retry.
      if (!(error instanceof ForbiddenError)) throw error;
      logger.error("SFTP sync job failed", { reason, jobId: job.id, error: localizeStoredSentence(error.message, "en") });
      return { terminalError: error.message };
    }
  },
  afterFailure(job, error, reason) {
    logger.error("SFTP sync job failed", { reason, jobId: job.id, error: localizeStoredSentence(error, "en") });
  },
  onBusy(reason) {
    logger.warn("Skipping SFTP sync job tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("SFTP sync job worker started", { intervalMs, workerId: SFTP_SYNC_WORKER_ID });
  },
});

/** Whether a job was claimed, including one that then failed. */
export function runSftpSyncJobWorkerOnce(reason = "manual") {
  return worker.runNext(reason);
}

export async function startSftpSyncJobWorker() {
  return (await worker.startWorker()).state;
}

export const stopSftpSyncJobWorkerForTests = worker.stop;
