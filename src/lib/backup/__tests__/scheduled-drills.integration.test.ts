// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { createBackupSchedule, dispatchDueSchedule, updateBackupSchedule } from "../schedule-service";
import { updateBackupRecordStatus } from "../service-crud";
import { enqueueBackupDrill } from "../manual-jobs";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("automatic backup drills", () => {
  const userId = randomUUID();
  beforeAll(async () => {
    assertDisposableTestDatabase();
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "Admin" }, update: {} });
    await prisma.user.create({ data: {
      id: userId, username: userId, passwordHash: "fixture", status: "ACTIVE", mustChangePassword: false,
      roles: { create: { roleId: admin.id } },
    } });
  });

  async function startBackup() {
    const { id, drillAfterBackup } = await createBackupSchedule({
      name: "Daily", backupType: "DATABASE", cronExpression: "0 1 * * *", createdById: userId,
    });
    expect(drillAfterBackup).toBe(false);
    await updateBackupSchedule(id, { drillAfterBackup: true });
    const due = await prisma.backupSchedule.update({ where: { id }, data: { nextRunAt: new Date(0) } });
    const run = await dispatchDueSchedule(due);
    const claim = { id: run!.jobId, workerId: userId, attempts: 1 };
    await prisma.job.update({ where: { id: claim.id }, data: {
      status: "RUNNING", workerId: userId, attempts: 1, leaseExpiresAt: new Date(Date.now() + 60_000),
    } });
    const backup = await prisma.backupRecord.update({ where: { id: run!.backupRecordId }, data: { status: "RUNNING" } });
    return {
      id, backupId: backup.id,
      finish: (status: "COMPLETED" | "FAILED") => updateBackupRecordStatus(backup.id, {
        status, completedAt: new Date(), checksumSha256: "a".repeat(64),
      }, { claim, filePath: backup.filePath }),
      drills: () => prisma.job.findMany({ where: { type: "backup.drill", payload: { path: ["backupId"], equals: backup.id } } }),
    };
  }

  it("publishes the rehearsal together with the archive and shares it with a manual request", async () => {
    const run = await startBackup();
    await run.finish("COMPLETED");
    const drills = await run.drills();
    expect(drills).toMatchObject([{
      createdBy: userId, teamId: null, status: "PENDING", payload: { scheduleId: run.id, backupId: run.backupId },
    }]);
    expect(await enqueueBackupDrill(run.backupId, {
      userId, username: userId, roles: ["admin"], mustChangePassword: false, currentTeamId: null,
    })).toMatchObject({ jobId: drills[0]!.id, deduped: true });
  });

  it.each(["disabled", "paused", "failed"])("does not publish a drill when %s", async (reason) => {
    const run = await startBackup();
    if (reason === "disabled") await updateBackupSchedule(run.id, { drillAfterBackup: false });
    if (reason === "paused") await updateBackupSchedule(run.id, { status: "PAUSED" });
    await run.finish(reason === "failed" ? "FAILED" : "COMPLETED");
    expect(await run.drills()).toEqual([]);
  });
});
