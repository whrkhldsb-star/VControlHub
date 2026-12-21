// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { t } from "@/lib/i18n/service-translations";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222020600_backup_restore_jobs_of_earlier_releases";

/**
 * Restore runs offline only; installations of earlier releases could still hold a queued "backup.restore" job, which
 * the backup worker failed when it claimed it. The migration fails them with the same reason, so the worker no longer
 * takes the type.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("backup restore jobs of earlier releases (PostgreSQL)", () => {
  const id = `w5b-restore-${randomUUID()}`;
  const job = (name: string, type: string, status: "PENDING" | "RUNNING" | "FAILED", extra: Record<string, unknown> = {}) => ({
    id: `${id}-${name}`, type, title: name, status, payload: { backupId: id, confirm: "RESTORE", component: "all" }, ...extra,
  });
  const read = (name: string) => prisma.job.findUniqueOrThrow({ where: { id: `${id}-${name}` } });
  const migrate = () => applyMigrationSql(MIGRATION, { jobs: `"id" LIKE '${id}-%'` });

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.job.deleteMany({ where: { id: { startsWith: `${id}-` } } });
    await prisma.$disconnect();
  });

  it("fails the queued and running ones with the offline-restore reason and leaves everything else", async () => {
    const lease = new Date(Date.now() + 60_000);
    await prisma.job.createMany({ data: [
      job("queued", "backup.restore", "PENDING"),
      job("running", "backup.restore", "RUNNING", { workerId: "worker-a", workerHeartbeatAt: new Date(), leaseExpiresAt: lease, attempts: 1 }),
      job("failed", "backup.restore", "FAILED", { errorMessage: "already failed" }),
      job("create", "backup.create", "PENDING"),
    ] });
    const before = { failed: await read("failed"), create: await read("create") };

    await migrate();

    for (const name of ["queued", "running"]) {
      const row = await read(name);
      expect(row).toMatchObject({ status: "FAILED", workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null });
      expect(row.completedAt).toBeInstanceOf(Date);
      expect(localizeStoredText(row.errorMessage, "en")).toBe(t("backend.backup.offlineRestoreRequired", "en"));
      expect(localizeStoredText(row.errorMessage, "zh")).toBe(t("backend.backup.offlineRestoreRequired", "zh"));
    }
    expect(await read("failed")).toEqual(before.failed);
    expect(await read("create")).toEqual(before.create);

    const failed = await read("queued");
    await migrate();
    expect(await read("queued")).toEqual(failed);
  });
});
