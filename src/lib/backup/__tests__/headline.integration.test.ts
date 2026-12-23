// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { getBackupHeadline } from "../headline";

/**
 * The line at the top of the backups page: the newest successful backup and its copy outside, a failure since, a
 * schedule whose occurrence passed without a backup, and the newest restore rehearsal. Each case is one customer.
 * Real PostgreSQL.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("the backup headline", () => {
  const prefix = `headline-${randomUUID()}`;
  const now = new Date("2026-12-23T10:00:00Z");
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const team = (name: string) => `${prefix}-${name}`;
  const session = (name: string) => ({ userId: `${prefix}-reader`, roles: [] as never[], currentTeamId: team(name) });
  const teams = ["none", "failed-only", "fresh", "failed-since", "ran", "under-way", "overdue", "offsite"];
  let counter = 0;
  const record = (name: string, data: Record<string, unknown>) => prisma.backupRecord.create({ data: {
    id: `${prefix}-r${counter += 1}`, type: "FULL", filePath: `backups/${prefix}-${counter}.tar.gz`, status: "COMPLETED", fileSize: "48234567",
    teamId: team(name), ...data,
  } });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    for (const name of teams) await prisma.team.create({ data: { id: team(name), slug: team(name), name: team(name) } });
    await record("failed-only", { status: "FAILED", createdAt: ago(30), errorMessage: "pg_dump not found" });

    const fresh = await record("fresh", { createdAt: ago(65), completedAt: ago(60), offsiteUploadedAt: ago(50) });
    await record("fresh", { type: "DATABASE", createdAt: ago(200), completedAt: ago(190) });
    for (const [minutes, status] of [[300, "FAILED"], [40, "COMPLETED"]] as const) {
      await prisma.job.create({ data: {
        id: `${prefix}-drill-${minutes}`, type: "backup.drill", title: "drill", payload: { backupId: fresh.id }, status, teamId: team("fresh"),
        createdAt: ago(minutes), completedAt: ago(minutes - 2), result: { drillReport: { checks: [{ name: "sha256", status: "passed" }] } },
      } });
    }

    await record("failed-since", { status: "FAILED", createdAt: ago(500) });
    await record("failed-since", { createdAt: ago(400), completedAt: ago(390) });
    const since = await record("failed-since", { status: "FAILED", createdAt: ago(100), completedAt: ago(95) });
    expect(since.id).toBeTruthy();

    // A daily database schedule that ran an hour ago: the newest database backup is from the day before.
    const daily = { cronExpression: "0 9 * * *", backupType: "DATABASE", status: "ACTIVE" };
    await record("ran", { type: "DATABASE", createdAt: ago(25 * 60), completedAt: ago(25 * 60 - 5) });
    await prisma.backupSchedule.create({ data: { id: `${prefix}-s-ran`, name: "每日数据库", ...daily, lastRunAt: ago(60), nextRunAt: ago(-23 * 60), teamId: team("ran") } });
    // The same, but this run is still going.
    await record("under-way", { type: "DATABASE", createdAt: ago(25 * 60), completedAt: ago(25 * 60 - 5) });
    await prisma.backupSchedule.create({ data: { id: `${prefix}-s-way`, name: "每日数据库", ...daily, lastRunAt: ago(2), nextRunAt: ago(-24 * 60 + 2), teamId: team("under-way") } });
    await record("under-way", { type: "DATABASE", status: "RUNNING", createdAt: ago(2), scheduleId: `${prefix}-s-way` });
    // A schedule whose occurrence ten minutes ago was never queued.
    await record("overdue", { type: "DATABASE", createdAt: ago(24 * 60 + 15), completedAt: ago(24 * 60 + 5) });
    await prisma.backupSchedule.create({ data: { id: `${prefix}-s-late`, name: "夜间数据库", ...daily, lastRunAt: ago(24 * 60 + 10), nextRunAt: ago(10), teamId: team("overdue") } });

    await record("offsite", { createdAt: ago(30), completedAt: ago(20) });
  });

  afterAll(async () => {
    await prisma.job.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.backupRecord.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.backupSchedule.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.team.deleteMany({ where: { id: { in: teams.map(team) } } });
    await prisma.$disconnect();
  });

  it("says nothing succeeded yet, and what failed", async () => {
    expect(await getBackupHeadline(session("none"), false, now)).toEqual({ latest: null, failedSince: null, late: null, hostOverdue: null, drill: null });
    const failedOnly = await getBackupHeadline(session("failed-only"), false, now);
    expect(failedOnly.latest).toBeNull();
    expect(failedOnly.failedSince?.at).toEqual(ago(30));
  });

  it("names the newest successful backup, its copy outside and the newest rehearsal", async () => {
    const headline = await getBackupHeadline(session("fresh"), true, now);
    expect(headline.latest).toMatchObject({ type: "FULL", completedAt: ago(60), fileSize: "48234567", offsite: "uploaded" });
    expect(headline).toMatchObject({ failedSince: null, late: null });
    expect(headline.drill).toMatchObject({ id: `${prefix}-drill-40`, status: "COMPLETED", backupId: headline.latest!.id });
  });

  it("tells a platform administrator of the host's own backup when it is the newer one, and nobody else", async () => {
    const host = async () => ({ completedAt: ago(10), fileSize: "3757259491", uploaded: false, overdue: false });
    const admin = { ...session("fresh"), roles: ["admin" as const] as never[] };
    expect((await getBackupHeadline(admin, true, now, host)).latest).toEqual({ id: null, type: "FULL", completedAt: ago(10), fileSize: "3757259491", offsite: null });
    expect((await getBackupHeadline(session("fresh"), true, now, host)).latest?.completedAt).toEqual(ago(60));
    const older = async () => ({ completedAt: ago(3 * 24 * 60), fileSize: "1", uploaded: true, overdue: true });
    expect(await getBackupHeadline(admin, true, now, older)).toMatchObject({ latest: { completedAt: ago(60) }, hostOverdue: ago(3 * 24 * 60) });
  });

  it("says a backup that failed after the newest success, not one before it", async () => {
    const headline = await getBackupHeadline(session("failed-since"), false, now);
    expect(headline.latest?.completedAt).toEqual(ago(390));
    expect(headline.failedSince?.at).toEqual(ago(95));
  });

  it("says a schedule's occurrence passed without a backup of its type, unless that run is still going", async () => {
    expect((await getBackupHeadline(session("ran"), false, now)).late).toEqual({ schedule: "每日数据库", dueAt: ago(60) });
    expect((await getBackupHeadline(session("under-way"), false, now)).late).toBeNull();
    expect((await getBackupHeadline(session("overdue"), false, now)).late).toEqual({ schedule: "夜间数据库", dueAt: ago(10) });
  });

  it("says where the copy outside stands only where one is set up", async () => {
    expect((await getBackupHeadline(session("offsite"), true, now)).latest?.offsite).toBe("pending");
    expect((await getBackupHeadline(session("offsite"), false, now)).latest?.offsite).toBeNull();
    await prisma.backupRecord.updateMany({ where: { teamId: team("offsite") }, data: { errorMessage: "[offsite-upload] AccessDenied" } });
    expect((await getBackupHeadline(session("offsite"), true, now)).latest?.offsite).toBe("failed");
  });
});
