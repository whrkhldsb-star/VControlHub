-- AI Ops scans that lost their job lease were recorded by releases before 2026-11-22 as completed scans (ok or warning)
-- carrying the lease-loss diagnostic. The hub records such a scan as skipped, and only a completed scan acknowledges
-- its job or delays the next scan after a restart, so each such report becomes the skipped scan it was. Rerunning
-- changes nothing.
UPDATE "ai_ops_logs"
SET "status" = 'skipped', "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
WHERE "status" IN ('ok', 'warning') AND "errorMessage" = 'The scan lost its job lease';
