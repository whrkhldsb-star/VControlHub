// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { findCompletedScanForJob, listAiOpsLogs, SCAN_LEASE_LOST } from "../service";

const MIGRATION = "20261222010800_ai_ops_scans_that_lost_their_lease";

/**
 * Releases before 2026-11-22 recorded a scan that lost its job lease as a completed warning. The migration records it
 * as the skipped scan it was, so it neither acknowledges its job nor counts as a recent completion.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("AI Ops scans recorded as completed after losing their lease (PostgreSQL)", () => {
  const prefix = "w5a-lease-" + randomUUID();
  const jobId = prefix + "-job";
  const fields = { jobId, triggerType: "scheduled", mode: "autonomous", completedAt: new Date() };
  const migrate = () => applyMigrationSql(MIGRATION, { ai_ops_logs: `id LIKE '${prefix}%'` });
  const statuses = async () => Object.fromEntries((await prisma.aiOpsLog.findMany({
    where: { id: { startsWith: prefix } }, select: { id: true, status: true },
  })).map((row) => [row.id.slice(prefix.length), row.status]));

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.aiOpsLog.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.$disconnect();
  });

  it("records them as skipped, so only a scan that completed acknowledges the job", async () => {
    await prisma.aiOpsLog.createMany({ data: [
      { ...fields, id: prefix + "-lost-warning", status: "warning", errorMessage: SCAN_LEASE_LOST },
      { ...fields, id: prefix + "-lost-ok", status: "ok", errorMessage: SCAN_LEASE_LOST },
      // A degraded provider is a completed warning with another diagnostic: it stays one.
      { ...fields, jobId: prefix + "-other", id: prefix + "-degraded", status: "warning", errorMessage: "AI provider unavailable" },
    ] });

    await migrate();

    expect(await statuses()).toEqual({ "-lost-warning": "skipped", "-lost-ok": "skipped", "-degraded": "warning" });
    expect(await findCompletedScanForJob(jobId)).toBeNull();
    expect((await findCompletedScanForJob(prefix + "-other"))?.id).toBe(prefix + "-degraded");
    const skipped = (await listAiOpsLogs({ status: "skipped", limit: 200 })).map((log) => log.id);
    expect(skipped).toEqual(expect.arrayContaining([prefix + "-lost-warning", prefix + "-lost-ok"]));
    await prisma.aiOpsLog.create({ data: { ...fields, id: prefix + "-valid", status: "warning" } });
    expect((await findCompletedScanForJob(jobId))?.id).toBe(prefix + "-valid");

    await migrate();
    expect(await statuses()).toEqual({ "-lost-warning": "skipped", "-lost-ok": "skipped", "-degraded": "warning", "-valid": "warning" });
  });
});
