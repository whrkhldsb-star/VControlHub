-- Releases before 2026-11-22 could link a still-active command to a deployment run or rollback they had already
-- failed, and kept the failed attempt's completion time, so the run showed as finished while its command waited for
-- approval or ran. Every link since clears that time unless the command has finished, and the deployment list cleared
-- such a leftover on every read. This clears what is left once; the list then reads completion times as stored (a
-- command that finishes later is settled, and timed, by the list as for every run). Rerunning changes nothing.
UPDATE "deployment_runs" AS r SET "completedAt" = NULL
FROM "command_requests" AS c
WHERE c."id" = r."commandRequestId" AND r."completedAt" IS NOT NULL
  AND r."status" NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'REJECTED')
  AND c."status" IN ('PENDING_APPROVAL', 'APPROVED', 'RUNNING', 'CANCELLING');

UPDATE "deployment_rollback_runs" AS r SET "completedAt" = NULL
FROM "command_requests" AS c
WHERE c."id" = r."commandRequestId" AND r."completedAt" IS NOT NULL
  AND r."status" NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'REJECTED')
  AND c."status" IN ('PENDING_APPROVAL', 'APPROVED', 'RUNNING', 'CANCELLING');
