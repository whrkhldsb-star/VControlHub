// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { listDeploymentRuns } from "../run-reconciliation";

const MIGRATION = "20261222031400_deployment_runs_relinked_with_a_completion_time";

/**
 * Releases before 2026-11-22 linked a still-active command to a run or rollback they had failed and kept the failed
 * attempt's completion time. The migration clears such a time once; the deployment list reads the times as stored.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("deployment runs relinked with a completion time", () => {
  const id = "w5c2-relinked-" + randomUUID();
  const failedAt = new Date("2026-11-20T10:00:00Z");
  const migrate = () => applyMigrationSql(MIGRATION, {
    deployment_runs: `"templateId" = '${id}'`,
    deployment_rollback_runs: `"reason" = '${id}'`,
    command_requests: `"title" = '${id}'`,
  });
  const command = (status: "PENDING_APPROVAL" | "RUNNING" | "COMPLETED") => prisma.commandRequest.create({ data: {
    title: id, command: "deploy", teamId: id, requesterId: id, initiatedByType: "ASSISTANT", origin: "DEPLOYMENT", status,
  } });
  const run = async (suffix: string, status: string, commandStatus?: "PENDING_APPROVAL" | "RUNNING" | "COMPLETED") => {
    const linked = commandStatus ? await command(commandStatus) : null;
    return prisma.deploymentRun.create({ data: {
      id: `${id}-${suffix}`, templateId: id, teamId: id, createdBy: id, serverIds: [id], variables: {}, renderedCommand: "deploy",
      status, completedAt: failedAt, commandRequestId: linked?.id ?? null,
    } });
  };
  const times = async () => Object.fromEntries([
    ...(await prisma.deploymentRun.findMany({ where: { templateId: id } })).map(row => [row.id.slice(id.length + 1), row.completedAt]),
    ...(await prisma.deploymentRollbackRun.findMany({ where: { reason: id } })).map(row => [row.id.slice(id.length + 1), row.completedAt]),
  ]);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: `${id}.invalid`, username: "fixture" } });
    await prisma.commandTemplate.create({ data: { id, name: id, command: "deploy", variables: [], tags: [], teamId: id, createdById: id } });
  });
  afterAll(async () => {
    await prisma.deploymentRollbackRun.deleteMany({ where: { reason: id } });
    await prisma.deploymentSnapshot.deleteMany({ where: { templateId: id } });
    await prisma.deploymentRun.deleteMany({ where: { templateId: id } });
    await prisma.commandRequest.deleteMany({ where: { title: id } });
    await prisma.commandTemplate.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("clear the time while the command is active, keep finished ones, and list as stored", async () => {
    // Relinked to a command still waiting for approval, or running: the run shows a time it never finished at.
    await run("a-awaiting-approval", "PENDING", "PENDING_APPROVAL");
    const source = await run("b-running", "RUNNING", "RUNNING");
    // Left alone: a run whose command has finished (the list settles it), a failed run, one without a command.
    await run("c-command-finished", "RUNNING", "COMPLETED");
    await run("d-failed", "FAILED", "RUNNING");
    await run("e-unlinked", "PENDING");
    const snapshot = await prisma.deploymentSnapshot.create({ data: {
      templateId: id, templateName: id, deployCommand: "deploy", rollbackCommand: "undo", variables: {}, serverIds: [id],
    } });
    const rollback = (suffix: string, status: string, commandRequestId: string) => prisma.deploymentRollbackRun.create({ data: {
      id: `${id}-${suffix}`, sourceRunId: source.id, snapshotId: snapshot.id, rollbackCommand: "undo", serverIds: [id], reason: id,
      status, completedAt: failedAt, commandRequestId,
    } });
    await rollback("f-rollback-running", "RUNNING", (await command("RUNNING")).id);
    await rollback("g-rollback-completed", "COMPLETED", (await command("COMPLETED")).id);

    await migrate();
    const migrated = await times();
    expect(migrated).toEqual({
      "a-awaiting-approval": null, "b-running": null, "c-command-finished": failedAt, "d-failed": failedAt, "e-unlinked": failedAt,
      "f-rollback-running": null, "g-rollback-completed": failedAt,
    });
    await migrate();
    expect(await times()).toEqual(migrated);

    const listed = await listDeploymentRuns({ userId: id, roles: ["admin"], currentTeamId: id }, { take: 10 });
    const running = listed.find(row => row.id === source.id)!;
    expect(running).toMatchObject({ status: "RUNNING", completedAt: null });
    expect(Object.fromEntries(running.rollbackAttempts.map(row => [row.id.slice(id.length + 1), [row.status, row.completedAt]]))).toEqual({
      "f-rollback-running": ["RUNNING", null], "g-rollback-completed": ["COMPLETED", failedAt],
    });
    // The list settles a run whose command has finished, with the time it learns of that.
    expect(listed.find(row => row.id === `${id}-c-command-finished`)).toMatchObject({ status: "COMPLETED" });
  });
});
