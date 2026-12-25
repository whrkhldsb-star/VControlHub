// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createHostedAction } from "@/lib/ai/hosted-service";
import { getToolByName } from "@/lib/ai/hosted-tools";
import { materializeAutomationProposal } from "@/lib/ai/automation-service";
import { syncBuiltinIdentityTemplates } from "@/lib/auth/identity-template-service";
import { prisma } from "@/lib/db";
import { createPlaybook } from "@/lib/playbook/service";
import { createScheduledTask, updateScheduledTask } from "@/lib/scheduled-task/service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { runCommandExecutionJobWorkerOnce } from "../execution-worker";
import { createCommandRequest } from "../service";

const SEVERAL_LINES = "echo one\necho two";
const refused = { message: expect.stringContaining("第一行") };
const SCRIPT = "#!powershell\nGet-Date\nGet-Service | Select-Object -First 3";
const elsewhere = { message: expect.stringContaining("只能在 Windows") };

/** Every way a command reaches a Windows server refuses one of which only the first line would run, and takes a PowerShell script. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("commands of several lines for a Windows server", () => {
  const id = randomUUID();
  const windows = `${id}-win`;
  const linux = `${id}-lin`;
  const session = { userId: id, username: id, displayName: id, roles: ["admin" as const], currentTeamId: id };
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await syncBuiltinIdentityTemplates();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture", mustChangePassword: false, currentTeamId: id,
      teamMembership: { create: { teamId: id, identityTemplateId: "identity:customer_admin" } } } });
    const agent = { teamId: id, host: "fixture.invalid", username: "x", managementMode: "AGENT" as const, onboardingStatus: "READY" as const, agentLastSeenAt: new Date() };
    await prisma.server.create({ data: { ...agent, id: windows, name: windows, operatingSystem: "WINDOWS", agentTokenHash: id } });
    await prisma.server.create({ data: { ...agent, id: linux, name: linux, operatingSystem: "LINUX" } });
    await prisma.aiProvider.create({ data: { id, name: id, apiKey: "", createdBy: id } });
    await prisma.aiConversation.create({ data: { id, title: id, providerId: id, model: "fixture", createdBy: id, teamId: id, hostingEnabled: true } });
    await prisma.aiMessage.create({ data: { id, conversationId: id, role: "assistant", content: "" } });
  });

  it("refuses to run it now, on Windows alone or among other servers", async () => {
    const submit = (serverIds: string[]) => createCommandRequest({ title: "t", command: SEVERAL_LINES, requesterId: id, submissionMode: "assistant", serverIds }, session, undefined, undefined, { origin: "AI_CHAT" });
    await expect(submit([windows])).rejects.toMatchObject(refused);
    await expect(submit([linux, windows])).rejects.toMatchObject(refused);
    expect(await prisma.commandRequest.count({ where: { requesterId: id } })).toBe(0);
    await expect(submit([linux])).resolves.toMatchObject({ command: SEVERAL_LINES });
  });

  it("keeps a PowerShell script as it was written and hands the Agent its program", async () => {
    const submit = (serverIds: string[]) => createCommandRequest({ title: "t", command: SCRIPT, requesterId: id, submissionMode: "user", serverIds }, session, "api");
    await expect(submit([linux, windows])).rejects.toMatchObject(elsewhere);
    const filed = await submit([windows]);
    expect(filed).toMatchObject({ command: SCRIPT, riskLevel: "low" });
    // The one for Linux waits in the queue as well.
    const execution = (async () => { while (await runCommandExecutionJobWorkerOnce()); })();
    const job = await vi.waitFor(() => prisma.serverAgentJob.findFirstOrThrow({ where: { serverId: windows } }), { timeout: 10_000 });
    expect(Buffer.from(job.command.split("-EncodedCommand ")[1]!, "base64").toString("utf16le")).toBe(SCRIPT.slice("#!powershell\n".length));
    await prisma.serverAgentJob.update({ where: { id: job.id }, data: { status: "COMPLETED", stdout: "ok", exitCode: 0, completedAt: new Date() } });
    await execution;
    expect(await prisma.commandTarget.findFirst({ where: { commandRequestId: filed.id } })).toMatchObject({ status: "COMPLETED", stdout: "ok" });
  });

  it("refuses to schedule it, also when only the servers of a schedule change", async () => {
    const plan = { name: id, cronExpression: "0 2 * * *", approvalRequired: true };
    await expect(createScheduledTask({ ...plan, command: SEVERAL_LINES, serverIds: [windows] }, session)).rejects.toMatchObject(refused);
    const task = await createScheduledTask({ ...plan, command: SEVERAL_LINES, serverIds: [linux] }, session);
    await expect(updateScheduledTask(task.id, { serverIds: [windows] }, session)).rejects.toMatchObject(refused);
    await expect(updateScheduledTask(task.id, { serverIds: [windows], command: "echo one & echo two" }, session)).resolves.toBeTruthy();
    await expect(updateScheduledTask(task.id, { command: SEVERAL_LINES }, session)).rejects.toMatchObject(refused);
    await expect(updateScheduledTask(task.id, { command: SCRIPT }, session)).resolves.toMatchObject({ command: SCRIPT });
    await expect(updateScheduledTask(task.id, { serverIds: [linux] }, session)).rejects.toMatchObject(elsewhere);
  });

  it("refuses to save it as a playbook step", async () => {
    const step = (command: string) => ({ id: "s1", type: "run_command" as const, name: "s1", config: { serverIds: [windows], command } });
    await expect(createPlaybook({ name: id, triggerType: "manual", steps: [step(SEVERAL_LINES)] } as never, id, session)).rejects.toMatchObject(refused);
    expect(await prisma.playbook.count({ where: { teamId: id } })).toBe(0);
    await expect(createPlaybook({ name: id, triggerType: "manual", steps: [step(SCRIPT)] } as never, id, session)).resolves.toMatchObject({ name: id });
  });

  it("tells the assistant at once instead of asking a person to confirm it", async () => {
    const propose = (serverId: string, command: string) => createHostedAction({
      conversationId: id, messageId: id, toolCallId: "call", tool: getToolByName("execute_command")!, userId: id, session,
      args: { serverId, command, reason: "r" },
    });
    await expect(propose(windows, SEVERAL_LINES)).rejects.toMatchObject(refused);
    await expect(propose(linux, SCRIPT)).rejects.toMatchObject(elsewhere);
    expect(await prisma.aiHostedAction.count({ where: { conversationId: id } })).toBe(0);
    await expect(materializeAutomationProposal({
      name: "n", plan: "p", reason: "r", executionMode: "daily", dailyTime: "03:30", targetScope: "selected", serverIds: [windows], command: SEVERAL_LINES, approvalMode: "every_run",
    }, session)).rejects.toMatchObject(refused);
  });
});
