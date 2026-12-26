import type { Prisma } from "@prisma/client";
import { platformBackupJobResult } from "@/lib/backup/record-dto";
import { BACKUP_CREATE_JOB_TYPE, VPS_BACKUP_CREATE_JOB_TYPE } from "@/lib/backup/service-types";
import { prisma } from "@/lib/db";
import { failRelayTask } from "@/lib/downloads/reconcile";
import type { StaleJobHandlers } from "@/lib/job/service-maintenance";
import { logError } from "@/lib/logging";
import { reconcileTerminalPlaybookJobs } from "@/lib/playbook/service";
import { isRecord } from "@/lib/type-guards";

async function recoverVpsBackup(
  job: Parameters<StaleJobHandlers["onExhausted"]>[0], recordId: string, tx: Prisma.TransactionClient,
) {
  const record = await tx.vpsBackupRecord.findUnique({
    where: {
      id: recordId, status: "COMPLETED", jobId: job.id,
      server: { teamId: job.teamId }, ...(job.targetServerId && { serverId: job.targetServerId }),
    },
    select: { localPath: true, fileSize: true, checksumSha256: true, completedAt: true },
  });
  if (!record) return;
  const { fileSize, checksumSha256, localPath, completedAt } = record;
  return { result: { fileSize, checksumSha256, localPath }, completedAt };
}

export const staleJobHandlers: StaleJobHandlers = {
  async onExhausted(job, tx) {
    if (job.type === BACKUP_CREATE_JOB_TYPE && isRecord(job.payload) && typeof job.payload.backupId === "string") {
      // Local success commits before optional offsite delivery. A later retry may already own this record.
      const record = await tx.backupRecord.findUnique({
        where: { id: job.payload.backupId.trim(), status: "COMPLETED", jobId: job.id, teamId: job.teamId },
        select: { id: true, status: true, filePath: true, fileSize: true, completedAt: true },
      });
      if (record) return { result: platformBackupJobResult(record), completedAt: record.completedAt };
    }
    if (job.type === VPS_BACKUP_CREATE_JOB_TYPE && isRecord(job.payload) && typeof job.payload.recordId === "string") {
      return recoverVpsBackup(job, job.payload.recordId, tx);
    }
    if (job.type === "playbook.run") await reconcileTerminalPlaybookJobs(tx, { jobId: job.id });
  },

  // Relay cleanup can contact another process and delete files. The failed job must be visible first.
  async afterCommit(job, message) {
    if (job.type !== "download.execute" || !isRecord(job.payload)) return;
    const { taskId } = job.payload;
    if (typeof taskId !== "string") return;
    try {
      const task = await prisma.downloadTask.findFirst({
        where: {
          id: taskId, status: "RUNNING",
          OR: [{ relayMode: true }, { aria2Gid: { not: null } }, { agentStorageNodeId: { not: null } }],
        },
      });
      if (task) await failRelayTask(task, message);
    } catch (error) {
      logError(`[DownloadReconcile] Expired job ${job.id} will be retried by the terminal sweep:`, error);
    }
  },
};
