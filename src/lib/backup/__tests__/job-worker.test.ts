import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    liveSchedule: vi.fn(),
    claimNextJob: vi.fn(),
    completeJob: vi.fn(),
    failJob: vi.fn(),
    failJobTerminal: vi.fn(),
    heartbeatJob: vi.fn(),
    getBackupRecord: vi.fn(),
    canCreatePlatformBackup: vi.fn(),
    runExistingBackupRecord: vi.fn(),
    drillBackupRecord: vi.fn(),
    pruneOldBackupRecordsNow: vi.fn(),
    pruneOffsiteObjects: vi.fn(),
    enqueueJob: vi.fn(),
    abandonStalePendingBackupRecords: vi.fn(async () => ({ abandoned: 0, ids: [] })),
    retryPendingOffsiteUploads: vi.fn(),
    sendOffsiteFailureAlert: vi.fn(async () => true),
    retryPendingVpsOffsiteUploads: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ prisma: { backupSchedule: { findFirst: mocks.liveSchedule, aggregate: async () => ({ _max: { retentionDays: null } }) } } }));

vi.mock("@/lib/job/service", () => ({
  claimNextJob: mocks.claimNextJob,
  completeJob: mocks.completeJob,
  failJob: mocks.failJob,
  failJobTerminal: mocks.failJobTerminal,
  heartbeatJob: mocks.heartbeatJob,
  enqueueJob: mocks.enqueueJob,
}));

vi.mock("@/lib/job/lease", () => ({
  computeLeaseMs: () => 30_000,
}));

vi.mock("@/lib/config/env", () => ({
  config: { app: { hostname: "test-host", appDir: "/opt/app" } },
}));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock("../service-crud", () => ({ canCreatePlatformBackup: mocks.canCreatePlatformBackup }));

vi.mock("@/lib/backup/service", () => ({
  getBackupRecord: mocks.getBackupRecord,
  runExistingBackupRecord: mocks.runExistingBackupRecord,
  drillBackupRecord: mocks.drillBackupRecord,
  pruneOldBackupRecordsNow: mocks.pruneOldBackupRecordsNow,
  abandonStalePendingBackupRecords: mocks.abandonStalePendingBackupRecords,
}));

vi.mock("@/lib/backup/offsite-uploader", () => ({
  sendOffsiteFailureAlert: mocks.sendOffsiteFailureAlert,
  retryPendingOffsiteUploads: mocks.retryPendingOffsiteUploads,
}));

vi.mock("@/lib/backup/vps-backup-service", () => ({
  retryPendingVpsOffsiteUploads: mocks.retryPendingVpsOffsiteUploads,
}));

vi.mock("../offsite-retention", () => ({
  pruneOffsiteObjects: mocks.pruneOffsiteObjects,
}));

const {
  runBackupJobWorkerOnce,
  startBackupJobWorker,
  stopBackupJobWorkerForTests,
  BACKUP_CREATE_JOB_TYPE,
  BACKUP_OFFSITE_SYNC_JOB_TYPE,
  BACKUP_RETENTION_JOB_TYPE,
} = await import("../job-worker");

describe("backup job worker create path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.claimNextJob.mockReset().mockResolvedValue(null);
    mocks.canCreatePlatformBackup.mockResolvedValue(true);
    mocks.heartbeatJob.mockResolvedValue({ count: 1 });
    mocks.completeJob.mockResolvedValue({ count: 1 });
    mocks.failJob.mockResolvedValue({ count: 1 });
    mocks.failJobTerminal.mockResolvedValue({ count: 1 });
  });

  it("recovers orphans at startup but waits a full interval before claiming all backup types together", async () => {
    vi.useFakeTimers();
    try {
      startBackupJobWorker({ pollMs: 2_000 });
      startBackupJobWorker();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(mocks.abandonStalePendingBackupRecords).toHaveBeenCalledOnce();
      expect(mocks.claimNextJob).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.claimNextJob).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        types: ["backup.create", "backup.retention", "backup.drill", "backup.offsite-sync"],
      }));
    } finally {
      stopBackupJobWorkerForTests();
      vi.useRealTimers();
    }
  });

  it("queues the retention of a schedule made in the all-customers view, which has no customer", async () => {
    // Only the consumer was fixed before: the create branch skipped the retention job when there was no teamId,
    // so such a schedule's "keep N days" never ran and its backups piled up until the disk filled.
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_platform", attempts: 1,
      type: BACKUP_CREATE_JOB_TYPE,
      createdBy: "admin",
      payload: { backupId: "bak_platform", retentionDays: 7, scheduleId: "sched_platform" },
    });
    mocks.getBackupRecord.mockResolvedValueOnce({ id: "bak_platform", type: "FULL", status: "PENDING", teamId: null, jobId: "job_platform" });
    mocks.runExistingBackupRecord.mockResolvedValueOnce({ id: "bak_platform", status: "COMPLETED", filePath: "backups/full.tar.gz", fileSize: 10 });
    mocks.enqueueJob.mockResolvedValue({ id: "job_retention" });

    await runBackupJobWorkerOnce();

    expect(mocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      type: BACKUP_RETENTION_JOB_TYPE,
      payload: expect.objectContaining({ scheduleId: "sched_platform", platformScope: true }),
    }));
    expect(mocks.enqueueJob.mock.calls[0]![0].payload).not.toHaveProperty("teamId");
  });

  it("fails the durable job when runExistingBackupRecord returns FAILED (no throw)", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_fail", attempts: 1,
      type: BACKUP_CREATE_JOB_TYPE,
      payload: { backupId: "bak_fail" },
    });
    mocks.getBackupRecord.mockResolvedValueOnce({ id: "bak_fail", type: "DATABASE", status: "PENDING", jobId: "job_fail" });
    mocks.runExistingBackupRecord.mockResolvedValueOnce({
      id: "bak_fail",
      status: "FAILED",
      filePath: "backups/database.sql.gz",
      fileSize: null,
      errorMessage: "tar failed: disk full",
    });

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    expect(mocks.failJobTerminal).toHaveBeenCalledWith(
      "job_fail",
      expect.any(String),
      expect.stringContaining("tar failed"),
      { attempts: 1 },
    );
    expect(mocks.failJob).not.toHaveBeenCalled();
    expect(mocks.completeJob).not.toHaveBeenCalled();
  });

  it("completes the durable job only when backup status is COMPLETED", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_ok", attempts: 1,
      type: BACKUP_CREATE_JOB_TYPE,
      payload: { backupId: "bak_ok" },
    });
    mocks.getBackupRecord.mockResolvedValueOnce({ id: "bak_ok", type: "FULL", status: "PENDING", jobId: "job_ok" });
    mocks.runExistingBackupRecord.mockResolvedValueOnce({
      id: "bak_ok",
      status: "COMPLETED",
      filePath: "backups/full.tar.gz",
      fileSize: "1234",
      errorMessage: null,
    });

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    expect(mocks.completeJob).toHaveBeenCalledWith(
      "job_ok",
      expect.any(String),
      expect.objectContaining({ backupId: "bak_ok", status: "COMPLETED" }),
      1,
    );
    expect(mocks.runExistingBackupRecord).toHaveBeenCalledWith(expect.objectContaining({
      claim: { id: "job_ok", workerId: expect.any(String), attempts: 1 }, signal: expect.any(AbortSignal),
    }));
    expect(mocks.failJob).not.toHaveBeenCalled();
  });

  it("terminally fails (no retry) when the backup record is not found or out of scope", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_missing", attempts: 1,
      type: BACKUP_CREATE_JOB_TYPE,
      payload: { backupId: "bak_missing" },
    });
    // getBackupRecord returns null → deleted row or outside this job's team scope.
    mocks.getBackupRecord.mockResolvedValueOnce(null);

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    // Must be terminal — retrying every 60s until maxAttempts cannot resurrect a
    // gone/out-of-scope record.
    expect(mocks.failJobTerminal).toHaveBeenCalledWith(
      "job_missing",
      expect.any(String),
      encodeStructuredMessage({ code: "backend.stored.backupRecordMissing" }),
      { attempts: 1 },
    );
    expect(mocks.failJob).not.toHaveBeenCalled();
    expect(mocks.completeJob).not.toHaveBeenCalled();
  });

  it.each([null, "job_retry"])("never runs a record its link does not name (%s)", async jobId => {
    mocks.claimNextJob.mockResolvedValueOnce({ id: "job_stray", attempts: 1, type: BACKUP_CREATE_JOB_TYPE, payload: { backupId: "bak_linked" } });
    mocks.getBackupRecord.mockResolvedValueOnce({ id: "bak_linked", type: "FULL", status: "PENDING", jobId });

    expect(await runBackupJobWorkerOnce()).toBe(true);
    expect(mocks.runExistingBackupRecord).not.toHaveBeenCalled();
    expect(mocks.failJobTerminal).toHaveBeenCalledWith("job_stray", expect.any(String), encodeStructuredMessage({ code: "backend.stored.backupRecordMissing" }), { attempts: 1 });
  });

  it("terminally fails (no retry) on a malformed payload", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_badpayload", attempts: 1,
      type: BACKUP_CREATE_JOB_TYPE,
      payload: {}, // missing backupId → PermanentBackupJobError
    });

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    expect(mocks.failJobTerminal).toHaveBeenCalledWith(
      "job_badpayload",
      expect.any(String),
      encodeStructuredMessage({ code: "backend.stored.backupPayloadInvalid" }),
      { attempts: 1 },
    );
    expect(mocks.failJob).not.toHaveBeenCalled();
  });

  it("terminally fails (no retry) on an unsupported job type", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_unknown", attempts: 1,
      type: "backup.not-a-real-type",
      payload: {},
    });

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    expect(mocks.failJobTerminal).toHaveBeenCalledWith(
      "job_unknown",
      expect.any(String),
      encodeStructuredMessage({ code: "backend.stored.backupJobUnsupported", params: { type: "backup.not-a-real-type" } }),
      { attempts: 1 },
    );
    expect(mocks.failJob).not.toHaveBeenCalled();
  });

  it("runs backup retention under lease-renewal and completes with the prune summary", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_retention", attempts: 1, createdBy: "admin",
      type: BACKUP_RETENTION_JOB_TYPE,
      payload: { olderThanDays: 30, teamId: "team_1" },
    });
    mocks.pruneOldBackupRecordsNow.mockResolvedValueOnce({
      deletedRecords: 12,
      filesDeleted: 12,
      filesSkipped: 0,
      fileErrors: 0,
      olderThanDays: 30,
      keepLatestPerType: 3,
      cutoff: new Date("2026-07-28T00:00:00.000Z"),
      oldestKeptByType: { DATABASE: new Date("2026-08-01T00:00:00.000Z"), FULL: null },
    });

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    expect(mocks.heartbeatJob).toHaveBeenCalledWith(
      "job_retention", expect.any(String), expect.objectContaining({ attempts: 1, progress: encodeStructuredMessage({ code: "backend.stored.progress.backupCleanup" }) }),
    );
    expect(mocks.pruneOldBackupRecordsNow).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(mocks.completeJob).toHaveBeenCalledWith(
      "job_retention",
      expect.any(String),
      expect.objectContaining({
        retention: expect.objectContaining({ deletedRecords: 12, filesDeleted: 12 }),
      }),
      1,
    );
    expect(mocks.failJob).not.toHaveBeenCalled();
    expect(mocks.failJobTerminal).not.toHaveBeenCalled();
  });

  it.each([90, null])("uses the live schedule retention of %s days for a queued 7-day policy", async (days) => {
    mocks.claimNextJob.mockResolvedValueOnce({ id: "cleanup", attempts: 1, createdBy: "owner", type: BACKUP_RETENTION_JOB_TYPE,
      payload: { scheduleId: "schedule", olderThanDays: 7, platformScope: true } });
    mocks.liveSchedule.mockResolvedValueOnce({ retentionDays: days });
    await runBackupJobWorkerOnce();
    if (days) expect(mocks.pruneOldBackupRecordsNow).toHaveBeenCalledWith(expect.objectContaining({ olderThanDays: days, scheduleId: "schedule" }));
    else expect(mocks.pruneOldBackupRecordsNow).not.toHaveBeenCalled();
  });

  it("exits before starting a backup when the initial heartbeat loses the claim", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({ id: "expired", attempts: 2, type: BACKUP_CREATE_JOB_TYPE, payload: { backupId: "record" } });
    mocks.heartbeatJob.mockResolvedValueOnce({ count: 0 });
    await runBackupJobWorkerOnce();
    expect(mocks.getBackupRecord).not.toHaveBeenCalled();
    expect(mocks.runExistingBackupRecord).not.toHaveBeenCalled();
    expect(mocks.completeJob).not.toHaveBeenCalled();
  });

  it("stops scheduled retention if the user has lost platform access since enqueue", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_revoked", attempts: 1, createdBy: "owner", type: BACKUP_RETENTION_JOB_TYPE,
      payload: { scheduleId: "schedule", platformScope: true },
    });
    mocks.canCreatePlatformBackup.mockResolvedValueOnce(false);
    await runBackupJobWorkerOnce();
    expect(mocks.failJobTerminal).toHaveBeenCalledWith("job_revoked", expect.any(String), expect.any(String), { attempts: 1 });
    expect(mocks.pruneOldBackupRecordsNow).not.toHaveBeenCalled();
  });

  it.each([true, false])("reports a daily offsite sweep with enabled=%s without local pruning", async (enabled) => {
    const offsite = { enabled, skipped: !enabled && "offsite disabled", errorCount: 0 };
    mocks.pruneOffsiteObjects.mockResolvedValueOnce(offsite);
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_offsite_tick", attempts: 1,
      type: BACKUP_RETENTION_JOB_TYPE,
      payload: { offsiteOnly: true, teamId: null },
    });

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    // No customer: a local prune would only refuse and record an error.
    expect(mocks.pruneOldBackupRecordsNow).not.toHaveBeenCalled();
    expect(mocks.completeJob).toHaveBeenCalledWith(
      "job_offsite_tick",
      expect.any(String),
      { retention: null, offsite },
      1,
    );
    expect(mocks.failJob).not.toHaveBeenCalled();
  });

  it.each([
    { result: null, code: "offsiteRetentionFailed", params: undefined },
    { result: { enabled: true, deleted: 3, errorCount: 25 }, code: "offsiteRetentionPartial", params: { deleted: 3, errors: 25 } },
    { result: { enabled: true, skipped: "configuration issue" }, code: "offsiteRetentionConfig", params: undefined },
  ])("keeps $code out of successful job history", async ({ result, code, params }) => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "prune", attempts: 1, type: BACKUP_RETENTION_JOB_TYPE, payload: { offsiteOnly: true },
    });
    if (result) mocks.pruneOffsiteObjects.mockResolvedValueOnce(result);
    else mocks.pruneOffsiteObjects.mockRejectedValueOnce(new Error("private S3 response"));
    await runBackupJobWorkerOnce();
    const message = encodeStructuredMessage({ code: "backend.stored." + code, params });
    if (code === "offsiteRetentionConfig") {
      expect(mocks.failJobTerminal).toHaveBeenCalledWith("prune", expect.any(String), message, { attempts: 1 });
    } else {
      expect(mocks.failJob).toHaveBeenCalledWith("prune", expect.any(String), message, { attempts: 1, retryAfterMs: 60_000 });
    }
    expect(mocks.completeJob).not.toHaveBeenCalled();
  });

  it("fails the durable offsite-sync job when any upload fails", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_offsite_fail", attempts: 1,
      type: BACKUP_OFFSITE_SYNC_JOB_TYPE,
      payload: {},
    });
    mocks.retryPendingOffsiteUploads.mockResolvedValueOnce({
      observed: 2,
      uploaded: 1,
      failed: 1,
      skipped: 0,
      errors: ["rec-2: UploadError: denied"],
    });
    mocks.retryPendingVpsOffsiteUploads.mockResolvedValueOnce({
      observed: 1,
      uploaded: 1,
      failed: 0,
      skipped: 0,
      errors: [],
    });

    const ran = await runBackupJobWorkerOnce();

    expect(ran).toBe(true);
    // One summary for the day's catch-up (first attempt), not one per record.
    expect(mocks.sendOffsiteFailureAlert).toHaveBeenCalledTimes(1);
    expect(mocks.sendOffsiteFailureAlert).toHaveBeenCalledWith(expect.objectContaining({
      backupLabel: encodeStructuredMessage({ code: "backend.stored.offsiteBatch", params: { failed: 1, observed: 3 } }),
      error: "rec-2: UploadError: denied",
    }));
    expect(mocks.failJob).toHaveBeenCalledWith(
      "job_offsite_fail",
      expect.any(String),
      encodeStructuredMessage({ code: "backend.stored.offsiteSyncFailed", params: { failed: 1, observed: 3 } }),
      expect.objectContaining({ retryAfterMs: 60_000 }),
    );
    expect(mocks.completeJob).not.toHaveBeenCalled();
  });

  it("completes the durable offsite-sync job when uploads have no failures", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_offsite_ok", attempts: 1,
      type: BACKUP_OFFSITE_SYNC_JOB_TYPE,
      payload: {},
    });
    mocks.retryPendingOffsiteUploads.mockResolvedValueOnce({
      observed: 1,
      uploaded: 1,
      failed: 0,
      skipped: 0,
    });
    mocks.retryPendingVpsOffsiteUploads.mockResolvedValueOnce({
      observed: 0,
      uploaded: 0,
      failed: 0,
      skipped: 0,
    });

    const ran = await runBackupJobWorkerOnce();

    expect(ran).toBe(true);
    // Both sweeps run under the job lease, so losing it cancels them.
    expect(mocks.retryPendingOffsiteUploads).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(mocks.retryPendingVpsOffsiteUploads).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.completeJob).toHaveBeenCalledWith(
      "job_offsite_ok",
      expect.any(String),
      expect.objectContaining({ observed: 1, uploaded: 1, failed: 0 }),
      1,
    );
    expect(mocks.failJob).not.toHaveBeenCalled();
  });

  it.each([
    { count: 0, scheduleId: "schedule" },
    { count: 1, scheduleId: undefined },
  ])("skips automatic cleanup on a lost claim or a manual job carrying legacy retention days ($count)", async ({ count, scheduleId }) => {
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_create_stale",
      type: BACKUP_CREATE_JOB_TYPE,
      attempts: 1,
      teamId: "team-1",
      createdBy: "user-1",
      payload: { backupId: "bk-1", retentionDays: 7, teamId: "team-1", scheduleId },
    });
    mocks.getBackupRecord.mockResolvedValueOnce({
      id: "bk-1",
      type: "DATABASE",
      status: "PENDING",
      teamId: "team-1",
      jobId: "job_create_stale",
    });
    mocks.runExistingBackupRecord.mockResolvedValueOnce({
      id: "bk-1",
      status: "COMPLETED",
      filePath: "backups/bk-1.sql.gz",
      fileSize: 1024,
      teamId: "team-1",
    });
    mocks.completeJob.mockResolvedValueOnce({ count });

    const ran = await runBackupJobWorkerOnce();
    expect(ran).toBe(true);
    expect(mocks.completeJob).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });
});
