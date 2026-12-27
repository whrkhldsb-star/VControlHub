import { Prisma } from "@prisma/client";

import { rawActiveCustomerScope, rawLiveCustomerScope, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";

const logger = createLogger("job:metrics");

type BacklogCounts = {
  pending: number;
  ready: number;
  running: number;
  expiredLease: number;
  failed: number;
  completed: number;
  cancelled: number;
  completedLastHour: number;
  failedLastHour: number;
};

export type JobBacklogMetrics = BacklogCounts & {
  scheduled: number;
  /** Every job row in scope, across all five JobStatus values. */
  total: number;
  oldestPendingMs: number | null;
  oldestReadyMs: number | null;
  byType: Array<{ type: string; pending: number; running: number; failed: number }>;
};

type BacklogRow = BacklogCounts & { type: string | null; firstPendingAt: Date | null };

/** Workers count every live customer. Signed-in readers also follow the current selection. */
export async function getJobBacklogMetrics(
  session?: TeamSession | null,
): Promise<JobBacklogMetrics> {
  const now = new Date();
  const since = new Date(now.getTime() - 60 * 60_000);
  const team = Prisma.sql`j."teamId"`;
  const scope = session ? rawActiveCustomerScope(session, team) : rawLiveCustomerScope(team);
  // One snapshot and one scan. The empty grouping yields totals even for an empty queue.
  const [totals, ...types] = await prisma.$queryRaw<[BacklogRow, ...BacklogRow[]]>`
    SELECT j.type,
      count(*) FILTER (WHERE j.status = 'PENDING')::int AS pending,
      count(*) FILTER (WHERE j.status = 'PENDING' AND j."availableAt" <= ${now})::int AS ready,
      min(j."availableAt") FILTER (WHERE j.status = 'PENDING') AS "firstPendingAt",
      count(*) FILTER (WHERE j.status = 'RUNNING')::int AS running,
      count(*) FILTER (WHERE j.status = 'RUNNING' AND j."leaseExpiresAt" < ${now})::int AS "expiredLease",
      count(*) FILTER (WHERE j.status = 'FAILED')::int AS failed,
      count(*) FILTER (WHERE j.status = 'COMPLETED')::int AS completed,
      count(*) FILTER (WHERE j.status = 'CANCELLED')::int AS cancelled,
      count(*) FILTER (WHERE j.status = 'COMPLETED' AND j."completedAt" BETWEEN ${since} AND ${now})::int AS "completedLastHour",
      count(*) FILTER (WHERE j.status = 'FAILED' AND j."completedAt" BETWEEN ${since} AND ${now})::int AS "failedLastHour"
    FROM jobs j WHERE ${scope}
    GROUP BY GROUPING SETS ((), (j.type))
    ORDER BY GROUPING(j.type) DESC,
      count(*) FILTER (WHERE j.status IN ('PENDING', 'RUNNING', 'FAILED')) DESC, j.type
    LIMIT 21
  `;
  const { pending, ready, running, expiredLease, failed, completed, cancelled, completedLastHour, failedLastHour } = totals;
  const oldestPendingMs = totals.firstPendingAt ? Math.max(0, now.getTime() - totals.firstPendingAt.getTime()) : null;
  const total = pending + running + failed + completed + cancelled;
  const byType = types.flatMap(({ type, pending, running, failed }) =>
    type !== null && pending + running + failed > 0 ? [{ type, pending, running, failed }] : []);
  logger.debug("job backlog metrics collected", { pending, running, expiredLease, failed, total });
  return {
    pending, ready, scheduled: pending - ready, running, expiredLease, failed, completed, cancelled, total,
    oldestPendingMs, oldestReadyMs: ready > 0 ? oldestPendingMs : null, completedLastHour, failedLastHour, byType,
  };
}
