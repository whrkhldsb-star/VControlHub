import { withSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
/**
 * Daily server uptime rollup (status-page heatmap source).
 *
 * health.sample already writes MetricSnapshot rows with isOnline.
 * This module aggregates those samples into ServerUptimeSnapshot for
 * /status 90-day heatmaps. Without this writer the UI always looks empty.
 * `onlineMinutes + offlineMinutes` is the covered time of the day; the
 * remainder had no sample and is unknown.
 */
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { dayCoverageMinutes, sampleCoverageSql } from "./coverage";
import { appTimeZoneDateKey, shiftAppTimeZoneDay, startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";

export { SAMPLE_SPAN_CAP_INTERVALS } from "./coverage";

const logger = createLogger("uptime-rollup");
const ROLLUP_BATCH_SIZE = 500;

type DayRow = {
  serverId: string;
  online: bigint | number;
  offline: bigint | number;
  online_s: number | null;
  offline_s: number | null;
  cpuAverage: number | null;
  cpuPeak: number | null;
  memoryPeak: number | null;
  diskPeak: number | null;
};

function dailySummary(row: DayRow, dayMinutes: number) {
  const online = Number(row.online);
  const checkCount = online + Number(row.offline);
  const onlineSeconds = Math.max(0, row.online_s ?? 0);
  const offlineSeconds = Math.max(0, row.offline_s ?? 0);
  const onlineMinutes = Math.min(dayMinutes, Math.round(onlineSeconds / 60));
  const offlineMinutes = Math.min(dayMinutes - onlineMinutes, Math.round(offlineSeconds / 60));
  const coveredSeconds = onlineSeconds + offlineSeconds;
  // A sample from yesterday may cover time today even when today's check count is zero.
  const share = coveredSeconds > 0 ? onlineSeconds / coveredSeconds : online / checkCount;
  const { serverId, cpuAverage, cpuPeak, memoryPeak, diskPeak } = row;
  return { serverId, uptimePercent: Math.round(share * 10000) / 100, onlineMinutes, offlineMinutes, checkCount,
    cpuAverage, cpuPeak, memoryPeak, diskPeak };
}

/**
 * Roll up MetricSnapshot samples for one application-time-zone calendar day
 * (the day the status page labels) into ServerUptimeSnapshot rows, one per
 * enabled server that has samples. `date` is the instant that day starts.
 *
 * Minutes come from the real sample times, not from "count × interval": each
 * sample covers the time until the next sample of that server (or the end of
 * the day / now), capped at twice the interval recorded on the row. So a
 * changed sampling interval never re-scales older days, and a stopped sampler
 * leaves uncovered (unknown) time instead of being stretched into
 * availability. The percentage is the online share of the covered time.
 */
export async function rollupServerUptimeForDay(
  day: Date = new Date(),
  claim?: SamplingClaim,
): Promise<{ upserted: number }> {
  const dayStart = startOfDayInAppTimeZone(day);
  const dayEnd = shiftAppTimeZoneDay(dayStart, 1);
  const now = new Date();
  const coverEnd = now < dayEnd ? now : dayEnd;
  claim?.signal.throwIfAborted();
  if (coverEnd <= dayStart) return { upserted: 0 };
  const dayMinutes = dayCoverageMinutes(dayStart, now);
  const rows = await prisma.$queryRaw<DayRow[]>`
    SELECT "serverId",
      count(*) FILTER (WHERE in_window AND "isOnline") AS online,
      count(*) FILTER (WHERE in_window AND NOT "isOnline") AS offline,
      sum(span) FILTER (WHERE "isOnline") AS online_s,
      sum(span) FILTER (WHERE NOT "isOnline") AS offline_s,
      avg("cpuUsage") FILTER (WHERE in_window AND "isOnline") AS "cpuAverage",
      max("cpuUsage") FILTER (WHERE in_window AND "isOnline") AS "cpuPeak",
      max("memUsage") FILTER (WHERE in_window AND "isOnline") AS "memoryPeak",
      max("diskUsage") FILTER (WHERE in_window AND "isOnline") AS "diskPeak"
    FROM (${sampleCoverageSql(dayStart, coverEnd)}) samples
    WHERE in_window OR span > 0
    GROUP BY "serverId"`;

  let upserted = 0;
  let sampleTotal = 0;

  for (let offset = 0; offset < rows.length; offset += ROLLUP_BATCH_SIZE) {
    claim?.signal.throwIfAborted();
    const batch = rows.slice(offset, offset + ROLLUP_BATCH_SIZE).map(row => dailySummary(row, dayMinutes));
    for (const row of batch) sampleTotal += row.checkCount;
    // Compare check counts first, then covered minutes. Losing yesterday's last sample can shrink
    // today's coverage without changing today's check count. A later reading may still extend it.
    upserted += await withSamplingClaim(claim, tx => tx.$executeRaw`
      INSERT INTO server_uptime_snapshots AS stored
        (id, date, "serverId", "uptimePercent", "onlineMinutes", "offlineMinutes", "checkCount",
         "cpuAverage", "cpuPeak", "memoryPeak", "diskPeak")
      SELECT gen_random_uuid()::text, ${dayStart}::timestamp, summary.*
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS summary(
        "serverId" text, "uptimePercent" float8, "onlineMinutes" int, "offlineMinutes" int, "checkCount" int,
        "cpuAverage" float8, "cpuPeak" float8, "memoryPeak" float8, "diskPeak" float8)
      JOIN servers s ON s.id = summary."serverId" AND s.enabled
      ORDER BY s.id FOR SHARE OF s
      ON CONFLICT ("serverId", date) DO UPDATE SET
        "uptimePercent" = EXCLUDED."uptimePercent", "onlineMinutes" = EXCLUDED."onlineMinutes",
        "offlineMinutes" = EXCLUDED."offlineMinutes", "checkCount" = EXCLUDED."checkCount",
        "cpuAverage" = EXCLUDED."cpuAverage", "cpuPeak" = EXCLUDED."cpuPeak",
        "memoryPeak" = EXCLUDED."memoryPeak", "diskPeak" = EXCLUDED."diskPeak"
      WHERE (stored."checkCount", stored."onlineMinutes" + stored."offlineMinutes")
         <= (EXCLUDED."checkCount", EXCLUDED."onlineMinutes" + EXCLUDED."offlineMinutes")
        AND (stored."checkCount", stored."uptimePercent", stored."onlineMinutes", stored."offlineMinutes",
             stored."cpuAverage", stored."cpuPeak", stored."memoryPeak", stored."diskPeak")
        IS DISTINCT FROM (EXCLUDED."checkCount", EXCLUDED."uptimePercent", EXCLUDED."onlineMinutes", EXCLUDED."offlineMinutes",
                          EXCLUDED."cpuAverage", EXCLUDED."cpuPeak", EXCLUDED."memoryPeak", EXCLUDED."diskPeak")
    `);
  }

  if (upserted > 0) {
    logger.info("uptime rollup completed", {
      day: appTimeZoneDateKey(dayStart),
      upserted,
      samples: sampleTotal,
    });
  }
  return { upserted };
}

/** Roll up today + yesterday (covers late-night boundary samples). */
export async function rollupRecentServerUptime(claim?: SamplingClaim): Promise<{
  upserted: number;
}> {
  const now = new Date();
  const today = await rollupServerUptimeForDay(now, claim);
  const y = await rollupServerUptimeForDay(shiftAppTimeZoneDay(now, -1), claim);
  return { upserted: today.upserted + y.upserted };
}
