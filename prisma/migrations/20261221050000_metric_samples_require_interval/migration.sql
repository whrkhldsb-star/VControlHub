-- Every stored metric sample records the sampler cadence it was taken at: 20261221030200 gave the samples written
-- before the column existed the fixed 5-minute cadence of that time, and the health sampler, the one writer, always
-- sets it. Uptime coverage, the status board's history and the fleet's failure runs read the column as it is, so it
-- no longer accepts a sample without one.
ALTER TABLE "metric_snapshots" ALTER COLUMN "intervalSeconds" SET NOT NULL;
