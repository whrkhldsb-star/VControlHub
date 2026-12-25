/**
 * Writer of `server_metric_latest` — the one-row-per-server table the status
 * board reads instead of probing hosts.
 *
 * Two existing producers call it: the fleet health sampler (every sampling
 * interval, SSH and stale-Agent nodes, plus the TCP probe result) and Agent
 * metric reports (about once a minute). Both may describe the same Agent
 * sample, so the upsert is idempotent on `metricsAt`: a sample that is not
 * newer than the stored one changes nothing.
 *
 * Rates and the monthly counters are derived in the same statement from the
 * stored previous counters, so concurrent writers cannot interleave a
 * read-modify-write:
 * - rate (bytes/s) only between two samples of the same interface, counter
 *   not decreasing and the gap no longer than 3 report intervals; otherwise
 *   NULL (unknown), never 0 and never a negative or long-run average value;
 * - the period (calendar month) counters add each non-negative delta; after a
 *   counter reset (reboot) the new counter value is the traffic since boot;
 *   an interface change contributes nothing; a new month restarts at 0.
 */
import { Prisma } from "@prisma/client";

import { sampledEndpoint, sampledServerScope, type HealthEndpoint } from "@/lib/monitoring";
import { withSamplingClaim, type SamplingClaim } from "@/lib/monitoring/sampling-claim";
import { startOfMonthInAppTimeZone } from "@/lib/datetime/time-zone";
import { postgresErrorCode } from "@/lib/errors/adapters";
import { createLogger } from "@/lib/logging";
import { counterOrNull, pgNonnegativeInt, type NormalizedMetrics } from "./normalize";

export type LatestMetricInput = {
  [sampledEndpoint]?: HealthEndpoint;
  serverId: string;
  /** When the reachability verdict below was made. */
  checkedAt: Date;
  online: boolean;
  offlineReason?: "unreachable" | "collect_failed" | null;
  /** Expected seconds between reports from this writer. */
  intervalSeconds: number;
  /** Present only when this verdict came with a usable metric sample. */
  metrics?: {
    sampledAt: Date;
    source: "agent" | "ssh";
    values: NormalizedMetrics;
  } | null;
  /** Present only when a Hub-to-node TCP probe ran for this verdict. */
  probe?: { at: Date; ok: boolean; latencyMs: number | null } | null;
};

/** Rows per statement; ~32 bind parameters each keeps far below PG's 65535. */
const CHUNK = 200;

function rowSql(input: LatestMetricInput) {
  const m = input.metrics ?? null;
  const v = m?.values ?? null;
  const rx = counterOrNull(v?.netRxBytes);
  const tx = counterOrNull(v?.netTxBytes);
  const periodStart = m && v?.netIface && (rx !== null || tx !== null) ? startOfMonthInAppTimeZone(m.sampledAt) : null;
  return Prisma.sql`(
    ${input.serverId}::text, ${input.checkedAt}::timestamp, ${input.online}::boolean, ${input.offlineReason ?? null}::text,
    ${m?.sampledAt ?? null}::timestamp, ${m?.source ?? null}::text, ${pgNonnegativeInt(Math.max(1, Math.round(input.intervalSeconds)))}::int,
    ${v?.cpuUsage ?? null}::float8, ${pgNonnegativeInt(v?.cpuCores)}::int,
    ${v?.load1 ?? null}::float8, ${v?.load5 ?? null}::float8, ${v?.load15 ?? null}::float8,
    ${v?.memUsage ?? null}::float8, ${pgNonnegativeInt(v?.memUsedMb)}::int, ${pgNonnegativeInt(v?.memTotalMb)}::int,
    ${v?.swapUsage ?? null}::float8, ${v?.diskUsage ?? null}::float8,
    ${v?.diskUsedBytes ?? null}::float8, ${v?.diskTotalBytes ?? null}::float8,
    ${pgNonnegativeInt(v?.uptimeSeconds)}::int, ${v?.netIface ?? null}::text,
    ${rx === null ? null : BigInt(rx)}::bigint, ${tx === null ? null : BigInt(tx)}::bigint,
    ${periodStart}::timestamp,
    ${input.probe?.at ?? null}::timestamp, ${input.probe ? input.probe.ok : null}::boolean,
    ${input.probe?.latencyMs ?? null}::float8,
    ${v?.arch ?? null}::text, ${v?.kernelVersion ?? null}::text, ${v?.osName ?? null}::text,
    ${v?.cpuModel ?? null}::text, ${v?.virtualization ?? null}::text,
    ${pgNonnegativeInt(v?.processCount)}::int, ${pgNonnegativeInt(v?.tcpConnections)}::int, ${pgNonnegativeInt(v?.udpConnections)}::int,
    (now() AT TIME ZONE 'UTC')
  )`;
}

/**
 * Upsert verdicts (and samples) for many servers. Rows for servers that no
 * longer exist are skipped by the foreign-key join instead of failing the batch.
 */
export async function writeLatestMetrics(inputs: LatestMetricInput[], claim?: SamplingClaim): Promise<number> {
  let written = 0;
  for (const wave of waves(inputs)) written += await writeWave(wave, claim);
  return written;
}

/**
 * One statement cannot upsert the same row twice, so several inputs for one
 * server are applied in successive statements, oldest verdict first.
 */
function waves(inputs: LatestMetricInput[]): LatestMetricInput[][] {
  const ordered = [...inputs].sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime());
  const result: LatestMetricInput[][] = [];
  const depth = new Map<string, number>();
  for (const input of ordered) {
    const index = depth.get(input.serverId) ?? 0;
    depth.set(input.serverId, index + 1);
    (result[index] ??= []).push(input);
  }
  return result;
}

async function writeWave(inputs: LatestMetricInput[], claim?: SamplingClaim): Promise<number> {
  let written = 0;
  for (let i = 0; i < inputs.length; i += CHUNK) {
    const chunk = inputs.slice(i, i + CHUNK);
    written += await writeChunk(chunk, claim);
  }
  return written;
}

const logger = createLogger("public-status:latest");

/** In the order of rowSql's values. */
const COLUMN_LIST = Prisma.raw([
  "serverId", "checkedAt", "online", "offlineReason",
  "metricsAt", "metricsSource", "intervalSeconds",
  "cpuUsage", "cpuCores", "load1", "load5", "load15",
  "memUsage", "memUsedMb", "memTotalMb", "swapUsage", "diskUsage",
  "diskUsedBytes", "diskTotalBytes", "uptimeSeconds", "netIface",
  "netRxBytes", "netTxBytes", "periodStart",
  "probeAt", "probeOk", "probeLatencyMs",
  "arch", "kernelVersion", "osName", "cpuModel", "virtualization",
  "processCount", "tcpConnections", "udpConnections", "updatedAt",
].map((column) => `"${column}"`).join(", "));

const NEWER_VERDICT = 'EXCLUDED."checkedAt" >= t."checkedAt"';
const NEWER_PROBE = 'EXCLUDED."probeAt" IS NOT NULL AND (t."probeAt" IS NULL OR EXCLUDED."probeAt" > t."probeAt")';
const NEWER_SAMPLE = 'EXCLUDED."metricsAt" IS NOT NULL AND (t."metricsAt" IS NULL OR EXCLUDED."metricsAt" > t."metricsAt")';
const SECONDS_BETWEEN = 'EXTRACT(EPOCH FROM (EXCLUDED."metricsAt" - t."metricsAt"))';

/** Each column takes the incoming value where the condition holds, and keeps the stored one elsewhere. */
function take(newer: string, columns: string[], value = (column: string) => `EXCLUDED."${column}"`) {
  return columns.map((column) => `"${column}" = CASE WHEN ${newer} THEN ${value(column)} ELSE t."${column}" END`);
}

/** One direction's rate since the stored sample, and its sum in the traffic period. A counter that went back was reset. */
function traffic(rate: string, bytes: string, period: string) {
  return [
    `"${rate}" = CASE
      WHEN NOT (${NEWER_SAMPLE}) THEN t."${rate}"
      WHEN t."netIface" IS NOT DISTINCT FROM EXCLUDED."netIface" AND t."${bytes}" IS NOT NULL AND EXCLUDED."${bytes}" >= t."${bytes}"
        AND ${SECONDS_BETWEEN} <= 3 * GREATEST(EXCLUDED."intervalSeconds", 60)
      THEN (EXCLUDED."${bytes}" - t."${bytes}")::float8 / ${SECONDS_BETWEEN}
      ELSE NULL END`,
    `"${period}" = CASE
      WHEN EXCLUDED."periodStart" IS NULL OR NOT (${NEWER_SAMPLE}) THEN t."${period}"
      WHEN t."periodStart" IS DISTINCT FROM EXCLUDED."periodStart" THEN 0
      WHEN EXCLUDED."${bytes}" IS NULL OR t."${bytes}" IS NULL OR t."netIface" IS DISTINCT FROM EXCLUDED."netIface" THEN t."${period}"
      WHEN EXCLUDED."${bytes}" >= t."${bytes}" THEN t."${period}" + (EXCLUDED."${bytes}" - t."${bytes}")
      ELSE t."${period}" + EXCLUDED."${bytes}" END`,
  ];
}

const KEEP_THE_NEWER = Prisma.raw([
  ...take(NEWER_VERDICT, ["checkedAt", "online", "offlineReason", "intervalSeconds"]),
  ...take(NEWER_PROBE, ["probeAt", "probeOk", "probeLatencyMs"]),
  ...traffic("rxRateBps", "netRxBytes", "periodRxBytes"),
  ...traffic("txRateBps", "netTxBytes", "periodTxBytes"),
  `"rateIntervalSeconds" = CASE
    WHEN NOT (${NEWER_SAMPLE}) THEN t."rateIntervalSeconds"
    WHEN t."metricsAt" IS NOT NULL THEN ${SECONDS_BETWEEN}::float8
    ELSE NULL END`,
  `"periodSince" = CASE
    WHEN EXCLUDED."periodStart" IS NULL OR NOT (${NEWER_SAMPLE}) THEN t."periodSince"
    WHEN t."periodStart" IS DISTINCT FROM EXCLUDED."periodStart" THEN EXCLUDED."metricsAt"
    ELSE COALESCE(t."periodSince", EXCLUDED."metricsAt") END`,
  ...take(`EXCLUDED."periodStart" IS NOT NULL AND ${NEWER_SAMPLE}`, ["periodStart"]),
  // These describe one sample and follow it, null included.
  ...take(NEWER_SAMPLE, [
    "metricsAt", "metricsSource", "cpuUsage", "cpuCores", "load1", "load5", "load15", "memUsage", "memUsedMb", "memTotalMb", "swapUsage",
    "diskUsage", "diskUsedBytes", "diskTotalBytes", "uptimeSeconds", "netIface", "netRxBytes", "netTxBytes",
    "processCount", "tcpConnections", "udpConnections",
  ]),
  // Static facts survive a newer sample that lacks them: an Agent installed by an earlier release does not send them.
  ...take(NEWER_SAMPLE, ["arch", "kernelVersion", "osName", "cpuModel", "virtualization"], (column) => `COALESCE(EXCLUDED."${column}", t."${column}")`),
].join(",\n"));

async function writeChunk(chunk: LatestMetricInput[], claim?: SamplingClaim): Promise<number> {
  try {
    // Isolating a malformed chunk needs a fresh transaction after the failed statement.
    return await withSamplingClaim(claim, (db) => db.$executeRaw`
      INSERT INTO "server_metric_latest" AS t (${COLUMN_LIST}, "periodSince", "periodRxBytes", "periodTxBytes")
      SELECT v.*, CASE WHEN v."periodStart" IS NOT NULL THEN v."metricsAt" END, 0::bigint, 0::bigint
      FROM (VALUES ${Prisma.join(chunk.map(rowSql))}) AS v (${COLUMN_LIST})
      JOIN "servers" s ON s."id" = v."serverId" ${sampledServerScope(chunk)}
      FOR SHARE OF s
      ON CONFLICT ("serverId") DO UPDATE SET ${KEEP_THE_NEWER}, "updatedAt" = (now() AT TIME ZONE 'UTC')
    `);
  } catch (error) {
    // Only isolate malformed data. Infrastructure errors still reach the caller.
    const sqlState = postgresErrorCode(error) ?? "";
    if (!sqlState.startsWith("22") && !(error instanceof RangeError)) throw error;
    if (chunk.length === 1) {
      logger.warn("Skipped invalid latest metric row", { serverId: chunk[0]!.serverId, sqlState });
      return 0;
    }
    const mid = Math.floor(chunk.length / 2);
    return await writeChunk(chunk.slice(0, mid), claim) + await writeChunk(chunk.slice(mid), claim);
  }
}
