// @vitest-environment node
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { enqueueJob } from "@/lib/job/service";
import { BACKUP_RETENTION_JOB_TYPE, runBackupJobWorkerOnce } from "../job-worker";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * A schedule's retention ran over every backup of its customer: a daily
 * schedule keeping 1 day deleted a monthly schedule's 5-day-old archive.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("platform backup retention scope (PostgreSQL)", () => {
  const prefix = `pbr-${randomUUID().slice(0, 8)}`;
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  const projectRoot = path.join(os.tmpdir(), prefix);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "Admin" }, update: {} });
    await prisma.user.create({ data: {
      id: prefix, username: prefix, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false,
      roles: { create: { roleId: admin.id } },
    } });
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    const schedule = (id: string, retentionDays: number) => ({ id: `${prefix}-${id}`, name: id, cronExpression: "0 3 * * *", backupType: "FULL", retentionDays, teamId: prefix });
    await prisma.backupSchedule.createMany({ data: [schedule("daily", 1), schedule("monthly", 30)] });
    const record = (id: string, completedAt: Date, scheduleId: string | null) => ({
      id: `${prefix}-${id}`, type: "FULL", status: "COMPLETED", filePath: `backups/${prefix}-${id}.tar.gz`, offsiteKey: `${prefix}-parked`, teamId: prefix, scheduleId, createdAt: completedAt, completedAt,
    });
    await prisma.backupRecord.createMany({
      data: [
        record("monthly-5d", daysAgo(5), `${prefix}-monthly`),
        record("daily-2d", daysAgo(2), `${prefix}-daily`),
        record("daily-a", new Date(), `${prefix}-daily`),
        record("daily-b", new Date(), `${prefix}-daily`),
        record("daily-c", new Date(), `${prefix}-daily`),
        ...[1, 2, 3, 40].map(day => ({ ...record(`manual-${day}`, daysAgo(day), null), type: "FILES" })),
      ],
    });
  });

  it("prunes only the backups of the schedule that ran", async () => {
    // The retention job a finished daily backup queues.
    await enqueueJob({
      type: BACKUP_RETENTION_JOB_TYPE,
      title: "Backup retention (1d)",
      payload: { olderThanDays: 1, teamId: prefix, projectRoot, scheduleId: `${prefix}-daily` },
      teamId: prefix,
      createdBy: prefix, maxAttempts: 1,
    });
    await expect(runBackupJobWorkerOnce()).resolves.toBe(true);
    const left = (await prisma.backupRecord.findMany({ where: { teamId: prefix }, select: { id: true } })).map((row) => row.id.slice(prefix.length + 1)).sort();
    expect(left).toEqual(["daily-a", "daily-b", "daily-c", "manual-1", "manual-2", "manual-3", "manual-40", "monthly-5d"]);
  });

  it("counts platform backups and failures alongside a selected customer across pages, excluding other customers", async () => {
    const { listBackupRecords } = await import("../service-crud");
    const selected = { userId: prefix, currentTeamId: prefix, roles: ["admin" as const] };
    const before = await listBackupRecords(selected);
    const ids = ["platform", "failure", "other"].map(suffix => `${prefix}-${suffix}`);
    const otherTeam = prefix + "-other";
    await prisma.team.create({ data: { id: otherTeam, name: otherTeam, slug: otherTeam } });
    try {
      await prisma.backupRecord.createMany({ data: ids.map((id, index) => ({
        id, type: "DATABASE", teamId: index === 2 ? otherTeam : null, fileSize: "42", filePath: "backups/" + id,
        status: index === 1 ? "FAILED" : "COMPLETED", errorMessage: index === 1 ? "Permission denied" : "[offsite-upload] AccessDenied",
      })) });
      const { policySummary: summary } = await listBackupRecords(selected, 1);
      expect(summary.totalRecords).toBe(before.length + 2);
      expect(summary.completedRecords).toBe(before.policySummary.completedRecords + 1);
      expect(summary.byType.DATABASE.sizeBytes).toBe(Number(before.policySummary.byType.DATABASE.sizeBytes) + 42);
      expect(summary.failedRecords).toBe(before.policySummary.failedRecords + 2);
      expect(summary.failureSummary).toContainEqual(expect.objectContaining({ category: "offsite", count: 1, latestRecordPath: "backups/" + ids[0] }));
      expect(summary.failureSummary).toContainEqual(expect.objectContaining({ category: "permission", latestRecordPath: "backups/" + ids[1] }));
      const all = await listBackupRecords({ ...selected, currentTeamId: null });
      expect(all.policySummary.totalRecords).toBe(all.length);
      expect(all.map(row => row.id)).toContain(ids[2]);
    } finally {
      await prisma.backupRecord.deleteMany({ where: { id: { in: ids } } });
      await prisma.team.delete({ where: { id: otherTeam } });
    }
  });

  it("distinguishes a probe, an upload receipt and a verified copy for the current target", async () => {
    const { offsiteHistory, offsiteTestTarget, recordOffsiteTest, platformOffsiteDestination } = await import("../service");
    const { PLATFORM_RECEIPT_PREFIX } = await import("@/lib/settings/internal-keys");
    const { parseConfigFromMap } = await import("@/lib/settings/offsite-schema");
    const config = parseConfigFromMap({ "offsite.endpoint": "https://example.invalid", "offsite.bucket": prefix, "offsite.pathPrefix": prefix });
    const key = PLATFORM_RECEIPT_PREFIX + prefix;
    const target = offsiteTestTarget(config);
    try {
      await recordOffsiteTest(prefix, target, { kind: "s3_error", problem: "dns" });
      const receipt = { destination: platformOffsiteDestination(config), key: prefix + "/backup", type: "FULL", uploadedAt: new Date(), etag: "tag", versionId: "v1" };
      await prisma.setting.create({ data: { key, value: JSON.stringify(receipt) } });
      expect(await offsiteHistory(config)).toMatchObject({ lastTest: { kind: "s3_error", problem: "dns" }, verifiedAt: null });
      await prisma.setting.update({ where: { key }, data: { value: JSON.stringify({ ...receipt, verifiedAt: receipt.uploadedAt }) } });
      expect((await offsiteHistory(config)).verifiedAt).toEqual(receipt.uploadedAt);
      expect(await offsiteHistory({ ...config, bucket: "other" })).toMatchObject({ lastTest: null, verifiedAt: null });
      expect(await offsiteHistory({ ...config, pathPrefix: "other/" })).toMatchObject({ lastTest: null, verifiedAt: null });
    } finally {
      await prisma.setting.deleteMany({ where: { key } });
      await prisma.auditLog.deleteMany({ where: { actorId: prefix, action: "backup.offsite.test" } });
    }
  });

  it("projects only matching platform and server receipts over complete days including gaps", async () => {
    const { offsiteUsage } = await import("../offsite-usage");
    const { offsiteDestination } = await import("@/lib/offsite");
    const { platformOffsiteDestination } = await import("../service-types");
    const { PLATFORM_RECEIPT_PREFIX } = await import("@/lib/settings/internal-keys");
    const { parseConfigFromMap } = await import("@/lib/settings/offsite-schema");
    const config = parseConfigFromMap({ "offsite.endpoint": "https://example.invalid", "offsite.bucket": prefix, "offsite.pathPrefix": prefix, "offsite.retentionDays": "30" });
    const selected = { userId: prefix, currentTeamId: prefix, roles: ["admin" as const] };
    const id = prefix + "-usage";
    const key = PLATFORM_RECEIPT_PREFIX + id;
    const now = new Date("2026-04-30T10:00:00Z");
    const uploadedAt = new Date("2026-04-27T10:00:00Z");
    const receipt = { destination: platformOffsiteDestination(config), key: prefix + "/backup", type: "FULL", uploadedAt, versionId: "v1" };
    try {
      await prisma.server.createMany({ data: [prefix, null].map((teamId, i) => ({ id: id + i, name: id + i, host: "vps.test", username: "root", teamId })) });
      await prisma.setting.create({ data: { key, value: JSON.stringify(receipt) } });
      await prisma.backupRecord.create({ data: { id, type: "FULL", status: "COMPLETED", filePath: "backups/" + id,
        offsiteKey: receipt.key, offsiteSize: "100", offsiteUploadedAt: uploadedAt } });
      expect(await offsiteUsage(selected, config, now)).toMatchObject({ copies: 1, bytes: "100", projectedBytes: null });
      await prisma.vpsBackupRecord.createMany({ data: [1, 0, 5, 6].map((day, i) => ({
        serverId: id + Number(i === 2), backupType: "full", status: "COMPLETED",
        offsiteKey: (i === 3 ? prefix + "-old" : prefix) + "/vps-" + day, offsiteSize: "200",
        offsiteDestination: offsiteDestination(config), offsiteUploadedAt: new Date(now.getTime() - day * 86_400_000),
      })) });
      expect(await offsiteUsage(selected, config, now)).toEqual({ copies: 3, bytes: "500", sampleDays: 3, projectedBytes: "3000" });
      expect(await offsiteUsage(selected, { ...config, bucket: "other" }, now)).toEqual({ copies: 0, bytes: "0", sampleDays: 0, projectedBytes: null });
    } finally {
      await prisma.setting.deleteMany({ where: { key } });
      await prisma.backupRecord.deleteMany({ where: { id } });
      await prisma.server.deleteMany({ where: { id: { in: [id + "0", id + "1"] } } });
    }
  });

  it("aggregates more than 500 records across pages, separates inventory, and matches manual cleanup", async () => {
    const { getBackupPolicySummary } = await import("../policy-summary");
    const { pruneOldBackupRecordsNow } = await import("../service-runtime");
    const teamId = prefix + "-summary";
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    try {
      const rows = Array.from({ length: 506 }, (_, i) => ({ id: teamId + i, type: "DATABASE", teamId,
        status: "COMPLETED", filePath: "backups/" + teamId + i, offsiteKey: `${prefix}-parked`, createdAt: daysAgo(i < 501 ? 1 : 40), fileSize: "7" }));
      await prisma.backupRecord.createMany({ data: rows });
      const admin = { userId: prefix, roles: ["admin" as const], currentTeamId: teamId };
      // The pages and their summary are read as the customer's own member sees them: an administrator's view adds
      // the platform's records, which other files running beside this one create and remove.
      const member = { userId: prefix, roles: [], currentTeamId: teamId };
      const { listBackupSchedules } = await import("../schedule-service");
      await prisma.backupSchedule.createMany({ data: Array.from({ length: 201 }, (_, i) => ({
        id: teamId + i, teamId, name: "nightly", cronExpression: "0 3 * * *", backupType: "DATABASE", status: "PAUSED",
      })) });
      const schedules = await listBackupSchedules("all", admin);
      expect(schedules.filter(row => row.teamId === teamId)).toHaveLength(201);
      const { listBackupRecords, listCompletedBackupOptions } = await import("../service-crud");
      const { summarizeBackupPolicy } = await import("../service-policy");
      const page = await listBackupRecords(member);
      expect(page).toHaveLength(500);
      const older = await listBackupRecords(member, 20, 500);
      expect(new Set([...page, ...older].map(row => row.id)).size).toBe(506);
      const last = await listCompletedBackupOptions(member, page.at(-1)?.id);
      expect(last.backups.map(row => row.id)).toEqual(older.map(row => row.id));
      expect(last.nextCursor).toBeNull();
      const scoped = summarizeBackupPolicy(page);
      expect(scoped).toMatchObject({ totalRecords: 506, eligibleRecords: 5, totalCompletedSizeBytes: 3542, eligibleSizeBytes: 35, inventoryTotalRecords: 506 });
      const platform = await getBackupPolicySummary({ ...admin, currentTeamId: null });
      expect(platform.inventoryTotalRecords).toBeGreaterThanOrEqual(platform.totalRecords + 506);
      const actual = await pruneOldBackupRecordsNow({ teamId, projectRoot });
      expect(actual.deletedRecords).toBe(page.policySummary.eligibleRecords);
      await prisma.backupRecord.createMany({ data: [1, 2].map((day) => ({
        type: "DATABASE", teamId, status: "FAILED", filePath: "failed-" + day,
        errorMessage: "Permission denied " + day, createdAt: daysAgo(day),
      })) });
      expect((await getBackupPolicySummary(admin)).failureSummary).toEqual([
        { category: "permission", count: 2, latestMessage: "Permission denied 1", latestRecordPath: "failed-1" },
      ]);
    } finally {
      await prisma.backupRecord.deleteMany({ where: { teamId } });
      await prisma.backupSchedule.deleteMany({ where: { teamId } });
      await prisma.team.delete({ where: { id: teamId } });
    }
  });
});
