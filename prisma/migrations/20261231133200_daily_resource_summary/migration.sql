-- Shared with the daily uptime rollup. Pre-upgrade days have no resource readings.
ALTER TABLE "server_uptime_snapshots"
  ADD COLUMN "cpuAverage" DOUBLE PRECISION,
  ADD COLUMN "cpuPeak" DOUBLE PRECISION,
  ADD COLUMN "memoryPeak" DOUBLE PRECISION,
  ADD COLUMN "diskPeak" DOUBLE PRECISION;
