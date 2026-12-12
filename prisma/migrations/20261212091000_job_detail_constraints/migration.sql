CREATE UNIQUE INDEX "download_tasks_jobId_key" ON "download_tasks"("jobId");
CREATE UNIQUE INDEX "backup_records_jobId_key" ON "backup_records"("jobId");
ALTER TABLE "download_tasks" ADD CONSTRAINT "download_tasks_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "backup_records" ADD CONSTRAINT "backup_records_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
