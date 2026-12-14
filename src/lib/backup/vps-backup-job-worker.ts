import {
  forceFailVpsBackupRecordIfRunning,
  pruneOldVpsBackupRecords,
  runVpsBackupRecord,
  VPS_BACKUP_CREATE_JOB_TYPE,
} from "./vps-backup-service";
import { prisma } from "@/lib/db";
import { backupRecordDto } from "./record-dto";
import { config } from "@/lib/config/env";
import { computeLeaseMs } from "@/lib/job/lease";
import { defineJob } from "@/lib/job/runner";
import { isRecord } from "@/lib/type-guards";

/**
 * Prune after a successful backup, by the retention of whoever owns it.
 *
 * A scheduled backup follows its own schedule: the server's first schedule
 * (any, even a paused one with a 1-day window) used to set the cutoff for
 * every backup of the server. Manual backups belong to no schedule; they
 * follow the longest retention among the server's active schedules, and are
 * kept when none sets one (the operator opted out of automatic pruning).
 */
export async function pruneAfterBackup(recordId: string): Promise<void> {
  const record = await prisma.vpsBackupRecord.findUnique({ where: { id: recordId }, select: { serverId: true, scheduleId: true } });
  if (!record) return;
  if (record.scheduleId) {
    const schedule = await prisma.vpsBackupSchedule.findUnique({ where: { id: record.scheduleId }, select: { retentionDays: true } });
    if (schedule?.retentionDays && schedule.retentionDays > 0) {
      await pruneOldVpsBackupRecords(record.serverId, schedule.retentionDays, { scheduleId: record.scheduleId });
    }
    return;
  }
  const longest = await prisma.vpsBackupSchedule.aggregate({
    where: { serverId: record.serverId, status: "ACTIVE", retentionDays: { gt: 0 } },
    _max: { retentionDays: true },
  });
  if (longest._max.retentionDays) {
    await pruneOldVpsBackupRecords(record.serverId, longest._max.retentionDays, { scheduleId: null });
  }
}

const worker = defineJob({
  type: VPS_BACKUP_CREATE_JOB_TYPE,
  workerId: `${config.app.hostname || "localhost"}:vps-backup:${process.pid}`,
  intervalMs: 5_000,
  delayFirstTick: true,
  leaseMs: computeLeaseMs("vps-backup"),
  progress: "Running VPS backup",
  async run({ job, claim, signal }) {
    const { payload } = job;
    if (!isRecord(payload) || typeof payload.recordId !== "string" || !payload.recordId) {
      return { terminalError: "Missing recordId in job payload" };
    }

    const { recordId, serverId } = payload;
    if (serverId != null && typeof serverId !== "string") {
      return { terminalError: "Invalid serverId in job payload" };
    }
    const paths = Array.isArray(payload.paths)
      ? payload.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).slice(0, 20)
      : undefined;
    const result = await runVpsBackupRecord(recordId, {
      claim, paths, expectedTeamId: job.teamId, expectedServerId: serverId ?? undefined, signal,
    });

    // A reported failure consumed the record's PENDING claim. Only a new record can retry it.
    if (!result.success) return { terminalError: result.errorMessage || "Backup failed" };
    const { fileSize, checksumSha256, localPath } = result;
    return {
      result: backupRecordDto({ fileSize, checksumSha256, localPath }),
      afterComplete: () => pruneAfterBackup(recordId),
    };
  },
  async afterFailure({ id, payload }, message) {
    // A throw before the record claim leaves it PENDING, eligible for a retry.
    if (isRecord(payload) && typeof payload.recordId === "string") {
      await forceFailVpsBackupRecordIfRunning(payload.recordId, `Job worker failed: ${message}`, id);
    }
  },
});

export async function runVpsBackupJobWorkerOnce(): Promise<void> {
  await worker.runOnce();
}

export const startVpsBackupJobWorker = worker.start;
export const stopVpsBackupForTests = worker.stop;
