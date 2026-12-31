// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { rollupServerUptimeForDay } from "../rollup";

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
