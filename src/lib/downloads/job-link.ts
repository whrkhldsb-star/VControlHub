import { Prisma } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import {
  cancelDetailExecutor, currentDetailAttempt, findBackfillCandidate, findDetailExecutor, runnableAttempt, type JobDetail,
} from "@/lib/job/detail-query";

export const DOWNLOAD_EXECUTION_JOB_TYPE = "download.execute";
export const downloadExecutor = { type: DOWNLOAD_EXECUTION_JOB_TYPE, payloadKey: "taskId", table: Prisma.sql`download_tasks` };

export async function captureDownloadAttempt(task: JobDetail & { createdAt: Date }) {
  const backfillId = await findBackfillCandidate(task, downloadExecutor);
  const link = backfillId ? currentDetailAttempt(backfillId) : { jobId: task.jobId };
  return {
    detail: { id: task.id, teamId: task.teamId, jobId: backfillId ?? task.jobId },
    where: { id: task.id, teamId: task.teamId, ...link },
  };
}

export function findRunnableDownloadJob(tx: Prisma.TransactionClient, task: JobDetail) {
  return findDetailExecutor(tx, task, downloadExecutor, runnableAttempt(tx));
}

export function attachDownloadJob(tx: Prisma.TransactionClient, task: JobDetail, jobId: string) {
  // A stale resume must roll its new job back if another attempt already owns the task.
  return tx.downloadTask.update({
    where: { id: task.id, teamId: task.teamId, AND: { jobId: task.jobId }, status: { in: ["PENDING", "RUNNING"] } },
    data: { jobId },
    select: { id: true },
  });
}

export async function cancelDownloadAttempt(
  task: JobDetail & { createdAt: Date }, session: SessionPayload, errorMessage: string,
  condition: Pick<Prisma.DownloadTaskWhereInput, "status" | "transferManifest">,
  snapshot?: Awaited<ReturnType<typeof captureDownloadAttempt>>,
) {
  const attempt = snapshot ?? await captureDownloadAttempt(task);
  return cancelDetailExecutor(attempt.detail, downloadExecutor, session, async tx => {
    const where = { ...attempt.where, ...condition };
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
