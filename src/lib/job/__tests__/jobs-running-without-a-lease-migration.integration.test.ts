// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { recoverStaleRunningJobs } from "../service-maintenance";

const MIGRATION = "20261222030000_jobs_running_without_a_lease";

/**
 * A release before leases left a claimed job RUNNING with only a heartbeat. The migration gives it the lease that
 * heartbeat implies, already expired, and the lease recovery (which no longer looks at heartbeats) settles it.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("jobs left RUNNING without a lease", () => {
  const type = "w5c-lease-" + randomUUID();
  // The statements run over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { jobs: `"type" = '${type}'` });
  const rows = () => prisma.job.findMany({ where: { type }, orderBy: { title: "asc" } });

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.jobEvent.deleteMany({ where: { job: { type } } });
    await prisma.job.deleteMany({ where: { type } });
    await prisma.$disconnect();
  });

  it("get the expired lease their heartbeat implies, and the lease recovery settles them", async () => {
    const heartbeat = new Date(Date.now() - 3_600_000);
    const started = new Date(Date.now() - 7_200_000);
    const running = { type, status: "RUNNING" as const, payload: {}, workerId: "stopped-with-the-hub", startedAt: started };
    await prisma.job.createMany({ data: [
      { ...running, title: "a-retryable", attempts: 1, maxAttempts: 3, workerHeartbeatAt: heartbeat },
      { ...running, title: "b-exhausted", attempts: 3, maxAttempts: 3, workerHeartbeatAt: heartbeat },
      // Never heartbeated: its start is the last sign of life.
      { ...running, title: "c-silent", attempts: 1, maxAttempts: 3 },
      // A current claim keeps its live lease.
      { ...running, title: "d-leased", attempts: 1, maxAttempts: 3, workerHeartbeatAt: new Date(), leaseExpiresAt: new Date(Date.now() + 600_000) },
    ] });
    const leasedBefore = (await rows()).find(row => row.title === "d-leased")!.leaseExpiresAt;

    await migrate();
    const migrated = await rows();
    expect(migrated.map(row => [row.title, row.leaseExpiresAt])).toEqual([
      ["a-retryable", heartbeat], ["b-exhausted", heartbeat], ["c-silent", started], ["d-leased", leasedBefore],
    ]);
    await migrate();
    expect(await rows()).toEqual(migrated);

    await recoverStaleRunningJobs({ staleBefore: new Date() });
    expect((await rows()).map(row => [row.title, row.status, row.leaseExpiresAt])).toEqual([
      ["a-retryable", "PENDING", null], ["b-exhausted", "FAILED", null], ["c-silent", "PENDING", null], ["d-leased", "RUNNING", leasedBefore],
    ]);
  });
});
