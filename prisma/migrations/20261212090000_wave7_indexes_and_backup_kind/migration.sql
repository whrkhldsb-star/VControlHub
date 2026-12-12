CREATE INDEX IF NOT EXISTS "jobs_teamId_createdAt_id_idx" ON "jobs"("teamId", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "servers_teamId_createdAt_id_idx" ON "servers"("teamId", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "sync_jobs_teamId_createdAt_id_idx" ON "sync_jobs"("teamId", "createdAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "tickets_teamId_status_updatedAt_id_idx" ON "tickets"("teamId", "status", "updatedAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "cost_entries_teamId_effectiveDate_id_idx" ON "cost_entries"("teamId", "effectiveDate" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "cost_entries_teamId_category_effectiveDate_idx" ON "cost_entries"("teamId", "category", "effectiveDate");

CREATE TYPE "BackupKind" AS ENUM ('DATABASE', 'FILES', 'FULL');
ALTER TABLE "backup_records" ADD COLUMN "typeV2" "BackupKind";
