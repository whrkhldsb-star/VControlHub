import { structuredMessagePrefix } from "@/lib/i18n/structured-message";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, isGlobalTeamManager, rawActiveCustomerScope } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { OFFSITE_FAILURE_CODE, OFFSITE_FAILURE_PREFIX } from "./offsite-status";
import { exportInteger } from "@/lib/system/export-serialization";
import { BACKUP_FAILURE_CODES, DEFAULT_KEEP_LATEST_PER_TYPE, DEFAULT_RETENTION_DAYS, FAILURE_CATEGORIES, summarizeBackupPolicy } from "./service-policy";
import { isBackupType, type BackupFailureSummaryItem, type BackupPolicySummary } from "./service-types";

type Aggregate = {
  type: string; status: string; count: number; bytes: string; older: number; eligible: number; eligibleBytes: string;
  oldest: Date; latest: Date; largest: string; path: string;
};

type BackupSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/** The list and its aggregates include platform records even with a customer selected. */
export function backupRecordScope(session?: BackupSession) {
  if (!session) return { where: {}, sql: Prisma.sql`TRUE` };
  const where = activeCustomerTeamWhere(session);
  const sql = rawActiveCustomerScope(session, Prisma.sql`backup_records."teamId"`);
  if (isGlobalTeamManager(session) && session.currentTeamId) {
    return { where: { OR: [{ teamId: null }, where] }, sql: Prisma.sql`("teamId" IS NULL OR (${sql}))` };
  }
  return { where, sql };
}

/** An explicit cleanup has a single owner, while inventory can span several owners. */
export async function getBackupPolicySummary(session?: BackupSession, scope: "inventory" | "retention" = "retention") {
  const teamId = session?.currentTeamId ?? null;
  const locale = await getServerLocale();
  const inventory = backupRecordScope(session);
  const filter = scope === "inventory" ? inventory.sql
    : Prisma.sql`(${inventory.sql}) AND "teamId" IS NOT DISTINCT FROM ${teamId}::text`;
  const cutoff = new Date(Date.now() - DEFAULT_RETENTION_DAYS * 86_400_000);
  return prisma.$transaction(async (tx) => {
    const groups = await tx.$queryRaw<Aggregate[]>`
      WITH ranked AS (
        SELECT COALESCE("typeV2"::text, type) AS type, status, "filePath", COALESCE("completedAt", "createdAt") AS finished, "createdAt",
          CASE WHEN trim("fileSize") ~ '^[0-9]+$' THEN trim("fileSize")::numeric ELSE 0 END AS bytes,
          row_number() OVER (PARTITION BY type, status ORDER BY COALESCE("completedAt", "createdAt") DESC, "createdAt" DESC, id) AS position
        FROM backup_records WHERE ${filter}
      ), candidates AS (
        SELECT *, (status = 'PRUNING' OR (status IN ('FAILED', 'VOIDED') AND "createdAt" < ${cutoff})
          OR (status = 'COMPLETED' AND type IN ('FILES','FULL','DATABASE') AND position > ${DEFAULT_KEEP_LATEST_PER_TYPE} AND finished < ${cutoff})) AS eligible
        FROM ranked
      )
      SELECT type, status, count(*)::int AS count, sum(bytes)::text AS bytes,
        min(finished) AS oldest, max(finished) AS latest, max(bytes)::text AS largest,
        (array_agg("filePath" ORDER BY bytes DESC, finished DESC))[1] AS path,
        count(*) FILTER (WHERE finished < ${cutoff})::int AS older, count(*) FILTER (WHERE eligible)::int AS eligible,
        coalesce(sum(bytes) FILTER (WHERE eligible),0)::text AS "eligibleBytes"
      FROM candidates GROUP BY type, status
    `;
    const summary: BackupPolicySummary = summarizeBackupPolicy([]);
    const codes = Object.entries(BACKUP_FAILURE_CODES).map(([code, category]) => Prisma.sql`
      WHEN starts_with("errorMessage", ${structuredMessagePrefix(code)}) THEN ${category}::text`);
    const categories = FAILURE_CATEGORIES.map(([category, pattern]) => Prisma.sql`
      WHEN lower("errorMessage") ~ ${pattern.source} THEN ${category}::text`);
    summary.failureSummary = await tx.$queryRaw<BackupFailureSummaryItem[]>`
      WITH failures AS (
        SELECT id, CASE WHEN status = 'COMPLETED' THEN 'offsite' ${Prisma.join(codes, " ")}
          WHEN starts_with("errorMessage", ${structuredMessagePrefix()}) THEN 'unknown'
          ${Prisma.join(categories, " ")} ELSE 'unknown' END AS category,
          COALESCE("completedAt", "createdAt") AS finished, "filePath" AS "latestRecordPath",
          COALESCE(NULLIF("errorMessage", ''), NULLIF(note, '')) AS "latestMessage"
        FROM backup_records WHERE (${filter}) AND (status = 'FAILED'
          OR (status = 'COMPLETED' AND (starts_with("errorMessage", ${structuredMessagePrefix(OFFSITE_FAILURE_CODE)})
            OR starts_with("errorMessage", ${OFFSITE_FAILURE_PREFIX}))))
      ), latest AS (
        SELECT DISTINCT ON (category) *, (count(*) OVER (PARTITION BY category))::int AS count
        FROM failures ORDER BY category, finished DESC, id
      )
      SELECT category, count, "latestMessage", "latestRecordPath" FROM latest ORDER BY count DESC, finished DESC
    `;
    for (const item of summary.failureSummary) item.latestMessage = localizeStoredText(item.latestMessage, locale);
    summary.failedRecords = summary.failureSummary.reduce((total, item) => total + item.count, 0);
    let eligibleRecords = 0;
    let eligibleSizeBytes = BigInt(0);
    let completedBytes = BigInt(0);
    for (const group of groups) {
      summary.totalRecords += group.count;
      eligibleRecords += group.eligible;
      eligibleSizeBytes += BigInt(group.eligibleBytes);
      if (group.status === "RUNNING" || group.status === "PENDING") summary.runningRecords += group.count;
      if (group.status !== "COMPLETED") continue;
      summary.completedRecords += group.count;
      const bytes = BigInt(group.bytes);
      completedBytes += bytes;
      summary.recordsOlderThan30Days += group.older;
      if (isBackupType(group.type)) summary.byType[group.type] = { count: group.count, sizeBytes: exportInteger(bytes) };
      if (!summary.oldestCompletedAt || group.oldest < summary.oldestCompletedAt) summary.oldestCompletedAt = group.oldest;
      if (!summary.latestCompletedAt || group.latest > summary.latestCompletedAt) summary.latestCompletedAt = group.latest;
      const largest = BigInt(group.largest);
      if (!summary.largestCompleted || largest > BigInt(summary.largestCompleted.sizeBytes)) {
        summary.largestCompleted = { type: group.type, sizeBytes: exportInteger(largest), filePath: group.path };
      }
    }
    const inventoryTotalRecords = scope === "inventory" ? summary.totalRecords : await tx.backupRecord.count({ where: inventory.where });
    return {
      ...summary, teamId, eligibleRecords, inventoryTotalRecords,
      eligibleSizeBytes: exportInteger(eligibleSizeBytes), totalCompletedSizeBytes: exportInteger(completedBytes),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
