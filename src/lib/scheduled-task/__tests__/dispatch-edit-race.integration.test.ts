// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A schedule edited while its occurrence is being dispatched keeps the edit.
 * The dispatch record used to overwrite it: a ONCE task moved to next hour
 * between "command created" and "dispatch recorded" ended up DISABLED with
 * no next run, so the run the user had just scheduled never happened.
 */
const { authorize, createCommandRequest } = vi.hoisted(() => ({
  authorize: vi.fn(async () => ({ ok: true })), createCommandRequest: vi.fn(),
}));
vi.mock("@/lib/command/service", () => ({ createCommandRequest }));
vi.mock("@/lib/auth/command-execution-authz", () => ({
  assertRequesterMayExecuteCommand: authorize,
}));

import { BusinessError } from "@/lib/errors";
import { prisma } from "@/lib/db";
import { createCommandRequest as submitCommand } from "@/lib/command/service-requests";
import { dispatchDueScheduledTasks } from "../worker";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("scheduled-task edit during dispatch (PostgreSQL)", () => {
  // Another file's dispatch would run this file's due task before the edit it checks.
  const prefix = `sched-edit-${randomUUID()}`;
  const teamId = `${prefix}-team`;
  const serverId = `${prefix}-linux`;
  const scope = { teamId, serverIds: [serverId], createdById: prefix };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: prefix, username: prefix, currentTeamId: teamId, passwordHash: "not-a-login-hash" } });
    await prisma.server.create({ data: {
      id: serverId, name: serverId, teamId, host: "fixture.invalid", username: "test", operatingSystem: "LINUX",
      connectionType: "PASSWORD", password: "fixture", hostKeySha256: "SHA256:fixture",
    } });
  });
  beforeEach(() => {
    authorize.mockReset();
    createCommandRequest.mockReset();
  });

  function createRequest({ idempotencyKey, command = "uptime" }: { idempotencyKey: string; command?: string }) {
    return prisma.commandRequest.create({
      data: { title: "t", command, reason: "r", teamId, requesterId: prefix, idempotencyKey, initiatedByType: "USER", origin: "SCHEDULED_TASK", status: "PENDING_APPROVAL" },
    });
  }

  it.each([false, true])("keeps a rescheduled ONCE task when its previous dispatch failed=%s", async (failed) => {
    const due = new Date(Date.now() - 60_000);
    const later = new Date(Date.now() + 3_600_000);
    const task = await prisma.scheduledTask.create({
      data: { ...scope, name: `${prefix}-once`, scheduleType: "ONCE", runAt: due, cronExpression: "", command: "uptime", approvalRequired: true, status: "ACTIVE", nextRunAt: due },
    });
    createCommandRequest.mockImplementationOnce(async (input: Parameters<typeof createRequest>[0]) => {
      // What updateScheduledTask writes when the run time is changed.
      await prisma.scheduledTask.update({ where: { id: task.id }, data: { runAt: later, nextRunAt: later, claimedOccurrenceAt: null, status: "ACTIVE", definitionVersion: { increment: 1 } } });
      if (failed) throw new BusinessError("disabled target");
      return createRequest(input);
    });

    await dispatchDueScheduledTasks("edit-race");

    const after = await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(after.status).toBe("ACTIVE");
    expect(after.nextRunAt?.toISOString()).toBe(later.toISOString());
    expect(after.runCount).toBe(failed ? 0 : 1);
  });

  it("reauthorizes the latest definition after the pending claim loses its version", async () => {
    const due = new Date(Date.now() - 60_000);
    const task = await prisma.scheduledTask.create({
      data: { ...scope, name: prefix, scheduleType: "ONCE", runAt: due, nextRunAt: due, cronExpression: "",
        command: "uptime", approvalRequired: true },
    });
    authorize.mockImplementationOnce(async () => {
      await prisma.scheduledTask.update({ where: { id: task.id }, data: { command: "pwd", approvalRequired: false, definitionVersion: { increment: 1 } } });
      return { ok: true };
    });
    await dispatchDueScheduledTasks("stale");
    expect(createCommandRequest).not.toHaveBeenCalled();
    createCommandRequest.mockImplementationOnce(createRequest);
    await dispatchDueScheduledTasks("fresh");
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(createCommandRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ command: "pwd", approvalRequired: false, teamId, serverIds: [serverId] }), undefined, undefined,
      expect.any(Function), { origin: "SCHEDULED_TASK", scheduledTaskGuard: expect.any(Function), skipPendingNotification: expect.any(Function) },
    );
  });

  it("recovers the original request after a claimed occurrence was edited", async () => {
    const occurrence = new Date(Date.now() - 3600_000);
    const task = await prisma.scheduledTask.create({ data: {
      ...scope, name: prefix, scheduleType: "ONCE", runAt: occurrence, nextRunAt: new Date(Date.now() - 60_000),
      claimedOccurrenceAt: occurrence, cronExpression: "", command: "pwd", definitionVersion: 2,
    } });
    const row = await createRequest({ idempotencyKey: `scheduled-task:${task.id}:${occurrence.toISOString()}` });
    await dispatchDueScheduledTasks("recover-before-authorization");
    expect(authorize).not.toHaveBeenCalled();
    expect(createCommandRequest).not.toHaveBeenCalled();
    expect(await prisma.scheduledTaskRun.findUnique({ where: { commandRequestId: row.id } })).toMatchObject({ scheduledTaskId: task.id });
  });

  it("lets a successor advance an occurrence already recorded by the previous worker", async () => {
    const occurrence = new Date(Date.now() - 3600_000);
    const taskId = randomUUID();
    const request = await createRequest({ idempotencyKey: `scheduled-task:${taskId}:${occurrence.toISOString()}` });
    const task = await prisma.scheduledTask.create({
      data: { ...scope, id: taskId, name: prefix, scheduleType: "ONCE", runAt: occurrence, nextRunAt: new Date(Date.now() - 60_000),
        claimedOccurrenceAt: occurrence, cronExpression: "", command: "uptime",
        runCount: 1, runs: { create: { commandRequestId: request.id, dispatchedAt: occurrence } } },
    });
    await dispatchDueScheduledTasks("takeover");
    expect(createCommandRequest).not.toHaveBeenCalled();
    expect(await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ status: "DISABLED", nextRunAt: null, claimedOccurrenceAt: null, runCount: 1 });
    expect(await prisma.scheduledTaskRun.count({ where: { scheduledTaskId: task.id } })).toBe(1);
  });

  it.each([true, false])("runs only one occurrence when approval wins after the worker's first check=%s", async (approved) => {
    const due = new Date(Date.now() - 60_000);
    const previous = await createRequest({ idempotencyKey: randomUUID() });
    const task = await prisma.scheduledTask.create({ data: {
      ...scope, name: prefix, scheduleType: "ONCE", runAt: due, nextRunAt: due, cronExpression: "", command: "uptime", approvalRequired: false,
      runs: { create: { commandRequestId: previous.id, dispatchedAt: new Date(due.getTime() - 300_000) } },
    } });
    createCommandRequest.mockImplementationOnce(async (...args: Parameters<typeof submitCommand>) => {
      if (approved) await prisma.commandRequest.update({ where: { id: previous.id }, data: { status: "APPROVED" } });
      return submitCommand(...args);
    });

    expect(await dispatchDueScheduledTasks("late-approval")).toEqual({ dispatched: approved ? 0 : 1 });
    expect(createCommandRequest).toHaveBeenCalledOnce();
    const saved = await prisma.scheduledTask.findUniqueOrThrow({
      where: { id: task.id }, include: { runs: { orderBy: { dispatchedAt: "asc" } } },
    });
    expect(saved).toMatchObject({
      status: "DISABLED", nextRunAt: null, claimedOccurrenceAt: null, consecutiveFailures: 0, runCount: 1,
    });
    const successor = await prisma.commandRequest.findFirst({ where: { idempotencyKey: `scheduled-task:${task.id}:${due.toISOString()}` } });
    if (approved) {
      expect(successor).toBeNull();
      expect(saved.lastResult).toContain(previous.id);
      expect(saved.runs).toMatchObject([{ commandRequestId: previous.id, status: "DISPATCHED" }]);
    } else {
      expect(successor?.status).toBe("RUNNING");
      expect(saved.runs).toMatchObject([
        { commandRequestId: previous.id, status: "SUPERSEDED" },
        { commandRequestId: successor?.id, status: "DISPATCHED" },
      ]);
    }
  });

  it("still closes a ONCE task that nobody edited", async () => {
    const due = new Date(Date.now() - 60_000);
    const task = await prisma.scheduledTask.create({
      data: { ...scope, name: `${prefix}-plain`, scheduleType: "ONCE", runAt: due, cronExpression: "", command: "uptime", approvalRequired: true, status: "ACTIVE", nextRunAt: due },
    });
    createCommandRequest.mockImplementationOnce(createRequest);

    await dispatchDueScheduledTasks("plain");

    const after = await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(after).toMatchObject({ status: "DISABLED", nextRunAt: null, claimedOccurrenceAt: null, runCount: 1 });
  });
});
