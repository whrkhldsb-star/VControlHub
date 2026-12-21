-- Durable jobs that a release before 2026-07-29 claimed hold no lease: claims stamp one since then. Such a row can
-- still be RUNNING only because the worker that held it stopped (an upgrade stops every hub process before
-- migrating). It gets the lease its last heartbeat implies, already expired, so the lease recovery settles it like
-- any other abandoned attempt: queued again while it has attempts left, failed through its handlers otherwise.
-- Rerunning changes nothing.
UPDATE "jobs"
SET "leaseExpiresAt" = COALESCE("workerHeartbeatAt", "startedAt", "updatedAt")
WHERE "status" = 'RUNNING' AND "leaseExpiresAt" IS NULL;
