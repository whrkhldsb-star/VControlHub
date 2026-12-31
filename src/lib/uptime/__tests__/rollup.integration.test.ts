// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { shiftAppTimeZoneDay, startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { rollupRecentServerUptime, rollupServerUptimeForDay } from "../rollup";

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("assigns late resources by observation and fills only missing retained days", async ({ onTestFinished }) => {
  assertDisposableTestDatabase();
  const today = startOfDayInAppTimeZone(new Date("2026-09-12T12:00:00Z"));
  const at = (day: number, minute = 0) => new Date(shiftAppTimeZoneDay(today, day).getTime() + minute * 60_000);
  vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(at(0, 60));
  onTestFinished(() => { vi.useRealTimers(); });
  const serverId = randomUUID();
  const delayed = randomUUID();
  await prisma.server.createMany({ data: [serverId, delayed].map(id => ({ id, name: id, host: "localhost", username: "user" })) });
  const stored = { serverId, uptimePercent: 70, onlineMinutes: 7, offlineMinutes: 3, checkCount: 1 };
  await prisma.serverUptimeSnapshot.createMany({ data: [
    { ...stored, date: at(-8) }, { ...stored, date: at(-7) },
    { ...stored, date: at(-6), checkCount: 2 }, { ...stored, date: at(-5) },
    { ...stored, date: at(-3), cpuAverage: 45, cpuPeak: 45 },
  ] });
  const sample = { serverId, intervalSeconds: 300, isOnline: true };
  await prisma.metricSnapshot.createMany({ data: [
    ...[-8, -7, -6, -4, -3].map(day => ({ ...sample, createdAt: at(day, 3), cpuUsage: 32, memUsage: 74, diskUsage: 88 })),
    { ...sample, createdAt: at(-2, 3), isOnline: false, cpuUsage: 0, memUsage: 0, diskUsage: 0 },
    { ...sample, createdAt: at(0, -6), cpuUsage: 10, memUsage: 4 },
    { ...sample, createdAt: at(0, 1), observedAt: at(0, -1), cpuUsage: 50, memUsage: 80, diskUsage: 68 },
    { ...sample, createdAt: at(0, 2), observedAt: today, cpuUsage: 30, memUsage: 5 },
    { ...sample, serverId: delayed, createdAt: at(0, 1), observedAt: at(0, -1), cpuUsage: 60 },
  ] });
  const summary = (day: number, id = serverId) => prisma.serverUptimeSnapshot.findUniqueOrThrow({
    where: { serverId_date: { serverId: id, date: at(day) } },
  });
  await rollupRecentServerUptime();
  expect(await summary(-1)).toMatchObject({ cpuAverage: 30, cpuPeak: 50, memoryPeak: 80, diskPeak: 68, onlineMinutes: 6, checkCount: 1 });
  expect(await summary(0)).toMatchObject({ cpuAverage: 30, cpuPeak: 30, memoryPeak: 5, diskPeak: null, onlineMinutes: 12, checkCount: 2 });
  expect(await summary(-1, delayed)).toMatchObject({ cpuPeak: 60, onlineMinutes: 0, offlineMinutes: 0, checkCount: 0 });
  expect(await summary(-7)).toMatchObject({ ...stored, cpuAverage: 32, cpuPeak: 32, memoryPeak: 74, diskPeak: 88 });
  expect(await summary(-4)).toMatchObject({ cpuPeak: 32, uptimePercent: 100, checkCount: 1 });
  for (const day of [-8, -6, -5]) expect((await summary(day)).cpuPeak).toBeNull();
  expect(await summary(-3)).toMatchObject({ ...stored, cpuPeak: 45, cpuAverage: 45 });
  expect(await prisma.serverUptimeSnapshot.count({ where: { serverId, date: at(-2) } })).toBe(0);
  await prisma.metricSnapshot.deleteMany({ where: { serverId, createdAt: { lt: today } } });
  expect(await rollupRecentServerUptime()).toEqual({ upserted: 0 });
  expect((await summary(-1)).cpuAverage).toBe(30);
});

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("fences stale rollups and counts each changed summary once across concurrent retries", async () => {
  assertDisposableTestDatabase();
  const date = startOfDayInAppTimeZone(new Date("2025-01-10T12:00:00Z"));
  const claim = { jobId: randomUUID(), workerId: "sampler", attempts: 2, signal: new AbortController().signal };
  await prisma.job.create({ data: {
    id: claim.jobId, workerId: claim.workerId, attempts: claim.attempts, title: "Roll up uptime", type: "health.sample",
    payload: {}, status: "RUNNING", leaseExpiresAt: new Date(Date.now() + 120_000),
  } });
  const partial = randomUUID();
  const fresh = randomUUID();
  const carry = randomUUID();
  await prisma.server.createMany({ data: [partial, fresh, carry].map(id => ({ id, name: id, host: "localhost", username: "user", tags: [] })) });
  await prisma.metricSnapshot.createMany({ data: [partial, fresh, carry].map(serverId => ({
    serverId, cpuUsage: 42, memUsage: 65, diskUsage: 43, createdAt: new Date(date.getTime() - (serverId === carry ? 60_000 : 0)), intervalSeconds: 300, isOnline: true,
  })) });
  const original = { date, uptimePercent: 50, onlineMinutes: 5, offlineMinutes: 5 };
  await prisma.serverUptimeSnapshot.createMany({ data: [
    { ...original, serverId: partial, checkCount: 2 },
    { ...original, serverId: fresh, checkCount: 1 },
  ] });
  const where = { serverId_date: { serverId: fresh, date } };
  const before = await prisma.serverUptimeSnapshot.findUniqueOrThrow({ where });
  await expect(rollupServerUptimeForDay(date, { ...claim, attempts: 1 })).rejects.toBeInstanceOf(LeaseLostError);
  expect(await prisma.serverUptimeSnapshot.findUniqueOrThrow({ where })).toEqual(before);

  const results = await Promise.all([rollupServerUptimeForDay(date, claim), rollupServerUptimeForDay(date, claim)]);
  expect(results.reduce((sum, result) => sum + result.upserted, 0)).toBe(2);
  expect(await prisma.serverUptimeSnapshot.findUniqueOrThrow({ where })).toMatchObject({
    id: before.id, cpuAverage: 42, cpuPeak: 42, memoryPeak: 65, diskPeak: 43, checkCount: 1, onlineMinutes: 10, offlineMinutes: 0, uptimePercent: 100,
  });
  expect(await prisma.serverUptimeSnapshot.findUniqueOrThrow({ where: { serverId_date: { serverId: partial, date } } }))
    .toMatchObject({ ...original, checkCount: 2 });
  expect(await prisma.serverUptimeSnapshot.findUniqueOrThrow({ where: { serverId_date: { serverId: carry, date } } }))
    .toMatchObject({ onlineMinutes: 9, offlineMinutes: 0, checkCount: 0, uptimePercent: 100, cpuPeak: null });
});
