/**
 * Read entry points of the status board, used by the public API routes and
 * the server-rendered pages. Every function returns `null` when the board is
 * closed (unless an administrator previews it) or the node is not visible —
 * callers answer 404 for both, so a guessed id learns nothing.
 *
 * Preview uses exactly the same projection as anonymous reads; it only
 * bypasses the "board closed" switch.
 */
import type { CounterDto } from "@/lib/monitoring/counters";
import type { Prisma } from "@prisma/client";
import { dayCoverageMinutes } from "@/lib/uptime/coverage";
import { HEALTH_SAMPLE_INTERVAL_MINUTES } from "@/lib/monitoring/sample-interval";
import { prisma } from "@/lib/db";
import { appTimeZoneDateKey, shiftAppTimeZoneDay, startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";
import {
  buildBoardResponse,
  getBoardSnapshot,
  invalidatePublicStatusCache,
  loadVisibleNodeRow,
  loadVisiblePublications,
  restrictToVisible,
  snapshotMissesVisible,
  publicSiteInfo,
  toPublicNode,
} from "./projection";
import {
  RANGE_SECONDS,
  availabilityFromCoverage,
  bucketSecondsFor,
  queryCoverage,
  queryNetworkBuckets,
  queryResourceBuckets,
  shapeNetworkPoints,
  shapeResourcePoints,
} from "./history";
import { loadPublicSite } from "./site";
import type {
  PublicBoardQuery,
  PublicBoardResponse,
  PublicHistoryRange,
  PublicHistoryResponse as HistoryResponse,
  PublicNodeDetailResponse,
  PublicUptimeDay,
} from "./types";
import { PUBLIC_ID_PATTERN } from "./query";

export type PublicReadOptions = { preview?: boolean };

export async function readPublicBoard(query: PublicBoardQuery, options: PublicReadOptions = {}): Promise<PublicBoardResponse | null> {
  // The site row and the set of visible public ids are read on every
  // request (two light queries). Only the metric DTOs come from the
  // few-second cache, so closing the board, unpublishing, disabling a
  // server, moving it to another customer or deleting the customer applies
  // at once, in every process.
  const [site, visible] = await Promise.all([loadPublicSite(), loadVisiblePublications()]);
  if (!site.enabled && !options.preview) return null;
  let board = await getBoardSnapshot();
  if (JSON.stringify(board.site) !== JSON.stringify(site) || snapshotMissesVisible(board, visible)) {
    invalidatePublicStatusCache();
    board = await getBoardSnapshot();
  }
  if (!board.site.enabled && !options.preview) return null;
  return buildBoardResponse(restrictToVisible(board, visible), query);
}

/** The last 90 application-time-zone days, one entry each, oldest first. */
async function uptimeDays(serverId: string, now: Date, db: Prisma.TransactionClient): Promise<PublicUptimeDay[]> {
  const since = startOfDayInAppTimeZone(shiftAppTimeZoneDay(now, -89));
  const rows = await db.serverUptimeSnapshot.findMany({
    where: { serverId, date: { gte: since } },
    orderBy: { date: "asc" },
    select: { date: true, uptimePercent: true, checkCount: true, onlineMinutes: true, offlineMinutes: true },
    take: 100,
  });
  const byDate = new Map(rows.map((row) => [appTimeZoneDateKey(row.date), row]));
  const days: PublicUptimeDay[] = [];
  for (let offset = 89; offset >= 0; offset--) {
    const start = shiftAppTimeZoneDay(now, -offset);
    const date = appTimeZoneDateKey(start);
    const expectedMinutes = dayCoverageMinutes(start, now);
    const row = byDate.get(date);
    days.push({
      date,
      uptimePercent: row && (row.checkCount > 0 || row.onlineMinutes + row.offlineMinutes > 0) ? row.uptimePercent : null,
      checkCount: row?.checkCount ?? 0,
      coveredMinutes: row ? Math.min(expectedMinutes, row.onlineMinutes + row.offlineMinutes) : 0,
      expectedMinutes,
    });
  }
  return days;
}

export async function readPublicNode(publicId: string, options: PublicReadOptions = {}): Promise<PublicNodeDetailResponse | null> {
  if (!PUBLIC_ID_PATTERN.test(publicId)) return null;
  return prisma.$transaction((tx) => readPublicNodeSnapshot(publicId, options, tx), { isolationLevel: "RepeatableRead" });
}

async function readPublicNodeSnapshot(publicId: string, options: PublicReadOptions, db: Prisma.TransactionClient): Promise<PublicNodeDetailResponse | null> {
  const site = await loadPublicSite(db);
  if (!site.enabled && !options.preview) return null;
  const row = await loadVisibleNodeRow(publicId, db);
  if (!row) return null;
  const now = new Date();
  const allowed = new Set(site.metrics);
  const node = toPublicNode(row, allowed, now);
  let availability: PublicNodeDetailResponse["availability"] = null;
  let days: PublicUptimeDay[] | null = null;
  if (allowed.has("availability")) {
    const day = await queryCoverage(row.serverId, new Date(now.getTime() - RANGE_SECONDS["24h"] * 1000), now, db);
    const week = await queryCoverage(row.serverId, new Date(now.getTime() - RANGE_SECONDS["7d"] * 1000), now, db);
    availability = {
      last24h: availabilityFromCoverage(day, RANGE_SECONDS["24h"]),
      last7d: availabilityFromCoverage(week, RANGE_SECONDS["7d"]),
    };
    days = await uptimeDays(row.serverId, now, db);
  }
  return { site: publicSiteInfo(site), node, availability, uptimeDays: days, generatedAt: now.toISOString() };
}

/* History responses are cached briefly per server and range (after the visibility check). */
type PublicHistoryResponse = HistoryResponse<CounterDto>;
const HISTORY_TTL_MS = 30_000;
const HISTORY_CACHE_MAX = 500;
const historyCache = new Map<string, { at: number; value: Omit<PublicHistoryResponse, "generatedAt"> }>();

export function clearPublicHistoryCache() {
  historyCache.clear();
}

export async function readPublicHistory(publicId: string, range: PublicHistoryRange, options: PublicReadOptions = {}): Promise<PublicHistoryResponse | null> {
  if (!PUBLIC_ID_PATTERN.test(publicId)) return null;
  return prisma.$transaction((tx) => readPublicHistorySnapshot(publicId, range, options, tx), { isolationLevel: "RepeatableRead" });
}

async function readPublicHistorySnapshot(publicId: string, range: PublicHistoryRange, options: PublicReadOptions, db: Prisma.TransactionClient): Promise<PublicHistoryResponse | null> {
  const site = await loadPublicSite(db);
  if (!site.enabled && !options.preview) return null;
  const row = await loadVisibleNodeRow(publicId, db);
  if (!row) return null;
  const allowed = new Set(site.metrics);
  const key = `${row.publicId}:${row.publicationVersion}:${row.serverId}:${range}:${[...allowed].sort().join(",")}`;
  const cached = historyCache.get(key);
  if (cached && Date.now() - cached.at < HISTORY_TTL_MS) {
    return { ...cached.value, generatedAt: new Date().toISOString() };
  }

  const to = new Date();
  const from = new Date(to.getTime() - RANGE_SECONDS[range] * 1000);
  const bucketSeconds = bucketSecondsFor(range);
  const wantsResources = allowed.has("cpu") || allowed.has("memory") || allowed.has("disk") || allowed.has("load") || allowed.has("connections");
  const resourceRows = wantsResources || allowed.has("latency") ? await queryResourceBuckets(row.serverId, from, to, bucketSeconds, db) : [];
  const networkRows = allowed.has("network") ? await queryNetworkBuckets(row.serverId, from, to, bucketSeconds, db) : [];
  const coverage = await queryCoverage(row.serverId, from, to, db);
  // No sample of this node is in reach to say how far apart samples are: the sampler's default cadence.
  const interval = coverage.interval ?? HEALTH_SAMPLE_INTERVAL_MINUTES * 60;
  const shaped = shapeResourcePoints(resourceRows, bucketSeconds, interval);
  const resources = wantsResources
    ? shaped.resources.map((point) => ({
        t: point.t,
        ...(allowed.has("availability") ? { online: point.online, offline: point.offline } : {}),
        ...(allowed.has("cpu") ? { cpu: point.cpu } : {}),
        ...(allowed.has("memory") ? { memory: point.memory } : {}),
        ...(allowed.has("disk") ? { disk: point.disk } : {}),
        ...(allowed.has("load") ? { load: point.load } : {}),
        ...(allowed.has("connections") ? { processes: point.processes, tcp: point.tcp, udp: point.udp } : {}),
      }))
    : null;
  const value: Omit<PublicHistoryResponse, "generatedAt"> = {
    range,
    from: from.toISOString(),
    to: to.toISOString(),
    bucketSeconds,
    sampleIntervalSeconds: coverage.samples !== 0 ? interval : null,
    coveragePercent: Math.round(Math.min(1, coverage.covered / RANGE_SECONDS[range]) * 1000) / 10,
    samples: coverage.samples,
    resources,
    network: allowed.has("network") ? shapeNetworkPoints(networkRows, bucketSeconds, interval) : null,
    latency: allowed.has("latency")
      ? { points: shaped.latency, probes: shaped.probes, failed: shaped.failed, measured: shaped.probes !== 0 }
      : null,
  };
  if (historyCache.size >= HISTORY_CACHE_MAX) {
    const oldest = historyCache.keys().next().value;
    if (oldest !== undefined) historyCache.delete(oldest);
  }
  historyCache.set(key, { at: Date.now(), value });
  return { ...value, generatedAt: new Date().toISOString() };
}
