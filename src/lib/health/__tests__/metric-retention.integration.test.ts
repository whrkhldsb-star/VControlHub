// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { shiftAppTimeZoneDay, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";
import { metricSnapshotPruneCutoff } from "@/lib/uptime/coverage";
import { rollupServerUptimeForDay } from "@/lib/uptime/rollup";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { pruneMetricSnapshots } from "../service-metrics";

vi.hoisted(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_TIME_ZONE", "America/New_York");
  vi.resetModules();
});
afterAll(() => vi.unstubAllEnvs());

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("one-day metric retention (PostgreSQL)", () => {
  it.each([
    ["2025-03-09", 1_380], ["2025-11-01", 1_440], ["2025-11-02", 1_500],
  ] as const)("keeps the midnight carry and all samples until %s is closed", async (day, minutes) => {
    assertDisposableTestDatabase();
    const serverId = randomUUID();
    const start = zonedDateTimeToDate(day + "T00:00");
    const end = shiftAppTimeZoneDay(start, 1);
    expect(end.getTime() - start.getTime()).toBe(minutes * 60_000);
    await prisma.server.create({ data: { id: serverId, name: serverId, host: "localhost", username: "user", tags: [] } });
    // Offline at 23:56, online at 00:01. The last cleanup starts six seconds after the 23:56 report.
    await prisma.metricSnapshot.createMany({ data: Array.from({ length: minutes / 5 + 1 }, (_, n) => ({
      serverId, createdAt: new Date(start.getTime() + (n * 5 - 4) * 60_000), intervalSeconds: 300, isOnline: n > 0,
    })) });
    const lastTick = new Date(end.getTime() - 4 * 60_000 + 6_000);
    expect(metricSnapshotPruneCutoff(lastTick, 30).getTime()).toBe(lastTick.getTime() - 30 * 86_400_000);
    await pruneMetricSnapshots(metricSnapshotPruneCutoff(lastTick, 1));
    await rollupServerUptimeForDay(start);
    const where = { serverId_date: { serverId, date: start } };
    expect(await prisma.serverUptimeSnapshot.findUniqueOrThrow({ where })).toMatchObject({
      checkCount: minutes / 5, onlineMinutes: minutes - 1, offlineMinutes: 1,
    });
    await pruneMetricSnapshots(metricSnapshotPruneCutoff(new Date(end.getTime() + 2 * 3_600_000), 1));
    expect(await prisma.metricSnapshot.count({ where: { serverId, createdAt: { lt: start } } })).toBe(0);
  });
});
