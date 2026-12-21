-- Metric samples record the sampler cadence they were taken at ("intervalSeconds"), and uptime coverage and the
-- status board's history read it to tell how long a sample speaks for its host. Samples written before the column
-- existed (20261013180000_public_status_board) were taken at the fixed 5-minute cadence of that time and hold NULL;
-- they get that cadence, so no stored sample leaves its interval to be guessed. Running this again changes nothing.
UPDATE "metric_snapshots" SET "intervalSeconds" = 300 WHERE "intervalSeconds" IS NULL;
