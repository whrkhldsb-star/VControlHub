ALTER TABLE "vps_backup_records"
    ADD COLUMN IF NOT EXISTS "jobId" TEXT,
    ADD COLUMN IF NOT EXISTS "localDeleteRequestedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "vps_backup_records_jobId_key" ON "vps_backup_records"("jobId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'vps_backup_records'::regclass AND conname = 'vps_backup_records_jobId_fkey'
    ) THEN
        ALTER TABLE "vps_backup_records" ADD CONSTRAINT "vps_backup_records_jobId_fkey"
            FOREIGN KEY ("jobId") REFERENCES "jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
