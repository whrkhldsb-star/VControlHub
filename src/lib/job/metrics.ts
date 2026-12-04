import { JobStatus } from "@prisma/client";

import { activeCustomerTeamWhere, liveCustomerRowsWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";

const logger = createLogger("job:metrics");

export type JobBacklogMetrics = {
  pending: number;
  running: number;
  expiredLease: number;
  failed: number;
  completed: number;
  cancelled: number;
  /** Every job row in scope, across all five JobStatus values. */
  total: number;
  oldestPendingMs: number | null;
  byType: Array<{ type: string; pending: number; running: number; failed: number }>;
};

/**
 * Aggregate job backlog counters. When `session` is provided, applies
 * {@link teamWhere} so non-global callers only see their team (+ legacy null).
 * Omitting session keeps the previous global view (workers / internal use).
 */
export async function getJobBacklogMetrics(
  session?: TeamSession | null,
): Promise<JobBacklogMetrics> {
  const now = new Date();
  const scope = session ? activeCustomerTeamWhere(session) : liveCustomerRowsWhere();

  const [groupedByTypeStatus, expiredLease] = await prisma.$transaction([
    prisma.job.groupBy({ by: ["type", "status"], where: scope, _count: true, _min: { availableAt: true } }),
    prisma.job.count({ where: { ...scope, status: JobStatus.RUNNING, leaseExpiresAt: { lt: now } } }),
  ], { isolationLevel: "RepeatableRead" });
  const counts = { PENDING: 0, RUNNING: 0, FAILED: 0, COMPLETED: 0, CANCELLED: 0 };
  let oldestPendingMs: number | null = null;

  const byTypeMap = new Map<string, { type: string; pending: number; running: number; failed: number }>();
  for (const row of groupedByTypeStatus) {
    counts[row.status] += row._count;
    if (row.status === "PENDING" && row._min.availableAt) oldestPendingMs = Math.max(oldestPendingMs ?? 0, +now - +row._min.availableAt);
    if (row.status === "COMPLETED" || row.status === "CANCELLED") continue;
    const entry = byTypeMap.get(row.type) ?? { type: row.type, pending: 0, running: 0, failed: 0 };
    if (row.status === JobStatus.PENDING) entry.pending = row._count;
    else if (row.status === JobStatus.RUNNING) entry.running = row._count;
    else if (row.status === JobStatus.FAILED) entry.failed = row._count;
    byTypeMap.set(row.type, entry);
  }
  const byType = Array.from(byTypeMap.values())
    .sort((a, b) => (b.pending + b.running + b.failed) - (a.pending + a.running + a.failed))
    .slice(0, 20);

  // `expiredLease` is a subset of `running`, so it is deliberately not summed.
  const { PENDING: pending, RUNNING: running, FAILED: failed, COMPLETED: completed, CANCELLED: cancelled } = counts;
  const total = pending + running + failed + completed + cancelled;
  logger.debug("job backlog metrics collected", { pending, running, expiredLease, failed, total });
  return { pending, running, expiredLease, failed, completed, cancelled, total, oldestPendingMs, byType };
}
