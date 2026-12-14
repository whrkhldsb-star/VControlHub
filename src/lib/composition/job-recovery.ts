import type { Prisma } from "@prisma/client";
import { VPS_BACKUP_CREATE_JOB_TYPE } from "@/lib/backup/service-types";
import { prisma } from "@/lib/db";
import { failRelayTask } from "@/lib/downloads/reconcile";
import { scrubTerminalJobPayload } from "@/lib/job/service-lifecycle";
import type { StaleJobHandlers } from "@/lib/job/service-maintenance";
import { logError } from "@/lib/logging";
import { reconcileTerminalPlaybookJobs } from "@/lib/playbook/service";
import { isRecord } from "@/lib/type-guards";

async function recoverVpsBackup(
  job: Parameters<StaleJobHandlers["onExhausted"]>[0], recordId: string, tx: Prisma.TransactionClient,
) {
  const jobId = job.id;
  const record = await tx.vpsBackupRecord.findUnique({
    where: {
      id: recordId, status: "COMPLETED", OR: [{ jobId }, { jobId: null }],
      server: { teamId: job.teamId }, ...(job.targetServerId && { serverId: job.targetServerId }),
    },
    select: {
      jobId: true, serverId: true, createdAt: true,
      localPath: true, fileSize: true, checksumSha256: true, completedAt: true,
    },
  });
  if (!record) return;

  // compat(remove by 2027-03-31): an earlier writer may have completed an unlinked archive.
  // Only adopt the sole matching executor, with the same target and customer.
  if (!record.jobId) {
    const candidates = await tx.job.findMany({
      where: {
        type: VPS_BACKUP_CREATE_JOB_TYPE, teamId: job.teamId, createdAt: { gte: record.createdAt },
        targetServerId: record.serverId, payload: { path: ["recordId"], equals: recordId },
      },
      select: { id: true }, take: 2,
    });
    if (candidates.length !== 1 || candidates[0]?.id !== jobId) return;
    const linked = await tx.vpsBackupRecord.updateMany({ where: { id: recordId, jobId: null, status: "COMPLETED" }, data: { jobId } });
    if (!linked.count) return;
  }
  const { fileSize, checksumSha256, localPath, completedAt } = record;
  return { result: { fileSize, checksumSha256, localPath }, completedAt };
}

export const staleJobHandlers: StaleJobHandlers = {
  async onExhausted(job, tx) {
    if (job.type === VPS_BACKUP_CREATE_JOB_TYPE && isRecord(job.payload) && typeof job.payload.recordId === "string") {
      return recoverVpsBackup(job, job.payload.recordId, tx);
    }
    if (job.type === "playbook.run") await reconcileTerminalPlaybookJobs(tx, { jobId: job.id });
    await scrubTerminalJobPayload(job, tx);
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
