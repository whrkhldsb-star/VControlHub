import type { Prisma } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import { cancelDetailExecutor, findDetailExecutor, runnableAttempt, type JobDetail } from "@/lib/job/detail-query";

export const DOWNLOAD_EXECUTION_JOB_TYPE = "download.execute";
const executor = { type: DOWNLOAD_EXECUTION_JOB_TYPE, payloadKey: "taskId" };

export function findRunnableDownloadJob(tx: Prisma.TransactionClient, task: JobDetail) {
  return findDetailExecutor(tx, task, executor, runnableAttempt(tx));
}

export function attachDownloadJob(tx: Prisma.TransactionClient, task: JobDetail, jobId: string) {
  // A stale resume must roll its new job back if another attempt already owns the task.
  return tx.downloadTask.update({
    where: { id: task.id, teamId: task.teamId, AND: { jobId: task.jobId }, status: { in: ["PENDING", "RUNNING"] } },
    data: { jobId },
    select: { id: true },
  });
}

export function cancelDownloadAttempt(
  task: JobDetail, session: SessionPayload, errorMessage: string,
  condition: Pick<Prisma.DownloadTaskWhereInput, "status" | "transferManifest">,
) {
  return cancelDetailExecutor(task, executor, session, async tx => {
    const where = { id: task.id, teamId: task.teamId, jobId: task.jobId, ...condition };
    const data = { status: "CANCELLED" as const, errorMessage };
    if (condition.transferManifest) {
      // A relay can acquire its gid between authorization and the winning CAS.
      const [row] = await tx.downloadTask.updateManyAndReturn({ where, data, select: { aria2Gid: true } });
      return row ?? null;
    }
    const changed = await tx.downloadTask.updateMany({ where, data });
    return changed.count ? { aria2Gid: null } : null;
  });
}
