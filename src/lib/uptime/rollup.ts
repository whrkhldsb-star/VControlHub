import { Prisma } from "@prisma/client";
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
import { dayCoverageMinutes, sampleCoverageSql, type CoverageWindow } from "./coverage";
import { appTimeZoneDateKey, shiftAppTimeZoneDay, startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";

export { SAMPLE_SPAN_CAP_INTERVALS } from "./coverage";

const logger = createLogger("uptime-rollup");
const ROLLUP_BATCH_SIZE = 500;

type DayRow = {
  dayStart: Date;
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
  // A late resource reading alone contributes no uptime. The status page treats zero coverage and checks as unknown.
  const share = coveredSeconds > 0 ? onlineSeconds / coveredSeconds : online / Math.max(1, checkCount);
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
  const now = new Date();
  return { upserted: await rollupWindows([dayStart], now, claim) };
}

async function rollupWindows(starts: Date[], now: Date, claim?: SamplingClaim, fillMissing = false) {
  claim?.signal.throwIfAborted();
  const windows: CoverageWindow[] = starts.filter(start => start < now).map(start => {
    const midnight = shiftAppTimeZoneDay(start, 1);
    return { start, end: midnight < now ? midnight : now };
  });
  if (!windows.length) return 0;
  // A reading observed before midnight can be stored the next day. Today and yesterday share
  // this scan, so the normal worker still reads only those two days plus one carry per host.
  const following = shiftAppTimeZoneDay(windows.at(-1)!.start, 2);
  const through = following < now ? following : now;
  const rows = await prisma.$queryRaw<DayRow[]>`
    SELECT "dayStart", "serverId",
      count(*) FILTER (WHERE in_window AND "isOnline") AS online,
      count(*) FILTER (WHERE in_window AND NOT "isOnline") AS offline,
      sum(span) FILTER (WHERE "isOnline") AS online_s,
      sum(span) FILTER (WHERE NOT "isOnline") AS offline_s,
      avg("cpuUsage") FILTER (WHERE measured AND "isOnline") AS "cpuAverage",
      max("cpuUsage") FILTER (WHERE measured AND "isOnline") AS "cpuPeak",
      max("memUsage") FILTER (WHERE measured AND "isOnline") AS "memoryPeak",
      max("diskUsage") FILTER (WHERE measured AND "isOnline") AS "diskPeak"
    FROM (${sampleCoverageSql(windows[0]!.start, through, undefined, windows)}) samples
    WHERE in_window OR span > 0 OR (measured AND "isOnline" AND coalesce("cpuUsage", "memUsage", "diskUsage") IS NOT NULL)
    GROUP BY "dayStart", "serverId"`;

  let upserted = 0;
  for (const [timestamp, summaries] of Map.groupBy(rows, row => row.dayStart.getTime())) {
    const batch = fillMissing
      ? summaries.filter(row => row.cpuPeak !== null || row.memoryPeak !== null || row.diskPeak !== null)
      : summaries;
    upserted += await writeDay(new Date(timestamp), batch, now, fillMissing, claim);
  }
  return upserted;
}

async function writeDay(dayStart: Date, rows: DayRow[], now: Date, fillMissing: boolean, claim?: SamplingClaim) {
  const dayMinutes = dayCoverageMinutes(dayStart, now);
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
        ${fillMissing ? Prisma.empty : Prisma.sql`
          "uptimePercent" = EXCLUDED."uptimePercent", "onlineMinutes" = EXCLUDED."onlineMinutes",
          "offlineMinutes" = EXCLUDED."offlineMinutes", "checkCount" = EXCLUDED."checkCount",`}
        "cpuAverage" = EXCLUDED."cpuAverage", "cpuPeak" = EXCLUDED."cpuPeak",
        "memoryPeak" = EXCLUDED."memoryPeak", "diskPeak" = EXCLUDED."diskPeak"
      WHERE (${!fillMissing} OR coalesce(stored."cpuAverage", stored."cpuPeak", stored."memoryPeak", stored."diskPeak") IS NULL)
        AND (stored."checkCount", stored."onlineMinutes" + stored."offlineMinutes")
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
  return upserted;
}

// A worker only needs to look for pre-upgrade gaps once. The database decides whether each
// write is still needed, including when two workers start together or retry a partial batch.
let checkedHistory = false;

/** Roll up today + yesterday and, on startup, fill retained history for the seven-day diagnosis. */
export async function rollupRecentServerUptime(claim?: SamplingClaim): Promise<{
  upserted: number;
}> {
  const now = new Date();
  const today = startOfDayInAppTimeZone(now);
  const yesterday = shiftAppTimeZoneDay(today, -1);
  let upserted = await rollupWindows([yesterday, today], now, claim);
  if (!checkedHistory) {
    const history = Array.from({ length: 6 }, (_, index) => shiftAppTimeZoneDay(today, index - 7));
    upserted += await rollupWindows(history, now, claim, true);
    checkedHistory = true;
  }
  return { upserted };
}
