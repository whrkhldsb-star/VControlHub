// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

import { queryCoverage } from "../history";

const MIGRATION = "20261221030200_metric_samples_before_recorded_intervals";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("metric samples written before their interval was recorded (PostgreSQL)", () => {
  const serverId = `w3compat2-samples-${randomUUID()}`;
  const now = new Date();
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id: serverId, name: serverId, host: "localhost", port: 1, username: "test", tags: [] } });
  });
  afterAll(async () => {
    await prisma.metricSnapshot.deleteMany({ where: { serverId } });
    await prisma.server.deleteMany({ where: { id: serverId } });
    await prisma.$disconnect();
  });

  it("gives them the fixed five-minute cadence they were taken at, which coverage then reads", async () => {
    const sample = { serverId, cpuUsage: 20, memUsage: 30, diskUsage: 40, isOnline: true };
    await prisma.metricSnapshot.createMany({ data: [
      ...[30, 25, 20].map((minutes) => ({ ...sample, createdAt: minutesAgo(minutes) })),
      { ...sample, createdAt: minutesAgo(2), intervalSeconds: 60 },
    ] });
    await applyMigrationSql(MIGRATION, { metric_snapshots: `"serverId" = '${serverId}'` });

    const intervals = await prisma.metricSnapshot.findMany({ where: { serverId }, orderBy: { createdAt: "asc" }, select: { intervalSeconds: true } });
    expect(intervals.map((row) => row.intervalSeconds)).toEqual([300, 300, 300, 60]);
    // 30→25→20 minutes ago cover 5 minutes each; the third speaks for at most two of its intervals (10 minutes).
    const coverage = await queryCoverage(serverId, minutesAgo(31), now);
    expect(coverage).toMatchObject({ samples: 4, interval: 300 });
    expect(coverage.covered).toBeGreaterThanOrEqual(20 * 60);

    await applyMigrationSql(MIGRATION, { metric_snapshots: `"serverId" = '${serverId}'` });
    expect((await prisma.metricSnapshot.findMany({ where: { serverId }, orderBy: { createdAt: "asc" }, select: { intervalSeconds: true } }))
      .map((row) => row.intervalSeconds)).toEqual([300, 300, 300, 60]);
  });
});
