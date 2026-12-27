import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

export type BackupDrill = {
  backupId: string;
  id: string;
  status: string;
  time: Date;
  errorMessage: string | null;
  result: Prisma.JsonValue;
};

/** Shared by the backup headline and setup guide. A job must still belong to the visible record it names. */
export function latestVisibleDrillSql(recordScope: Prisma.Sql) {
  return Prisma.sql`
    SELECT j.payload->>'backupId' AS "backupId", j.id, j.status, j.result, j."errorMessage",
      COALESCE(j."completedAt", j."cancelledAt", j."startedAt", j."createdAt") AS time
    FROM jobs j
    WHERE j.type = 'backup.drill' AND j."targetServerId" IS NULL AND EXISTS (
      SELECT 1 FROM backup_records WHERE backup_records.id = j.payload->>'backupId'
        AND backup_records."teamId" IS NOT DISTINCT FROM j."teamId" AND ${recordScope})
    ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1`;
}

/** Read only the latest attempt for each visible record, including jobs from before report display. */
export async function latestBackupDrills(visibleIds: string[]) {
  if (!visibleIds.length) return new Map<string, BackupDrill>();
  const drills = await prisma.$queryRaw<BackupDrill[]>`
    SELECT DISTINCT ON (b.id) b.id AS "backupId", j.id, j.status, j.result, j."errorMessage",
      COALESCE(j."completedAt", j."cancelledAt", j."startedAt", j."createdAt") AS time
    FROM jobs j JOIN backup_records b ON b.id = j.payload->>'backupId'
      AND b."teamId" IS NOT DISTINCT FROM j."teamId"
    WHERE j.type = 'backup.drill' AND j."targetServerId" IS NULL AND b.id IN (${Prisma.join(visibleIds)})
    ORDER BY b.id, j."createdAt" DESC, j.id DESC
  `;
  return new Map(drills.map(drill => [drill.backupId, drill]));
}
