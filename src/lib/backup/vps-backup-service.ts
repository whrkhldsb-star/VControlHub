import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { failStaleBackupRecords } from "./stale-records";
import { prisma } from "@/lib/db";
import { backupRecordDto } from "./record-dto";
import { config } from "@/lib/config/env";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";

export { assertPortableVpsBackupPath, deleteVpsBackupRecord, resolveVpsBackupFilePath } from "./vps-backup-artifacts";
export { runVpsBackupRecord, type VpsBackupResult } from "./vps-backup-execution";
export { retryPendingVpsOffsiteUploads, uploadVpsBackupToOffsite, type VpsOffsiteUploadResult } from "./vps-backup-offsite";
export { pruneOldVpsBackupRecords } from "./vps-backup-retention";
export { VPS_BACKUP_CREATE_JOB_TYPE } from "./service-types";

/** CAS: only RUNNING → FAILED (worker crash / job reclaim). */
export async function forceFailVpsBackupRecordIfRunning(
  recordId: string,
  errorMessage: string,
  jobId?: string,
): Promise<boolean> {
  const result = await prisma.vpsBackupRecord.updateMany({
    where: { id: recordId, status: "RUNNING", ...(jobId && { jobId }) },
    data: {
      status: "FAILED",
      errorMessage: limitStoredMessage(errorMessage, 500),
      completedAt: new Date(),
    },
  });
  return result.count > 0;
}

export async function abandonStaleRunningVpsBackupRecords(input?: {
  olderThanMs?: number;
  reason?: string;
  limit?: number;
}) {
  const olderThanMs = input?.olderThanMs ?? config.backup.vpsStaleRunningAfterMs;
  const reason = limitStoredMessage(input?.reason ?? encodeStructuredMessage({ code: "backend.stored.vpsBackupWorkerLost" }), 500);
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const cutoff = new Date(Date.now() - olderThanMs);
  return failStaleBackupRecords("vps-running", cutoff, limit, reason);
}

export async function abandonStalePendingVpsBackupRecords(input?: {
  olderThanMs?: number;
  reason?: string;
  limit?: number;
}) {
  const olderThanMs = input?.olderThanMs ?? 24 * 60 * 60 * 1000;
  const reason = limitStoredMessage(input?.reason ?? encodeStructuredMessage({ code: "backend.stored.vpsPendingLost" }), 500);
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const cutoff = new Date(Date.now() - olderThanMs);
  return failStaleBackupRecords("vps-pending", cutoff, limit, reason);
}

/** Create a PENDING VpsBackupRecord (for manual or scheduled triggers) */
export async function createVpsBackupRecord(input: {
  serverId: string;
  backupType: string;
  scheduleId?: string;
  createdBy?: string | null;
  paths?: string[];
}, client: Pick<typeof prisma, "vpsBackupRecord"> = prisma): Promise<{ id: string }> {
  const record = await client.vpsBackupRecord.create({
    data: {
      serverId: input.serverId,
      backupType: input.backupType,
      paths: input.paths ?? [],
      scheduleId: input.scheduleId ?? null,
      createdBy: input.createdBy ?? null,
      status: "PENDING",
    },
  });
  return { id: record.id };
}

/** List VpsBackupRecords for a server */
export async function listVpsBackupRecords(
  serverId: string,
  session: TeamSession,
  limit = 50,
  offset = 0,
  recordId?: string,
) {
  const records = await prisma.vpsBackupRecord.findMany({
    where: { serverId, ...(recordId ? { id: recordId } : {}), server: serverTeamWhere(session) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: offset,
    take: limit,
    select: {
      id: true,
      backupType: true,
      status: true,
      fileSize: true,
      checksumSha256: true,
      localPath: true,
      paths: true,
      errorMessage: true,
      createdAt: true,
      completedAt: true,
      durationMs: true,
      offsiteKey: true,
      offsiteUploadedAt: true,
    },
  });
  return records.map(backupRecordDto);
}
