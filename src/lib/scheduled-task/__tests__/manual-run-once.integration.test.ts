// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { retryScheduledTask } from "../service";
import type { SessionScope } from "../task-queries";

/** "Run now" is confirmed once and runs once, however often that confirmation reaches the server. Real PostgreSQL. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("one manual run per confirmation", () => {
  const prefix = `run-once-${randomUUID()}`;
  const operator: SessionScope = { userId: `${prefix}-op`, currentTeamId: prefix, roles: ["admin"], permissions: ["command:create", "command:read"] };
  const colleague: SessionScope = { ...operator, userId: `${prefix}-peer` };
  const task = (name: string) => ({
    id: `${prefix}-${name}`, name, teamId: prefix, createdById: `${prefix}-owner`, cronExpression: "0 2 * * *",
    command: "uptime", serverIds: [prefix], approvalRequired: true,
  });
  const runs = (id: string) => prisma.scheduledTaskRun.findMany({
    where: { scheduledTaskId: id }, select: { commandRequestId: true, commandRequest: { select: { command: true, idempotencyKey: true } } },
  });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.user.createMany({ data: ["owner", "op", "peer"].map(user => ({ id: `${prefix}-${user}`, username: `${prefix}-${user}`, passwordHash: "unused" })) });
    await prisma.server.create({ data: { id: prefix, teamId: prefix, name: prefix, host: "run-once.invalid", username: "fixture", connectionType: "PASSWORD", password: "fixture", hostKeySha256: "SHA256:fixture" } });
    await prisma.scheduledTask.createMany({ data: ["nightly", "weekly", "legacy", "edited"].map(task) });
  });

  afterAll(async () => {
    await prisma.scheduledTask.deleteMany({ where: { teamId: prefix } });
    await prisma.commandRequest.deleteMany({ where: { teamId: prefix } });
    await prisma.server.deleteMany({ where: { id: prefix } });
    await prisma.user.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  it("answers a repeated or concurrent confirmation with the run it started", async () => {
    const { id } = task("nightly");
    const first = await retryScheduledTask(id, operator, "confirmation-1");
    expect(first).toMatchObject({ replayed: false, task: { id, runCount: 1 } });
    const again = await retryScheduledTask(id, operator, "confirmation-1");
    expect(again).toMatchObject({ replayed: true, task: { id, runCount: 1 } });
    expect(await runs(id)).toHaveLength(1);
    // Both answers name the request the run filed and say it waits: this task asks before every run.
    const [filed] = await runs(id);
    expect(first.run).toEqual({ commandRequestId: filed!.commandRequestId, awaitsApproval: true });
    expect(again.run).toEqual(first.run);

    const concurrent = await Promise.all([1, 2, 3].map(() => retryScheduledTask(id, operator, "confirmation-2")));
    expect(concurrent.filter(result => !result.replayed)).toHaveLength(1);
    expect(await runs(id)).toHaveLength(2);
    expect((await prisma.scheduledTask.findUniqueOrThrow({ where: { id } })).runCount).toBe(2);
  });

  it("refuses one confirmation for two tasks, and keeps every initiator's confirmations apart", async () => {
    await retryScheduledTask(task("weekly").id, operator, "confirmation-3");
    await expect(retryScheduledTask(task("nightly").id, operator, "confirmation-3")).rejects.toBeInstanceOf(ConflictError);
    expect(await retryScheduledTask(task("weekly").id, colleague, "confirmation-3")).toMatchObject({ replayed: false });
    expect(await runs(task("weekly").id)).toHaveLength(2);
  });

  it("starts a run on every call that names no confirmation", async () => {
    const { id } = task("legacy");
    await retryScheduledTask(id, operator);
    await retryScheduledTask(id, operator);
    expect(await runs(id)).toHaveLength(2);
  });

  it("returns the run a confirmation started even after the task was edited", async () => {
    const { id } = task("edited");
    await retryScheduledTask(id, operator, "confirmation-4");
    await prisma.scheduledTask.update({ where: { id }, data: { command: "df -h" } });
    expect(await retryScheduledTask(id, operator, "confirmation-4")).toMatchObject({ replayed: true });
    expect((await runs(id)).map(run => run.commandRequest.command)).toEqual(["uptime"]);
  });
});
