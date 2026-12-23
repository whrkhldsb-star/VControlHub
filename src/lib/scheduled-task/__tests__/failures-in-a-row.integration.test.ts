// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { reconcileScheduledTaskRuns } from "../service";
import { dispatchDueScheduledTasks } from "../worker";

const MINUTE = 60_000;

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a scheduled task that cannot do its work (PostgreSQL)", () => {
  const prefix = `sched-fail-${randomUUID().slice(0, 8)}`;
  const reviewer = `${prefix}-reviewer`;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "unused" } });
    await prisma.user.create({ data: { id: reviewer, username: reviewer, passwordHash: "unused", roles: { create: { role: { connectOrCreate: { where: { key: "admin" }, create: { key: "admin", name: "admin" } } } } } } });
  });
  afterAll(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: [prefix, reviewer] } } });
    await prisma.scheduledTask.deleteMany({ where: { name: { startsWith: prefix } } });
    await prisma.commandRequest.deleteMany({ where: { requesterId: prefix } });
    await prisma.user.deleteMany({ where: { id: { in: [prefix, reviewer] } } });
    await prisma.$disconnect();
  });

  const create = (name: string, data: Record<string, unknown> = {}) => prisma.scheduledTask.create({
    data: { name: `${prefix}-${name}`, cronExpression: "0 3 * * *", command: "uptime", serverIds: [`${prefix}-gone`], createdById: prefix, status: "ACTIVE", nextRunAt: new Date(Date.now() - MINUTE), ...data },
  });
  const read = (id: string) => prisma.scheduledTask.findUniqueOrThrow({ where: { id } });
  const notices = (userId: string, name: string) => prisma.notification.findMany({ where: { userId, title: { contains: `${prefix}-${name}` } }, select: { messageCode: true, messageParams: true } });
  /** The next occurrence comes due. */
  const dueAgain = (id: string) => prisma.scheduledTask.update({ where: { id }, data: { nextRunAt: new Date(Date.now() - MINUTE) } });

  it("tells its creator at the second failure in a row and at the fourth, also when no command ever existed", async () => {
    const task = await create("nightly");
    for (let run = 1; run <= 5; run += 1) {
      await dueAgain(task.id);
      await dispatchDueScheduledTasks("test");
      expect(await read(task.id)).toMatchObject({ consecutiveFailures: run, status: "ACTIVE" });
    }
    await expect.poll(() => notices(prefix, "nightly")).toEqual([2, 4].map((count) => ({ messageCode: "taskConsecutiveFailed", messageParams: expect.objectContaining({ count }) })));

    const request = await prisma.commandRequest.create({ data: { title: prefix, command: "uptime", initiatedByType: "USER", origin: "SCHEDULED_TASK", requesterId: prefix, status: "COMPLETED" } });
    await prisma.scheduledTaskRun.create({ data: { scheduledTaskId: task.id, commandRequestId: request.id } });
    await reconcileScheduledTaskRuns(10);
    expect(await read(task.id)).toMatchObject({ consecutiveFailures: 0 });
  });

  it("does not count a run that somebody refused", async () => {
    const task = await create("refused", { nextRunAt: new Date(Date.now() + 60 * MINUTE), consecutiveFailures: 1 });
    const request = await prisma.commandRequest.create({ data: { title: prefix, command: "uptime", initiatedByType: "USER", origin: "SCHEDULED_TASK", requesterId: prefix, status: "REJECTED" } });
    await prisma.scheduledTaskRun.create({ data: { scheduledTaskId: task.id, commandRequestId: request.id } });
    await reconcileScheduledTaskRuns(10);
    expect(await read(task.id)).toMatchObject({ consecutiveFailures: 1, lastResult: expect.stringContaining("REJECTED") });
  });

  it("tells whoever may release commands when its creator's account is closed", async () => {
    await prisma.user.update({ where: { id: prefix }, data: { status: "DISABLED" } });
    try {
      const task = await create("orphan", { consecutiveFailures: 1 });
      await dispatchDueScheduledTasks("test");
      expect(await read(task.id)).toMatchObject({ consecutiveFailures: 2 });
      await expect.poll(() => notices(reviewer, "orphan")).toHaveLength(1);
      expect(await notices(prefix, "orphan")).toEqual([]);
    } finally {
      await prisma.user.update({ where: { id: prefix }, data: { status: "ACTIVE" } });
    }
  });

  it("does not make up at noon for the run of three o'clock, and says so", async () => {
    const task = await create("missed", { nextRunAt: new Date(Date.now() - 9 * 60 * MINUTE), lastRunAt: null });
    const once = await create("missed-once", { scheduleType: "ONCE", nextRunAt: new Date(Date.now() - 9 * 60 * MINUTE) });
    const often = await create("missed-often", { cronExpression: "*/5 * * * *", nextRunAt: new Date(Date.now() - 9 * 60 * MINUTE) });
    expect(await dispatchDueScheduledTasks("test")).toEqual({ dispatched: 0 });
    const after = await read(task.id);
    expect(after).toMatchObject({ status: "ACTIVE", consecutiveFailures: 0, runCount: 0, lastRunAt: null });
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await read(once.id)).toMatchObject({ status: "DISABLED", nextRunAt: null });
    await expect.poll(() => notices(prefix, "missed-once")).toEqual([{ messageCode: "taskMissed", messageParams: expect.objectContaining({ time: expect.stringMatching(/\d/) }) }]);
    // Its next run is minutes away: nothing anybody has to hear of.
    expect((await read(often.id)).nextRunAt!.getTime() - Date.now()).toBeLessThanOrEqual(5 * MINUTE);
    expect(await notices(prefix, "missed-often")).toEqual([]);
  });

  it("tells at once of a one-time task that could not run: there is no second", async () => {
    const task = await create("once", { scheduleType: "ONCE" });
    await dispatchDueScheduledTasks("test");
    expect(await read(task.id)).toMatchObject({ status: "DISABLED", consecutiveFailures: 1 });
    await expect.poll(() => notices(prefix, "once")).toEqual([expect.objectContaining({ messageCode: "taskFailedOnce" })]);
  });
});
