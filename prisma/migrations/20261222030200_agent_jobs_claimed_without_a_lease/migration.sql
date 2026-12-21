-- Agent jobs that a release before 2026-08-25 claimed hold no lease: every claim has stamped one since, and every
-- heartbeat renews it. The hub gave such a claim up once its Agent had been silent for 90 seconds after the claim;
-- the migration records exactly that as its lease. The next poll then treats it like any other expired claim (it asks
-- the Agent to stop, and the outcome stays unknown until the Agent answers), and so does the review of jobs no Agent
-- will report. Rerunning changes nothing.
UPDATE "server_agent_jobs"
SET "leaseExpiresAt" = COALESCE("claimedAt", "createdAt") + interval '90 seconds'
WHERE "status" = 'CLAIMED' AND "leaseExpiresAt" IS NULL;
