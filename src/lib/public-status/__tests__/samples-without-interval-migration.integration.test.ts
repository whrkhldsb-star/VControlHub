// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

import { queryCoverage } from "../history";

const BEFORE_RECORDED = "20261221030200_metric_samples_before_recorded_intervals";
const REQUIRED = "20261221050000_metric_samples_require_interval";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("metric samples written before their interval was recorded (PostgreSQL)", () => {
  const serverId = `w4leftover-samples-${randomUUID()}`;
  const now = new Date();
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const scope = { metric_snapshots: `"serverId" = '${serverId}'` };
  const intervals = async () => (await prisma.metricSnapshot.findMany({
    where: { serverId }, orderBy: { createdAt: "asc" }, select: { intervalSeconds: true },
  })).map((row) => row.intervalSeconds);
  const requireInterval = () => prisma.$executeRawUnsafe(`ALTER TABLE "metric_snapshots" ALTER COLUMN "intervalSeconds" SET NOT NULL`);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id: serverId, name: serverId, host: "localhost", port: 1, username: "test", tags: [] } });
  });
  afterAll(async () => {
    await prisma.metricSnapshot.deleteMany({ where: { serverId } });
    // A run that failed half-way leaves the column as the releases before recorded intervals had it.
    await requireInterval();
    await prisma.server.deleteMany({ where: { id: serverId } });
    await prisma.$disconnect();
  });

  it("gives them the fixed five-minute cadence they were taken at, then refuses a sample without one", async () => {
    const sample = { serverId, cpuUsage: 20, memUsage: 30, diskUsage: 40, isOnline: true };
    await prisma.metricSnapshot.createMany({ data: [
      ...[30, 25, 20].map((minutes) => ({ ...sample, createdAt: minutesAgo(minutes), intervalSeconds: 300 })),
      { ...sample, createdAt: minutesAgo(2), intervalSeconds: 60 },
    ] });
    // The column as those releases left it, and the rows they wrote.
    await prisma.$executeRawUnsafe(`ALTER TABLE "metric_snapshots" ALTER COLUMN "intervalSeconds" DROP NOT NULL`);
    await prisma.$executeRaw`UPDATE metric_snapshots SET "intervalSeconds" = NULL WHERE "serverId" = ${serverId} AND "intervalSeconds" = 300`;

    await applyMigrationSql(BEFORE_RECORDED, scope);
    await applyMigrationSql(REQUIRED);

    expect(await intervals()).toEqual([300, 300, 300, 60]);
    // 30→25→20 minutes ago cover 5 minutes each; the third speaks for at most two of its intervals (10 minutes).
    const coverage = await queryCoverage(serverId, minutesAgo(31), now);
    expect(coverage).toMatchObject({ samples: 4, interval: 300 });
    expect(coverage.covered).toBeGreaterThanOrEqual(20 * 60);
    await expect(prisma.$executeRaw`UPDATE metric_snapshots SET "intervalSeconds" = NULL WHERE "serverId" = ${serverId}`)
      .rejects.toThrow(/intervalSeconds/);

    await applyMigrationSql(BEFORE_RECORDED, scope);
    await applyMigrationSql(REQUIRED);
    expect(await intervals()).toEqual([300, 300, 300, 60]);
  });
});
