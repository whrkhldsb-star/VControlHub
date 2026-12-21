// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { KNOWN_JOB_TYPES, MAINTENANCE_PRUNE_COMPLETED_TYPES } from "../maintenance-job-types";

const MIGRATION = "20261222030100_quick_service_jobs_of_the_hyphenated_type";

/**
 * Releases before 2026-07-28 queued quick-service work as "quick-service.lifecycle". The migration gives such rows
 * the type the worker runs, cancels one still queued instead of letting the worker run it now, and redacts install
 * secrets the way every terminal quick-service transition does; maintenance then knows only the current type.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("quick-service jobs of the hyphenated type", () => {
  const title = "w5c-hyphen-" + randomUUID();
  // The statements run over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { jobs: `"title" = '${title}'` });
  const rows = () => prisma.job.findMany({ where: { title }, orderBy: { createdAt: "asc" } });
  const install = {
    slug: "w5c-db", installNoticeCredentials: { password: "notice-secret" },
    template: { image: "postgres:16", initialPassword: "initial-secret",
      envJson: { POSTGRES_PASSWORD: "env-secret", API_KEY: "key-secret", NO_PROXY_BYPASS: "localhost", PUID: "1000", TZ: "UTC" } },
  };
  const redacted = {
    slug: "w5c-db",
    template: { image: "postgres:16", initialPassword: "[redacted]",
      envJson: { POSTGRES_PASSWORD: "[redacted]", API_KEY: "[redacted]", NO_PROXY_BYPASS: "localhost", PUID: "1000", TZ: "UTC" } },
  };

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.job.deleteMany({ where: { title } });
    await prisma.$disconnect();
  });

  it("take the current type, the queued one cancelled, and keep no install secret", async () => {
    const day = 24 * 3_600_000;
    const completedAt = new Date(Date.now() - 150 * day);
    await prisma.job.create({ data: { title, type: "quick-service.lifecycle", status: "COMPLETED", payload: install, completedAt, createdAt: new Date(Date.now() - 151 * day) } });
    await prisma.job.create({ data: { title, type: "quick-service.lifecycle", status: "PENDING", payload: install, createdAt: new Date(Date.now() - 150 * day) } });
    await prisma.job.create({ data: { title, type: "quick-service.lifecycle", status: "FAILED", payload: "not an object", createdAt: new Date(Date.now() - 149 * day) } });
    // Today's rows are left alone, secrets included: a queued install still needs them.
    await prisma.job.create({ data: { title, type: "quick_service.lifecycle", status: "PENDING", payload: install } });

    await migrate();
    const migrated = await rows();
    expect(migrated.map(row => [row.type, row.status])).toEqual([
      ["quick_service.lifecycle", "COMPLETED"], ["quick_service.lifecycle", "CANCELLED"],
      ["quick_service.lifecycle", "FAILED"], ["quick_service.lifecycle", "PENDING"],
    ]);
    const [completed, cancelled, failed, current] = migrated;
    expect(completed!.payload).toEqual(redacted);
    expect(completed!.completedAt).toEqual(completedAt);
    expect(cancelled!.payload).toEqual(redacted);
    expect(cancelled!.cancelledAt).toBeInstanceOf(Date);
    expect(cancelled!.errorMessage).toContain("no worker has run since 2026-07-28");
    expect(failed!.payload).toBe("not an object");
    expect(current!.payload).toEqual(install);

    await migrate();
    expect(await rows()).toEqual(migrated);
    expect(KNOWN_JOB_TYPES.has("quick-service.lifecycle")).toBe(false);
    expect(MAINTENANCE_PRUNE_COMPLETED_TYPES).not.toContain("quick-service.lifecycle");
  });
});
