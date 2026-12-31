import { ForbiddenError } from "@/lib/errors";
import type { RoleKey } from "@/lib/auth/rbac";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

import {
  abandonStalePendingBackupRecords,
  getBackupRecord,
  drillBackupRecord,
  pruneOldBackupRecordsNow,
  runExistingBackupRecord,
} from "@/lib/backup/service";
import { config } from "@/lib/config/env";
import { computeLeaseMs } from "@/lib/job/lease";
import { ownsJobDetail } from "@/lib/job/detail-query";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { poll } from "@/lib/job/poll";
import { defineJob, type JobContext } from "@/lib/job/runner";
import { isRecord } from "@/lib/type-guards";
import { enqueueJob } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { canCreatePlatformBackup } from "./service-crud";
import { platformBackupJobResult } from "./record-dto";
import { BACKUP_CREATE_JOB_TYPE } from "./service-types";

const logger = createLogger("backup-job-worker");

class PermanentBackupJobError extends Error {}

// Defined beside the record helpers: the stale-record sweep there checks this job's lease.
export { BACKUP_CREATE_JOB_TYPE };
export const BACKUP_RETENTION_JOB_TYPE = "backup.retention";
export const BACKUP_DRILL_JOB_TYPE = "backup.drill";
export const BACKUP_OFFSITE_SYNC_JOB_TYPE = "backup.offsite-sync";

const BACKUP_JOB_TYPES = [
  BACKUP_CREATE_JOB_TYPE,
  BACKUP_RETENTION_JOB_TYPE,
  BACKUP_DRILL_JOB_TYPE,
  BACKUP_OFFSITE_SYNC_JOB_TYPE,
] as const;
const DEFAULT_POLL_MS = 5_000;
const STALE_PENDING_SWEEP_MS = 15 * 60_000;
const WORKER_ID = `${config.app.hostname || "vcontrolhub"}:backup:${process.pid}`;
const LEASE_MS = computeLeaseMs("backup");

type BackupRetentionPayload = {
  olderThanDays?: number;
  keepLatestPerType?: number;
  projectRoot?: string;
  teamId?: string | null;
  /** After a scheduled backup: that schedule's retention, applied to its own backups. */
  scheduleId?: string;
  /** Retention of the platform's own backups (no customer), made in the all-customers view. */
  platformScope?: boolean;
  /** The platform's daily tick: offsite objects only; local records are pruned per customer. */
  offsiteOnly?: boolean;
};

function backupPayloadScope(payload: Record<string, unknown>) {
  const { projectRoot, teamId, scheduleId } = payload;
  return {
    projectRoot: typeof projectRoot === "string" ? projectRoot.trim() || undefined : undefined,
    teamId: typeof teamId === "string" ? teamId.trim() || null : null,
    scheduleId: typeof scheduleId === "string" ? scheduleId.trim() || undefined : undefined,
  };
}

function retentionDays(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function parseRetentionPayload(
  payload: Prisma.JsonValue,
): BackupRetentionPayload {
  if (payload == null) return {};
  if (!isRecord(payload)) {
    throw new PermanentBackupJobError(encodeStructuredMessage({ code: "backend.stored.backupPayloadInvalid" }));
  }
  const scope = backupPayloadScope(payload);
  const keepLatestPerType =
    typeof payload.keepLatestPerType === "number" &&
    Number.isFinite(payload.keepLatestPerType) &&
    payload.keepLatestPerType >= 0
      ? Math.floor(payload.keepLatestPerType)
      : undefined;
  return {
    ...scope,
    olderThanDays: retentionDays(payload.olderThanDays),
    keepLatestPerType,
    platformScope: payload.platformScope === true && !scope.teamId,
    offsiteOnly: payload.offsiteOnly === true,
  };
}

async function pruneScheduledBackups(payload: BackupRetentionPayload, signal: AbortSignal) {
  signal.throwIfAborted();
  const base = {
    keepLatestPerType: payload.keepLatestPerType,
    projectRoot: payload.projectRoot,
    teamId: payload.teamId,
    platformScope: payload.platformScope,
    signal,
  };
  const schedule = await prisma.backupSchedule.findFirst({
    where: { id: payload.scheduleId, teamId: payload.teamId ?? null, status: "ACTIVE" }, select: { retentionDays: true },
  });
  if (!schedule?.retentionDays) return null;
  return pruneOldBackupRecordsNow({ ...base, olderThanDays: schedule.retentionDays, scheduleId: payload.scheduleId });
}

function parseCreatePayload(payload: Prisma.JsonValue) {
  if (
    !isRecord(payload) ||
    typeof payload.backupId !== "string" ||
    !payload.backupId.trim()
  ) {
    throw new PermanentBackupJobError(encodeStructuredMessage({ code: "backend.stored.backupPayloadInvalid" }));
  }
  return {
    ...backupPayloadScope(payload),
    backupId: payload.backupId.trim(),
  };
}

function workerSession(
  job: { createdBy?: string | null; teamId?: string | null },
  payloadTeamId?: string | null,
):
  | { userId: string; roles: RoleKey[]; currentTeamId: string | null }
  | undefined {
  const teamId = (payloadTeamId && payloadTeamId.trim()) || job.teamId || null;
  if (!teamId) return undefined;
  // Do NOT elevate to admin: team:manage would make teamWhere() empty and ignore team boundaries.
  // Scope is enforced via currentTeamId only (operator-equivalent for backup job execution).
  return {
    userId: job.createdBy ?? "system",
    roles: ["operator" as RoleKey],
    currentTeamId: teamId,
  };
}

async function requirePlatformBackupOwner(userId: string | null) {
  if (!userId || !await canCreatePlatformBackup(userId)) throw new ForbiddenError(encodeStructuredMessage({ code: "backend.execution.ownerInactive" }));
}

async function createBackup({ job, claim, signal, reportProgress }: JobContext) {
  const payload = parseCreatePayload(job.payload);
  const session = workerSession(job, payload.teamId);
  const record = await getBackupRecord(payload.backupId, session);
  if (!record || !ownsJobDetail(job, record)) {
    return { terminalError: encodeStructuredMessage({ code: "backend.stored.backupRecordMissing" }) };
  }

  await reportProgress(encodeStructuredMessage({ code: `backend.stored.progress.backup.${record.type}` }));
  const backup = await runExistingBackupRecord({
    id: payload.backupId,
    requestedBy: job.createdBy ?? null,
    projectRoot: payload.projectRoot,
    session,
    claim,
    signal,
  });
  // A failed record has consumed its PENDING claim. Retrying the job would
  // replace its real failure with a conflict from the record claim.
  if (backup.status !== "COMPLETED") {
    const message = backup.errorMessage || encodeStructuredMessage({
      code: "backend.stored.backupEndedAs", params: { status: encodeStructuredMessage({ code: `backend.stored.backupStatus.${backup.status}` }) },
    });
    logger.error("backup create job finished without COMPLETED status", {
      jobId: job.id, backupId: backup.id, status: backup.status, error: localizeStoredSentence(message, "en"),
    });
    return { terminalError: message };
  }
  return {
    result: platformBackupJobResult(backup),
    async afterComplete() {
      if (!payload.scheduleId) return;
      const teamId = payload.teamId ?? job.teamId ?? backup.teamId ?? null;
      await enqueueJob({
        type: BACKUP_RETENTION_JOB_TYPE,
        title: "Clean up old backups (automatic retention policy)",
        payload: {
          ...(teamId ? { teamId } : { platformScope: true }),
          projectRoot: payload.projectRoot,
          scheduleId: payload.scheduleId,
        },
        createdBy: job.createdBy ?? null,
        teamId,
        maxAttempts: 1,
      });
    },
  };
}

async function runOffsiteRetention(signal: AbortSignal) {
  try {
    const { pruneOffsiteObjects } = await import("./offsite-retention");
    const offsite = await pruneOffsiteObjects({ signal });
    signal.throwIfAborted();
    if (offsite.enabled && offsite.skipped) {
      return { terminalError: encodeStructuredMessage({ code: "backend.stored.offsiteRetentionConfig" }) };
    }
    if (offsite.errorCount) {
      return { retryError: encodeStructuredMessage({
        code: "backend.stored.offsiteRetentionPartial", params: { deleted: offsite.deleted, errors: offsite.errorCount },
      }) };
    }
    return { result: { retention: null, offsite } };
  } catch (error) {
    if (error instanceof LeaseLostError || signal.aborted) throw error;
    logger.warn("offsite retention failed", { error: error instanceof Error ? error.message : String(error) });
    return { retryError: encodeStructuredMessage({ code: "backend.stored.offsiteRetentionFailed" }) };
  }
}

async function runRetention({ job, signal, reportProgress }: JobContext) {
  const payload = parseRetentionPayload(job.payload);
  // Only the system daily offsite sweep has no submitting account.
  if (job.createdBy || !payload.offsiteOnly) await requirePlatformBackupOwner(job.createdBy);
  await reportProgress(encodeStructuredMessage({ code: "backend.stored.progress.backupCleanup" }));
  if (payload.offsiteOnly) return runOffsiteRetention(signal);
  const summary = payload.scheduleId
    ? await pruneScheduledBackups(payload, signal)
    : await pruneOldBackupRecordsNow({
        olderThanDays: payload.olderThanDays,
        keepLatestPerType: payload.keepLatestPerType,
        projectRoot: payload.projectRoot,
        teamId: payload.teamId,
        platformScope: payload.platformScope,
        signal,
      });
  signal.throwIfAborted();
  const retention = summary && {
    deletedRecords: summary.deletedRecords,
    filesDeleted: summary.filesDeleted,
    filesSkipped: summary.filesSkipped,
    fileErrors: summary.fileErrors,
    olderThanDays: summary.olderThanDays,
    keepLatestPerType: summary.keepLatestPerType,
    cutoff: summary.cutoff.toISOString(),
    oldestKeptByType: Object.fromEntries(
      Object.entries(summary.oldestKeptByType).map(([key, date]) => [key, date?.toISOString() ?? null]),
    ),
  };
  return { result: { retention, offsite: null } };
}

async function syncOffsite({ job, signal, reportProgress }: JobContext) {
  await reportProgress(encodeStructuredMessage({ code: "backend.stored.progress.offsiteUpload" }));
  const { retryPendingOffsiteUploads, sendOffsiteFailureAlert } = await import("./offsite-uploader");
  signal.throwIfAborted();
  const local = await retryPendingOffsiteUploads({ projectRoot: config.app.appDir, signal });
  signal.throwIfAborted();
  const { retryPendingVpsOffsiteUploads } = await import("./vps-backup-service");
  const vps = await retryPendingVpsOffsiteUploads({ signal });
  signal.throwIfAborted();
  const observed = local.observed + vps.observed;
  const failed = local.failed + vps.failed;
  if (failed) {
    if (job.attempts <= 1) {
      const { loadOffsiteConfig } = await import("@/lib/settings/offsite");
      const recipient = await loadOffsiteConfig().then(offsite => offsite.failureAlertRecipient).catch(() => null);
      signal.throwIfAborted();
      await sendOffsiteFailureAlert({
        recipient,
        backupLabel: encodeStructuredMessage({ code: "backend.stored.offsiteBatch", params: { failed, observed } }),
        error: [...local.errors, ...vps.errors].slice(0, 5).join("\n"),
      });
    }
    return { retryError: encodeStructuredMessage({ code: "backend.stored.offsiteSyncFailed", params: { failed, observed } }) };
  }
  return {
    result: {
      local,
      vps,
      observed,
      uploaded: local.uploaded + vps.uploaded,
      failed,
      skipped: local.skipped + vps.skipped,
    },
  };
}

async function dispatch(context: JobContext) {
  const { job, signal, reportProgress } = context;
  switch (job.type) {
    case BACKUP_CREATE_JOB_TYPE:
      return createBackup(context);
    case BACKUP_RETENTION_JOB_TYPE:
      return runRetention(context);
    case BACKUP_OFFSITE_SYNC_JOB_TYPE:
      return syncOffsite(context);
    case BACKUP_DRILL_JOB_TYPE: {
      await requirePlatformBackupOwner(job.createdBy);
      const payload = parseCreatePayload(job.payload);
      await reportProgress(encodeStructuredMessage({ code: "backend.stored.progress.backupDrill" }));
      const drillReport = await drillBackupRecord({
        signal,
        id: payload.backupId,
        projectRoot: payload.projectRoot,
        session: workerSession(job, payload.teamId),
      });
      return { result: { drillReport } };
    }
    default:
      return { terminalError: encodeStructuredMessage({ code: "backend.stored.backupJobUnsupported", params: { type: job.type } }) };
  }
}

const worker = defineJob<Prisma.InputJsonValue>({
  type: BACKUP_CREATE_JOB_TYPE,
  types: BACKUP_JOB_TYPES,
  workerId: WORKER_ID,
  intervalMs: DEFAULT_POLL_MS,
  delayFirstTick: true,
  leaseMs: LEASE_MS,
  retryAfterMs: 60_000,
  async run(context) {
    try {
      return await dispatch(context);
    } catch (error) {
      if (error instanceof PermanentBackupJobError || error instanceof ForbiddenError) {
        return { terminalError: error.message };
      }
      throw error;
    }
  },
  afterFailure(job, error) {
    logger.error("backup job failed", { jobId: job.id, type: job.type, error: localizeStoredSentence(error, "en") });
  },
  onStarted(pollMs) {
    logger.info("backup job worker started", { workerId: WORKER_ID, pollMs });
  },
});

// Record recovery owns no Job row. Run the atomic SKIP LOCKED update at startup
// and every 15 minutes, even while a long backup occupies the queue worker.
const pendingRecovery = poll({
  type: BACKUP_CREATE_JOB_TYPE,
  workerId: WORKER_ID,
  globalKey: "__vcontrolhubBackupPendingRecovery",
  intervalMs: STALE_PENDING_SWEEP_MS,
}, async ({ reason }) => {
  const result = await abandonStalePendingBackupRecords({
    olderThanMs: 24 * 60 * 60_000,
    reason: encodeStructuredMessage({ code: "backend.stored.backupPendingTooLong" }),
  });
  if (result.abandoned > 0) logger.warn("abandoned stale PENDING backup records", { reason, ...result });
});

export function runBackupJobWorkerOnce() {
  return worker.runNext();
}

export function startBackupJobWorker(options: { pollMs?: number } = {}) {
  void worker.startWorker({ intervalMs: options.pollMs });
  pendingRecovery.start();
}

export function stopBackupJobWorkerForTests() {
  worker.stop();
  pendingRecovery.stop();
}
