-- Restore runs offline only since 2026-10-13: no release since then queues a "backup.restore" job, and the backup
-- worker failed any such job of an earlier installation when it claimed one. Those still queued, or left running by
-- a worker the upgrade stopped, fail now with the same reason (a stored sentence the task center says in the
-- reader's language), and the worker no longer takes the type. Rerunning changes nothing.
UPDATE "jobs"
SET "status" = 'FAILED',
    "errorMessage" = 'vch:msg:1:{"code":"backend.backup.offlineRestoreRequired"}',
    "completedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
    "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
    "workerId" = NULL,
    "workerHeartbeatAt" = NULL,
    "leaseExpiresAt" = NULL
WHERE "type" = 'backup.restore' AND "status" IN ('PENDING', 'RUNNING');
