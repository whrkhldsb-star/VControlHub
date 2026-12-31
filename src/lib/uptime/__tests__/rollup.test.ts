import { beforeEach, describe, expect, it, vi } from "vitest";
import { startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(async (_sql: TemplateStringsArray, _day: Date, data: string) => (JSON.parse(data) as unknown[]).length),
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { rollupRecentServerUptime, rollupServerUptimeForDay } from "../rollup";

const dayStart = startOfDayInAppTimeZone(new Date("2026-07-19T12:00:00Z"));

function writtenBatch() {
  const [, date, data] = prismaMock.$executeRaw.mock.lastCall!;
  return { date, rows: JSON.parse(data) as unknown[] };
}

describe("rollupServerUptimeForDay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("turns covered sample time into daily uptime rows", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([
      // 2 online samples covering 10 minutes, 1 offline sample covering 5.
      { dayStart, serverId: "s1", online: BigInt(2), offline: BigInt(1), online_s: 600, offline_s: 300 },
      { dayStart, serverId: "s2", online: BigInt(0), offline: BigInt(1), online_s: null, offline_s: 300 },
    ]);

    const result = await rollupServerUptimeForDay(new Date("2026-07-19T12:00:00Z"));
    expect(result.upserted).toBe(2);
    expect(prismaMock.$executeRaw).toHaveBeenCalledOnce();
    expect(writtenBatch()).toEqual({
      date: startOfDayInAppTimeZone(new Date("2026-07-19T12:00:00Z")),
      rows: [
        { serverId: "s1", uptimePercent: 66.67, onlineMinutes: 10, offlineMinutes: 5, checkCount: 3 },
        { serverId: "s2", uptimePercent: 0, onlineMinutes: 0, offlineMinutes: 5, checkCount: 1 },
      ],
    });
  });

  it("weights by time, not by sample count, when the interval changed during the day", async () => {
    // 12 one-minute online samples (12 min) and one 30-minute offline sample.
    prismaMock.$queryRaw.mockResolvedValueOnce([{ dayStart, serverId: "s1", online: 12, offline: 1, online_s: 720, offline_s: 1800 }]);
    await rollupServerUptimeForDay(new Date("2026-07-19T12:00:00Z"));
    expect(writtenBatch().rows).toEqual([{ serverId: "s1", uptimePercent: 28.57, onlineMinutes: 12, offlineMinutes: 30, checkCount: 13 }]);
  });

  it("handles time covered by a previous day and zero-duration samples", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([
      { dayStart, serverId: "carry", online: 0, offline: 0, online_s: 240, offline_s: null },
      { dayStart, serverId: "instant", online: 1, offline: 1, online_s: 0, offline_s: 0 },
    ]);
    await rollupServerUptimeForDay(new Date("2026-07-19T12:00:00Z"));
    expect(writtenBatch().rows).toEqual([
      { serverId: "carry", uptimePercent: 100, onlineMinutes: 4, offlineMinutes: 0, checkCount: 0 },
      { serverId: "instant", uptimePercent: 50, onlineMinutes: 0, offlineMinutes: 0, checkCount: 2 },
    ]);
  });

  it("bounds each write and counts only rows the database changed", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce(Array.from({ length: 501 }, (_, index) => ({
      dayStart, serverId: String(index), online: 1, offline: 0, online_s: 60, offline_s: null,
    })));
    prismaMock.$executeRaw.mockResolvedValueOnce(2);
    expect(await rollupServerUptimeForDay(new Date("2026-07-19T12:00:00Z"))).toEqual({ upserted: 3 });
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(2);
    expect(writtenBatch().rows).toHaveLength(1);
  });

  it.each([["2025-03-09T05:00:00Z", 1380], ["2025-11-02T04:00:00Z", 1500]] as const)("uses both local midnights for the DST day starting %s", async (start, minutes) => {
    vi.stubEnv("NEXT_PUBLIC_APP_TIME_ZONE", "America/New_York");
    vi.resetModules();
    try {
      const { dayCoverageMinutes } = await import("../coverage");
      const { rollupServerUptimeForDay: rollup } = await import("../rollup");
      const midnight = new Date(start);
      expect(dayCoverageMinutes(midnight, new Date("2026-01-01"))).toBe(minutes);
      prismaMock.$queryRaw.mockResolvedValueOnce([{ dayStart: midnight, serverId: "s", online: 1, offline: 0, online_s: minutes * 60, offline_s: 0 }]);
      await rollup(midnight);
      expect(writtenBatch()).toMatchObject({ date: midnight, rows: [{ onlineMinutes: minutes, uptimePercent: 100 }] });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("skips servers with no samples that day", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    const result = await rollupServerUptimeForDay(new Date("2026-07-19T12:00:00Z"));
    expect(result.upserted).toBe(0);
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
  });

  it("skips future days before reading any samples", async () => {
    expect(await rollupServerUptimeForDay(new Date(Date.now() + 3 * 86_400_000))).toEqual({ upserted: 0 });
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it("retries interrupted history, then reads only the normal two-day window on later ticks", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("interrupted"));
    await expect(rollupRecentServerUptime()).rejects.toThrow("interrupted");
    prismaMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await rollupRecentServerUptime();
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(4);
    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    await rollupRecentServerUptime();
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(5);
  });
});
