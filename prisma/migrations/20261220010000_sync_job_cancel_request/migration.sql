-- A request to stop the active run is its own signal: the last result keeps describing the last finished run.
ALTER TABLE "sync_jobs" ADD COLUMN "cancelRequestedAt" TIMESTAMP(3);
