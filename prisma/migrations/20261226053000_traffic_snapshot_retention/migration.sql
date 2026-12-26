-- Retention scans all interfaces, including months with no expired rows.
CREATE INDEX IF NOT EXISTS "traffic_snapshots_sampledAt_idx" ON "traffic_snapshots"("sampledAt");
