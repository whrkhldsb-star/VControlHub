import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { JobStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";

const logger = createLogger("job-maintenance-worker");

export type OrphanJobOptions = {
  olderThanMs?: number;
  hardOrphanMs?: number;
  limit?: number;
};

type OrphanJobPolicy = {
  workerId: string;
  knownTypes: ReadonlySet<string>;
  hardOrphanExemptType: string;
};

/** Cancel stale jobs with no consumer, or never-claimed jobs past the hard cutoff. */
export async function cancelOrphanPendingJobs(policy: OrphanJobPolicy, options?: OrphanJobOptions) {
  const olderThanMs = options?.olderThanMs ?? 24 * 60 * 60 * 1000;
  const hardOrphanMs = options?.hardOrphanMs ?? 7 * 24 * 60 * 60 * 1000;
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
  const softCutoff = new Date(Date.now() - olderThanMs);
  const hardCutoff = new Date(Date.now() - hardOrphanMs);

  const eligible = {
    status: JobStatus.PENDING,
    OR: [
      { type: { notIn: [...policy.knownTypes] }, updatedAt: { lt: softCutoff }, availableAt: { lt: softCutoff } },
      { type: { not: policy.hardOrphanExemptType }, attempts: 0, startedAt: null, updatedAt: { lt: hardCutoff }, availableAt: { lt: hardCutoff } },
    ],
  };
  const toCancel = await prisma.job.findMany({
    where: eligible, select: { id: true, type: true, updatedAt: true, attempts: true },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }], take: limit,
  });
  const ids: string[] = [];
  for (const job of toCancel) {
    const updated = await prisma.job.updateMany({
      where: { ...eligible, id: job.id, updatedAt: job.updatedAt, attempts: job.attempts },
      data: {
        status: JobStatus.CANCELLED,
        cancelledAt: new Date(), completedAt: new Date(),
        errorMessage: policy.knownTypes.has(job.type)
          ? encodeStructuredMessage({ code: "backend.stored.jobPendingTooLong" })
          : encodeStructuredMessage({ code: "backend.stored.jobTypeWithoutWorker", params: { type: job.type } }),
        workerId: null,
        workerHeartbeatAt: null,
        leaseExpiresAt: null,
      },
    });
    if (updated.count > 0) ids.push(job.id);
  }

  if (ids.length > 0) {
    logger.warn("abandoned orphan PENDING jobs", {
      workerId: policy.workerId,
      cancelled: ids.length,
      ids,
      types: [...new Set(toCancel.map((j) => j.type))],
    });
  }
  return { cancelled: ids.length, ids };
}
