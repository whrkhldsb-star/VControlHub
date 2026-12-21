// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";
import { createDeploymentRunFromTemplate } from "@/lib/deployment/service";
import { createCommandRequest } from "../request-creation";
import { loadConfigReviewActionsByRequestId } from "../request-config-review";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261221010300_command_keys_and_hosted_action_links";
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Releases before December filed public command keys and deployment keys as sent, linked an AI card to its command
 * only through the command's key, and keyed manual scheduled runs without who started them. The migration moves each
 * to the form the hub reads now.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("command requests in their pre-December forms", () => {
  const id = "w3compat-" + randomUUID();
  const admin: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  const request = (data: { idempotencyKey?: string | null; status?: "PENDING_APPROVAL" | "COMPLETED"; command?: string }) => prisma.commandRequest.create({ data: {
    title: id, command: data.command ?? "uptime", teamId: id, requesterId: id, initiatedByType: "USER", origin: "USER_UI",
    idempotencyKey: data.idempotencyKey ?? null, status: data.status ?? "COMPLETED",
    targets: { create: { serverId: id, status: data.status ?? "COMPLETED" } },
  } });
  // The statements run over this suite's rows only: other suites share the database.
  const owned = () => `"commandRequestId" IN (SELECT id FROM "${parseDatabaseSchema(process.env.DATABASE_URL!)}".command_requests WHERE "requesterId" = '${id}')`;
  const migrate = () => applyMigrationSql(MIGRATION, {
    command_requests: `"requesterId" = '${id}'`, deployment_runs: `"createdBy" = '${id}'`, ai_hosted_actions: `"requesterId" = '${id}'`,
    command_targets: owned(), scheduled_task_runs: owned(), settings: "false",
  });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "older-requests.invalid", username: "fixture" } });
  });
  afterAll(async () => {
    await prisma.deploymentRun.deleteMany({ where: { createdBy: id } });
    await prisma.commandTemplate.deleteMany({ where: { createdById: id } });
    await prisma.scheduledTask.deleteMany({ where: { createdById: id } });
    await prisma.aiProvider.deleteMany({ where: { createdBy: id } });
    await prisma.commandRequest.deleteMany({ where: { requesterId: id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("answers a public retry and a deployment retry from their converted keys", async () => {
    const submitted = await request({ idempotencyKey: "client key 1" });
    const template = await prisma.commandTemplate.create({ data: { name: id, command: "echo ok", variables: [], tags: [], createdById: id, teamId: id } });
    const command = await request({ idempotencyKey: `deployment:${id}`, command: "echo ok" });
    const run = await prisma.deploymentRun.create({ data: {
      idempotencyKey: `team:${id}:client deploy`, templateId: template.id, commandRequestId: command.id, status: "COMPLETED",
      variables: {}, renderedCommand: "echo ok", serverIds: [id], createdBy: id, teamId: id,
    } });

    await migrate();

    expect(await prisma.commandRequest.findUnique({ where: { id: submitted.id } }))
      .toMatchObject({ idempotencyKey: "api:" + sha256([id, id, "client key 1"]), origin: "USER_UI" });
    expect(await prisma.deploymentRun.findUnique({ where: { id: run.id } }))
      .toMatchObject({ idempotencyKey: "v2:" + sha256([`team:${id}`, "client deploy"]) });
    await expect(createCommandRequest({
      title: id, command: "uptime", submissionMode: "user", requesterId: id, teamId: id, idempotencyKey: "client key 1", serverIds: [id],
    }, admin, "api")).resolves.toMatchObject({ id: submitted.id, origin: "USER_UI" });
    await expect(createDeploymentRunFromTemplate({
      templateId: template.id, serverIds: [id], variables: {}, requesterId: id, idempotencyKey: "client deploy",
    }, admin)).resolves.toMatchObject({ id: run.id });
  });

  it("links an AI card to the command its key names, where the config review finds it", async () => {
    const provider = await prisma.aiProvider.create({ data: { name: id, apiKey: "fixture", createdBy: id } });
    const conversation = await prisma.aiConversation.create({ data: { providerId: provider.id, model: "fixture", createdBy: id, teamId: id } });
    const message = await prisma.aiMessage.create({ data: { conversationId: conversation.id, role: "assistant", content: "" } });
    const card = await prisma.aiHostedAction.create({ data: {
      conversationId: conversation.id, messageId: message.id, actionType: "modify_config", actionName: id, requesterId: id, teamId: id,
      effectiveRisk: "medium",
    } });
    const command = await request({ idempotencyKey: `ai-hosted-action:${card.id}` });

    await migrate();

    expect(await prisma.aiHostedAction.findUnique({ where: { id: card.id } })).toMatchObject({ commandRequestId: command.id });
    expect((await loadConfigReviewActionsByRequestId([command])).get(command.id)).toMatchObject({ actionType: "modify_config", teamId: id });
  });

  it("withdraws a manual run awaiting approval that does not record who started it", async () => {
    const task = await prisma.scheduledTask.create({ data: { name: id, cronExpression: "0 3 * * *", command: "uptime", serverIds: [id], createdById: id, teamId: id } });
    const unattributed = await request({ status: "PENDING_APPROVAL" });
    const attributed = await request({ status: "PENDING_APPROVAL", idempotencyKey: `scheduled-task:retry:${id}:${randomUUID()}` });
    for (const { id: commandRequestId } of [unattributed, attributed]) {
      await prisma.scheduledTaskRun.create({ data: { scheduledTaskId: task.id, commandRequestId, manual: true } });
    }

    await migrate();

    const reason = "升级时已撤回：此手动运行未记录发起人，无法核对审批人，请重新运行";
    expect(await prisma.commandRequest.findUnique({ where: { id: unattributed.id }, include: { targets: true, executionLogs: true, scheduledTaskRuns: true } }))
      .toMatchObject({
        status: "CANCELLED",
        targets: [{ status: "CANCELLED", stderr: reason, exitCode: 130 }],
        executionLogs: [{ summary: reason }],
        scheduledTaskRuns: [{ status: "SUPERSEDED", result: reason }],
      });
    expect(await prisma.commandRequest.findUnique({ where: { id: attributed.id } })).toMatchObject({ status: "PENDING_APPROVAL" });
  });
});
