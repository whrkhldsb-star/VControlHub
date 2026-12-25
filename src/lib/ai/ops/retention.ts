import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { serializeBigInt } from "@/lib/format/bigint-json";
import { AI_OPS_LOG_RETENTION_KEEP, AI_OPS_SCAN_JOB_TYPE, type AiOpsRecommendedAction } from "./types";

// Sample workers retain 50 runs. For other types retain the largest worker history (200).
// Rank all completions before applying the cutoff. NULL team IDs share their own history per type.
function excessCompletedJobs(cutoff: Date, partitions = Prisma.empty) {
  return Prisma.sql`SELECT id, "updatedAt" FROM (
    SELECT id, type, "updatedAt",
      row_number() OVER (PARTITION BY type, "teamId" ORDER BY "updatedAt" DESC, id DESC) AS position
    FROM jobs WHERE status = 'COMPLETED' ${partitions}
  ) ranked WHERE "updatedAt" < ${cutoff} AND position > CASE WHEN type IN ('health.sample', 'traffic.sample', 'services.watch') THEN 50 ELSE 200 END`;
}

export async function planJobCleanup(cutoff: Date) {
  const candidates = await prisma.$queryRaw<Array<{ id: string; excess: bigint }>>`
    SELECT id, count(*) OVER () AS excess FROM (${excessCompletedJobs(cutoff)}) excess_jobs
    ORDER BY "updatedAt", id LIMIT 1000`;
  return { count: serializeBigInt(candidates[0]?.excess ?? 0), cutoff: cutoff.toISOString(), ids: candidates.map(({ id }) => id) };
}

export async function pruneReviewedJobs(tx: Prisma.TransactionClient, scope: NonNullable<AiOpsRecommendedAction["cleanup"]>) {
  if (!scope.ids.length) return 0;
  const ids = Prisma.join(scope.ids);
  const cutoff = new Date(scope.cutoff);
  // Rank only the histories the reviewed rows belong to. Their types, read once as an array, let the (type, status)
  // index find them; without it the ranking read every completed job in the table, inside the action's transaction.
  const reviewedPartitions = Prisma.sql`AND type = ANY (ARRAY(SELECT reviewed.type FROM reviewed)) AND EXISTS (
    SELECT 1 FROM reviewed WHERE reviewed.type = jobs.type AND reviewed."teamId" IS NOT DISTINCT FROM jobs."teamId"
  )`;
  // Both steps are materialized, so each runs once. Left to the planner, statistics taken while the table was empty made
  // it join the ranking to the reviewed rows one by one and rank again for each, until the transaction timed out.
  return tx.$executeRaw`WITH reviewed AS MATERIALIZED (SELECT DISTINCT type, "teamId" FROM jobs WHERE id IN (${ids})),
    still_excess AS MATERIALIZED (${excessCompletedJobs(cutoff, reviewedPartitions)})
    DELETE FROM jobs j USING still_excess WHERE j.id = still_excess.id AND j.id IN (${ids})
      AND j.status = 'COMPLETED' AND j."updatedAt" < ${cutoff}`;
}

/** Keep the newest logs, including any inserted between finding the boundary and deleting. */
export async function pruneAiOpsLogs(currentLogId?: string) {
  // A process can also die on its final attempt. The queue reaper may then
  // terminate or prune the Job without ever handing it to a new scan worker.
  await prisma.$executeRaw`UPDATE ai_ops_logs l SET status = 'skipped', "completedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
    "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), "errorMessage" = ${encodeStructuredMessage({ code: "backend.stored.scanLost" })}
    WHERE l.status = 'running' AND l."jobId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM jobs j WHERE j.id = l."jobId" AND j.status IN ('PENDING', 'RUNNING')
    )`;
  const [boundary] = await prisma.aiOpsLog.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: AI_OPS_LOG_RETENTION_KEEP - 1,
    take: 1,
    select: { createdAt: true, id: true },
  });
  if (!boundary) return { count: 0 };
  // A completed report is also the dispatch receipt until its Job is acknowledged.
  const active = await prisma.job.findMany({
    where: { type: AI_OPS_SCAN_JOB_TYPE, status: { in: ["PENDING", "RUNNING"] } },
    select: { id: true },
  });
  return prisma.aiOpsLog.deleteMany({ where: {
    ...(currentLogId ? { id: { not: currentLogId } } : {}),
    status: { not: "running" },
    ...(active.length ? { AND: [{ OR: [{ jobId: null }, { jobId: { notIn: active.map((job) => job.id) } }] }] } : {}),
    OR: [{ createdAt: { lt: boundary.createdAt } }, { createdAt: boundary.createdAt, id: { lt: boundary.id } }],
  } });
}
