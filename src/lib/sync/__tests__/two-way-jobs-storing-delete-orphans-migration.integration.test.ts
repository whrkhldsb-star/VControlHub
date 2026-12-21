// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222030800_two_way_sync_jobs_storing_delete_orphans";

/** Two-way jobs never delete; releases before 2026-12-10 still stored the choice on them, which the migration clears. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("two-way sync jobs storing deleteOrphans", () => {
  const id = "w5c-sync-" + randomUUID();
  // The statement runs over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { sync_jobs: `"sourceServerId" = '${id}'` });
  const stored = async () => Object.fromEntries((await prisma.syncJob.findMany({ where: { sourceServerId: id }, orderBy: { name: "asc" } }))
    .map(row => [row.name, [row.deleteOrphans, row.updatedAt.toISOString()]]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id, name: id, host: `${id}.invalid`, username: "fixture" } });
  });
  afterAll(async () => {
    await prisma.syncJob.deleteMany({ where: { sourceServerId: id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("clear the stored choice on two-way jobs only", async () => {
    const job = (name: string, syncType: string, deleteOrphans: boolean) => ({
      name, syncType, deleteOrphans, sourceServerId: id, targetServerId: id, sourcePath: "/srv/a", targetPath: "/srv/b",
    });
    await prisma.syncJob.createMany({ data: [
      job("a-two-way", "BIDIRECTIONAL", true),
      job("b-two-way-lower-case", "bidirectional", true),
      job("c-mirror", "MIRROR", true),
      job("d-two-way-clean", "BIDIRECTIONAL", false),
    ] });
    const before = await stored();

    await migrate();
    const migrated = await stored();
    expect(Object.fromEntries(Object.entries(migrated).map(([name, [deletes]]) => [name, deletes]))).toEqual({
      "a-two-way": false, "b-two-way-lower-case": false, "c-mirror": true, "d-two-way-clean": false,
    });
    // The job's revision is left alone: a run's claim and a mirror consent are bound to it.
    expect(Object.fromEntries(Object.entries(migrated).map(([name, [, updatedAt]]) => [name, updatedAt])))
      .toEqual(Object.fromEntries(Object.entries(before).map(([name, [, updatedAt]]) => [name, updatedAt])));
    await migrate();
    expect(await stored()).toEqual(migrated);
  });
});
