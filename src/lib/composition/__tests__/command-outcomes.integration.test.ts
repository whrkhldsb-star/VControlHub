// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import "../command-outcomes";
import { recoverCommandOutcomes, reportCommandOutcome } from "@/lib/command/outcome-hooks";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a submitter learns that its command ended (PostgreSQL)", () => {
  const id = "command-ended-" + randomUUID();
  const command = (status: "RUNNING" | "COMPLETED") => prisma.commandRequest.create({ data: {
    title: id, command: "deploy", teamId: id, requesterId: id, initiatedByType: "ASSISTANT", origin: "DEPLOYMENT", status,
  } });
  const deploymentRun = (commandRequestId: string) => prisma.deploymentRun.create({ data: {
    templateId: id, teamId: id, createdBy: id, serverIds: [id], variables: {}, renderedCommand: "deploy", status: "RUNNING", commandRequestId,
  } });
  const end = async (commandRequestId: string, status: "COMPLETED" | "FAILED") => {
    await prisma.commandRequest.update({ where: { id: commandRequestId }, data: { status } });
    await reportCommandOutcome(commandRequestId);
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: `${id}.invalid`, username: "fixture" } });
    await prisma.commandTemplate.create({ data: { id, name: id, command: "deploy", variables: [], tags: [], teamId: id, createdById: id } });
  });

  it("records the end on the deployment run, its rollback and the scheduled run when it is reported, once", async () => {
    const deployed = await command("RUNNING");
    const run = await deploymentRun(deployed.id);
    const snapshot = await prisma.deploymentSnapshot.create({ data: {
      templateId: id, templateName: id, deployCommand: "deploy", rollbackCommand: "undo", variables: {}, serverIds: [id],
    } });
    const undone = await command("RUNNING");
    const rollback = await prisma.deploymentRollbackRun.create({ data: {
      sourceRunId: run.id, snapshotId: snapshot.id, rollbackCommand: "undo", serverIds: [id], reason: id, status: "RUNNING", commandRequestId: undone.id,
    } });
    const scheduled = await command("RUNNING");
    const task = await prisma.scheduledTask.create({ data: { name: id, cronExpression: "0 * * * *", command: "uptime", serverIds: [id], teamId: id, consecutiveFailures: 1 } });
    const taskRun = await prisma.scheduledTaskRun.create({ data: { scheduledTaskId: task.id, commandRequestId: scheduled.id } });

    await end(deployed.id, "COMPLETED");
    await end(undone.id, "FAILED");
    await end(scheduled.id, "COMPLETED");

    const settled = await prisma.deploymentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(settled).toMatchObject({ status: "COMPLETED", completedAt: expect.any(Date) });
    expect(await prisma.deploymentRollbackRun.findUniqueOrThrow({ where: { id: rollback.id } })).toMatchObject({ status: "FAILED", completedAt: expect.any(Date) });
    expect(await prisma.scheduledTaskRun.findUniqueOrThrow({ where: { id: taskRun.id } })).toMatchObject({ status: "COMPLETED", completedAt: expect.any(Date) });
    expect(await prisma.scheduledTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ consecutiveFailures: 0, lastResult: expect.stringContaining(scheduled.id) });

    // A process may report the same end again: the run keeps what it recorded first.
    await reportCommandOutcome(deployed.id);
    expect(await prisma.deploymentRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "COMPLETED", completedAt: settled.completedAt });
  });

  it("catches up on a deployment run whose process stopped before it was told", async () => {
    const run = await deploymentRun((await command("COMPLETED")).id);
    expect(await recoverCommandOutcomes()).toContainEqual({ submitter: "deployment", recovered: expect.any(Number) });
    expect(await prisma.deploymentRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "COMPLETED", completedAt: expect.any(Date) });
  });
});
