// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getBackupSetup } from "../setup";
import { backupRecordPage } from "../service-crud";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("backup setup on the dashboard", () => {
  const prefix = randomUUID();
  const primary = `${prefix}-primary`;
  const other = `${prefix}-other`;
  const archived = `${prefix}-archived`;
  const account = { userId: prefix, currentTeamId: primary, roles: ["admin" as const] };
  const time = (minute: number) => new Date(Date.UTC(2026, 11, 25, 12, minute));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    for (const id of [primary, other, archived]) {
      await prisma.team.create({ data: { id, slug: id, name: id, deletedAt: id === archived ? time(0) : null } });
    }
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "Admin" }, update: {} });
    await prisma.user.create({ data: {
      id: prefix, username: prefix, passwordHash: "test", status: "ACTIVE", mustChangePassword: false,
      roles: { create: { roleId: admin.id } },
    } });
  });

  it("locates the visible page using the same time and ID tie-break as the record list", async () => {
    const teamId = randomUUID();
    await prisma.team.create({ data: { id: teamId, slug: teamId, name: teamId } });
    const session = { ...account, currentTeamId: teamId, roles: [] };
    const record = { teamId, type: "FILES", filePath: "fixture", createdAt: time(0), status: "COMPLETED" };
    await prisma.backupRecord.createMany({ data: [
      ...["a", "b", "c", "d"].map(id => ({ ...record, id: teamId + id })),
      { ...record, id: teamId + "other", teamId: other, createdAt: time(-1) },
    ] });
    expect(await backupRecordPage(session, teamId + "b", 2)).toBe(2);
    expect(await backupRecordPage(session, teamId + "c", 2)).toBe(1);
    expect(await backupRecordPage(session, teamId + "other", 2)).toBe(1);
  });

  it("requires a live schedule owner and an enabled, visible server for a VPS schedule", async () => {
    const schedule = { name: prefix, backupType: "FULL", cronExpression: "0 3 * * *", createdById: prefix };
    await prisma.backupSchedule.createMany({ data: [
      { ...schedule, teamId: archived },
      { ...schedule, teamId: primary, createdById: null },
      { ...schedule, teamId: primary, status: "PAUSED" },
    ] });
    const server = await prisma.server.create({ data: {
      name: prefix, host: "fixture.invalid", username: "fixture", enabled: false, teamId: primary,
    } });
    const vps = await prisma.vpsBackupSchedule.create({ data: {
      ...schedule, serverId: server.id, paths: [], backupType: "nginx-config",
    } });
    expect((await getBackupSetup(account)).activeSchedule).toBe(false);
    const allCustomers = { ...account, currentTeamId: null };
    await prisma.server.update({ where: { id: server.id }, data: { enabled: true, teamId: archived } });
    expect((await getBackupSetup(allCustomers)).activeSchedule).toBe(false);
    await prisma.server.update({ where: { id: server.id }, data: { teamId: primary } });
    expect((await getBackupSetup(allCustomers)).activeSchedule).toBe(true);
    expect((await getBackupSetup(account)).activeSchedule).toBe(true);
    expect((await getBackupSetup({ ...account, currentTeamId: other })).activeSchedule).toBe(false);
    await prisma.vpsBackupSchedule.update({ where: { id: vps.id }, data: { status: "PAUSED" } });
    expect((await getBackupSetup(account)).activeSchedule).toBe(false);
    await prisma.backupSchedule.create({ data: { ...schedule, teamId: other } });
    expect((await getBackupSetup(account)).activeSchedule).toBe(true);
  });

  it("follows the latest visible rehearsal, including a platform record across customer selections", async () => {
    const record = { type: "FULL", filePath: "backups/example.tar.gz", status: "COMPLETED", checksumSha256: "a".repeat(64) };
    await prisma.backupRecord.createMany({ data: [
      { ...record, teamId: other }, { ...record, teamId: archived },
      { ...record, teamId: primary, type: "FILES" }, { ...record, teamId: primary, checksumSha256: null },
      { ...record, teamId: primary, status: "FAILED", createdAt: time(0) },
    ] });
    expect(await getBackupSetup(account)).toMatchObject({ backupId: null, failedBackupId: expect.any(String), drill: null });
    const backup = await prisma.backupRecord.create({ data: {
      ...record, teamId: null, createdAt: time(1), completedAt: time(2),
    } });
    const job = { type: "backup.drill", title: "drill", payload: { backupId: backup.id }, status: "COMPLETED" as const };
    const checked = { name: "sha256", status: "passed" };
    const imported = { name: "isolated-import", status: "passed" };
    const report = (...checks: { name: string; status: string }[]) => ({ drillReport: { checks } });
    await prisma.job.create({ data: { ...job, createdAt: time(3), result: report(checked) } });
    expect(await getBackupSetup(account)).toMatchObject({ backupId: backup.id, failedBackupId: null, drill: { outcome: "checked" } });
    const actual = await prisma.job.create({ data: { ...job, createdAt: time(4), result: report(checked, imported) } });
    await prisma.job.createMany({ data: [
      { ...job, createdAt: time(5), teamId: primary, status: "FAILED" },
      { ...job, createdAt: time(6), payload: { backupId: "missing" }, status: "FAILED" },
    ] });
    expect((await getBackupSetup(account)).drill).toEqual({ id: actual.id, outcome: "isolated" });
    await prisma.job.create({ data: { ...job, createdAt: time(7), result: report(imported, { name: "business-data", status: "failed" }) } });
    expect((await getBackupSetup(account)).drill?.outcome).toBe("failed");
    await prisma.job.create({ data: { ...job, createdAt: time(8) } });
    expect((await getBackupSetup(account)).drill?.outcome).toBe("missing");
    const failed = await prisma.backupRecord.create({ data: {
      ...record, teamId: primary, status: "FAILED", createdAt: time(-10), completedAt: time(9),
    } });
    expect((await getBackupSetup(account)).failedBackupId).toBe(failed.id);
    await prisma.backupRecord.update({ where: { id: failed.id }, data: { status: "PENDING" } });
    expect(await getBackupSetup(account)).toMatchObject({ failedBackupId: null, backupRunning: true });
  });
});
