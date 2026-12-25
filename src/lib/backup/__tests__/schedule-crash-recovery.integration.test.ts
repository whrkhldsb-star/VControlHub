// @vitest-environment node
import { decodeStructuredMessage } from "@/lib/i18n/structured-message";
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Crash windows of the two backup schedulers on a real PostgreSQL. A worker
 * that dies after claiming an occurrence must leave it due (not parked on a
 * far-future sentinel) and must not leave a half-created record/job behind; a
 * worker that finishes creates the record and job exactly once.
 *
 * The crash is injected in the job enqueue — the last write — and the caller's
 * own failure bookkeeping is suppressed, which is what a killed process looks
 * like: nothing after the injected point runs.
 */
const hooks = vi.hoisted(() => ({ crashOnEnqueue: false }));

vi.mock("@/lib/job/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/job/service")>();
  return {
    ...actual,
    enqueueJob: vi.fn(async (...args: Parameters<typeof actual.enqueueJob>) => {
      if (hooks.crashOnEnqueue) throw new Error("process killed (injected)");
      return actual.enqueueJob(...args);
    }),
  };
});

import { prisma } from "@/lib/db";
import { dispatchDueSchedule } from "../schedule-service";
import { dispatchDueVpsBackupSchedules } from "../vps-backup-schedule-service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("backup schedules survive a crash between claim and dispatch", () => {
  // Another file's dispatch would take this file's due schedule while its crash is being checked.
  const prefix = `sched-crash-${randomUUID()}`;
  const due = new Date(Date.now() - 60_000);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "Admin" }, update: {} });
    await prisma.user.create({ data: {
      id: prefix, username: prefix, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false,
      roles: { create: { roleId: admin.id } },
    } });
    await prisma.server.create({ data: { id: prefix, name: prefix, host: "192.0.2.10", username: "root", tags: [] } });
  });
  beforeEach(() => {
    hooks.crashOnEnqueue = false;
  });

  it("platform schedule: a crash before commit leaves the occurrence due and nothing created; the retry dispatches once", async () => {
    const schedule = await prisma.backupSchedule.create({
      data: { name: `${prefix}-platform`, cronExpression: "0 3 * * *", backupType: "DATABASE", status: "ACTIVE", nextRunAt: due, createdById: prefix },
    });
    hooks.crashOnEnqueue = true;
    await expect(dispatchDueSchedule(schedule)).rejects.toThrow("process killed");
    const afterCrash = await prisma.backupSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
    expect(afterCrash.nextRunAt?.getTime()).toBe(due.getTime());
    expect(await prisma.backupRecord.count({ where: { createdBy: prefix } })).toBe(0);

    hooks.crashOnEnqueue = false;
    const [first, second] = await Promise.all([dispatchDueSchedule(afterCrash), dispatchDueSchedule(afterCrash)]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await prisma.backupRecord.count({ where: { createdBy: prefix } })).toBe(1);
    expect(await prisma.job.count({ where: { createdBy: prefix, type: "backup.create" } })).toBe(1);
    const after = await prisma.backupSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(after.nextRunAt!.getTime() - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    expect(after.runCount).toBe(1);
  });

  it("VPS schedule: a crash before commit leaves the occurrence due (no 2099 sentinel) and nothing created", async () => {
    const schedule = await prisma.vpsBackupSchedule.create({
      data: { serverId: prefix, name: `${prefix}-vps`, cronExpression: "0 4 * * *", backupType: "files", paths: ["/etc"], status: "ACTIVE", nextRunAt: due },
    });
    hooks.crashOnEnqueue = true;
    // A killed process never reaches the caller's failure bookkeeping.
    // (Failure bookkeeping is a compare-and-set updateMany outside the rolled-back transaction.)
    const bookkeeping = vi.spyOn(prisma.vpsBackupSchedule, "updateMany").mockRejectedValueOnce(new Error("process killed (injected)"));
    await dispatchDueVpsBackupSchedules();
    bookkeeping.mockRestore();
    const afterCrash = await prisma.vpsBackupSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
    expect(afterCrash.nextRunAt?.getTime()).toBe(due.getTime());
    expect(await prisma.vpsBackupRecord.count({ where: { serverId: prefix } })).toBe(0);

    hooks.crashOnEnqueue = false;
    await Promise.all([dispatchDueVpsBackupSchedules(), dispatchDueVpsBackupSchedules()]);
    expect(await prisma.vpsBackupRecord.count({ where: { serverId: prefix } })).toBe(1);
    expect(await prisma.job.count({ where: { title: `VPS backup: ${prefix}-vps` } })).toBe(1);
    const linked = await prisma.vpsBackupRecord.findFirstOrThrow({ where: { serverId: prefix }, include: { job: true } });
    expect(linked.job).toMatchObject({ type: "vps-backup.create", payload: expect.objectContaining({ recordId: linked.id }) });
    const after = await prisma.vpsBackupSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(after.nextRunAt!.getFullYear()).toBeLessThan(2099);
    expect(after.runCount).toBe(1);
    expect(decodeStructuredMessage(after.lastResult!)?.code).toBe("backend.stored.vpsDispatched");
  });

  it("VPS schedule: an ordinary dispatch error keeps the run for a short retry and never overwrites another claim", async () => {
    // Its own server: the previous case left a pending backup on the shared one (overlap guard).
    await prisma.server.create({ data: { id: `${prefix}-retry`, name: `${prefix}-retry`, host: "192.0.2.11", username: "root", tags: [] } });
    const schedule = await prisma.vpsBackupSchedule.create({
      data: { serverId: `${prefix}-retry`, name: `${prefix}-vps-retry`, cronExpression: "0 4 * * *", backupType: "files", paths: ["/etc"], status: "ACTIVE", nextRunAt: due },
    });
    hooks.crashOnEnqueue = true;
    const before = Date.now();
    await dispatchDueVpsBackupSchedules();
    hooks.crashOnEnqueue = false;
    const retry = await prisma.vpsBackupSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
    expect(decodeStructuredMessage(retry.lastResult!)?.code).toBe("backend.stored.vpsDispatchFailed");
    // Due again within five minutes, not at the next cron time.
    expect(retry.nextRunAt!.getTime()).toBeGreaterThan(before);
    expect(retry.nextRunAt!.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    // Another worker that already moved the schedule on is not overwritten by a stale failure.
    const claimedElsewhere = new Date(Date.now() + 6 * 60 * 60_000);
    await prisma.vpsBackupSchedule.update({ where: { id: schedule.id }, data: { nextRunAt: claimedElsewhere, lastResult: "DISPATCHED" } });
    const { computeNextRun } = await import("../vps-backup-schedule-service");
    const stale = await prisma.vpsBackupSchedule.updateMany({
      where: { id: schedule.id, status: "ACTIVE", nextRunAt: retry.nextRunAt },
      data: { nextRunAt: computeNextRun("0 4 * * *"), lastResult: "DISPATCH_FAILED: stale" },
    });
    expect(stale.count).toBe(0);
    await prisma.server.delete({ where: { id: `${prefix}-retry` } });
  });
});
