import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError, ForbiddenError, ValidationError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  sendChatRequest: vi.fn(),
  buildKnowledgeContextForPrompt: vi.fn(),
  createMessage: vi.fn(),
  claimContinuationGeneration: vi.fn(),
  assertPlaybookCommandStepsInScope: vi.fn(),
  createCommandRequest: vi.fn(),
  auditUserAction: vi.fn(),
  runHostedServerCommand: vi.fn(),
  listScheduledTasks: vi.fn(),
  enqueueJob: vi.fn(),
  loadJobOwnerSession: vi.fn(),
  prisma: {
    aiConversation: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    aiHostedAction: {
      findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(),
      create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn(),
    },
    aiMessage: { create: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), count: vi.fn() },
    aiProvider: { findFirst: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
    server: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    playbook: { findFirst: vi.fn(), findMany: vi.fn() },
    playbookRun: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    commandRequest: { findUnique: vi.fn(), findFirst: vi.fn() },
    commandTemplate: { findFirst: vi.fn() },
    knowledgeBase: { findMany: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() },
    approvalPolicyOverride: { findMany: vi.fn() },
    runtimeSetting: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, isUniqueViolation: () => false }));
vi.mock("@/lib/ai/chat-generation", () => ({
  ACTIVE_GENERATION: "ai:generating",
  GENERATION_EXPIRY_MS: 90 * 60_000,
  makeGenerationLease: () => "ai:generating:1:lease",
  parseGenerationStartedAt: () => Date.now(),
  assertChatGeneration: vi.fn(async () => undefined),
  finishChatGeneration: vi.fn(async () => undefined),
  withChatGeneration: (_c: string, _u: string, write: (tx: typeof mocks.prisma) => unknown) => write(mocks.prisma),
}));
vi.mock("@/lib/ai/knowledge", () => ({ buildKnowledgeContextForPrompt: mocks.buildKnowledgeContextForPrompt }));
vi.mock("@/lib/ai/hosted-transport", () => ({ runHostedServerCommand: mocks.runHostedServerCommand }));
vi.mock("@/lib/ai/service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ai/service")>(),
  createMessage: mocks.createMessage,
  claimContinuationGeneration: mocks.claimContinuationGeneration,
  sendChatRequest: mocks.sendChatRequest,
}));
vi.mock("@/lib/playbook/service", () => ({
  assertPlaybookCommandStepsInScope: mocks.assertPlaybookCommandStepsInScope,
  runPlaybook: vi.fn(),
  reconcileTerminalPlaybookJobs: vi.fn(),
}));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: mocks.createCommandRequest, cancelCommandRequest: vi.fn() }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: mocks.auditUserAction, auditSystemAction: vi.fn() }));
vi.mock("@/lib/scheduled-task/service", () => ({
  listScheduledTasks: mocks.listScheduledTasks,
  createScheduledTask: vi.fn(),
  computeNextRun: vi.fn(() => new Date("2026-12-02T03:00:00Z")),
}));
vi.mock("@/lib/command-template/service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/command-template/service")>(),
  seedBuiltinTemplates: vi.fn(async () => undefined),
}));
vi.mock("@/lib/job/service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/job/service")>(),
  enqueueJob: mocks.enqueueJob,
}));
vi.mock("@/lib/api-token/authorization", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api-token/authorization")>(),
  loadJobOwnerSession: mocks.loadJobOwnerSession,
}));

import { createAiChatResponse, createAiContinueResponse } from "@/lib/ai/chat-orchestrator";
import { prepareConfigChange } from "@/lib/ai/hosted-config-change";
import { type HostedEndpointRow } from "@/lib/ai/hosted-endpoint";
import { HostedServerDisclosureError, isNonDisclosingHostedError } from "@/lib/ai/hosted-helpers";
import { createHostedAction, recoverInterruptedHostedActions, rejectHostedAction } from "@/lib/ai/hosted-service";
import { getToolByName } from "@/lib/ai/hosted-tools";
import { getConversationById } from "@/lib/ai/service-crud";
import { claimContinuationGeneration } from "@/lib/ai/service-runtime";
import type { PlaybookStep } from "@/lib/playbook/types";

const now = new Date("2026-12-01T00:00:00Z");

const session: SessionPayload = {
  userId: "u1",
  username: "operator",
  roles: [],
  mustChangePassword: false,
  currentTeamId: "team-1",
  permissions: [
    "ai:chat", "server:read", "server:ssh", "command:create", "command:read", "command:execute", "playbook:run",
  ],
};

type Row = Record<string, unknown>;

function endpoint(id: string, overrides: Partial<HostedEndpointRow> = {}): HostedEndpointRow & { name: string; policyTags: string[]; osDialect: null } {
  return {
    id, name: `name-${id}`, host: "10.0.0.11", port: 22, username: "root", connectionType: "SSH_KEY", sshKeyId: "key-1",
    managementMode: "DIRECT", agentTokenHash: null, operatingSystem: "LINUX", teamId: "team-1", hostKeySha256: "a".repeat(64),
    policyTags: [], osDialect: null, ...overrides,
  };
}

/** Grants: `read` ids the viewer may read; `connect` the subset they may also connect to. */
function mockGrants(read: string[], connect: string[] = read, team = "team-1") {
  mocks.prisma.server.findMany.mockImplementation(async (args: { where?: Row; select?: Row }) => {
    const where = JSON.stringify(args?.where ?? {});
    const ids = ((args?.where as { id?: { in?: string[] } } | undefined)?.id?.in) ?? [];
    const pool = where.includes("canConnect") ? connect : read;
    return ids.filter((id) => pool.includes(id)).map((id) => ({ id, teamId: team }));
  });
}

const conversationRow = { hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null, pinnedServerIds: [] };

function sse(content: string): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  );
}

function toolCallSse(toolCalls: Array<{ id: string; name: string; args: Row }>, content = ""): Response {
  const chunks: string[] = [];
  if (content) chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  toolCalls.forEach((tc, index) => {
    chunks.push(`data: ${JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }],
    })}\n\n`);
  });
  chunks.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  return new Response(chunks.join(""));
}

type StoredMessage = {
  id: string; role: string; content: string; reasoningContent: string | null; toolCalls: string; toolCallId: string | null;
  imageUrls: string; createdAt: Date; hostedActions: Row[];
};

function message(id: string, role: string, content: string, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { id, role, content, reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [], ...extra };
}

function action(id: string, overrides: Row = {}): Row {
  return {
    id, conversationId: "conv-1", messageId: "a1", toolCallId: "call-1", serverId: "srv-1", targetServerIds: [], teamId: "team-1",
    actionType: "execute_command", actionName: "Execute command", params: JSON.stringify({ serverId: "srv-1", command: "uptime" }),
    status: "COMPLETED", riskLevel: "medium", effectiveRisk: "medium", riskReasons: [], decisionSource: null, modeAtDecision: null,
    commandRequestId: null, autoApproved: false, result: null, errorMessage: null, requesterId: "u1",
    createdAt: now, approvedAt: null, executedAt: null, completedAt: now, ...overrides,
  };
}

function playbookStep(command: string, serverIds: string[], variables?: Record<string, string>): PlaybookStep {
  return { id: "s1", name: "step", type: "run_command", config: { command, serverIds, ...(variables ? { variables } : {}) }, retry: 0, timeoutSec: 60 };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.prisma.$transaction.mockImplementation(async (write: (tx: typeof mocks.prisma) => unknown) => write(mocks.prisma));
  mocks.prisma.$queryRaw.mockResolvedValue([conversationRow]);
  mocks.prisma.$executeRaw.mockResolvedValue(1);
  mocks.prisma.setting.findMany.mockResolvedValue([]);
  mocks.prisma.approvalPolicyOverride.findMany.mockResolvedValue([]);
  mocks.prisma.aiHostedAction.findMany.mockResolvedValue([]);
  mocks.prisma.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.aiHostedAction.count.mockResolvedValue(0);
  mocks.prisma.aiMessage.findMany.mockResolvedValue([]);
  mocks.prisma.aiMessage.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.knowledgeBase.findMany.mockResolvedValue([]);
  mocks.prisma.server.findMany.mockResolvedValue([]);
  mocks.prisma.server.count.mockResolvedValue(1);
  mocks.buildKnowledgeContextForPrompt.mockResolvedValue({ context: "", hits: [] });
  mocks.assertPlaybookCommandStepsInScope.mockResolvedValue(undefined);
});

/* ── R9-1 ───────────────────────────────────────────────────────────── */

describe("R9-1 run_playbook local refusals are non-disclosing", () => {
  const playbook = {
    id: "pb-1", name: "deploy", enabled: true, teamId: "team-1", chainRetry: 0,
    steps: [playbookStep("uptime", ["srv-1"])],
  };

  it("marks ForbiddenError / ValidationError from the step scope check, and leaves other failures unmarked", async () => {
    mocks.prisma.playbook.findFirst.mockResolvedValue(playbook);
    for (const refusal of [new ForbiddenError("no command:execute"), new ValidationError("step target outside scope")]) {
      mocks.assertPlaybookCommandStepsInScope.mockRejectedValueOnce(refusal);
      await expect(createHostedAction({
        conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("run_playbook")!,
        args: { playbookId: "pb-1" }, userId: session.userId, session,
      })).rejects.toSatisfy((error: unknown) => error === refusal && isNonDisclosingHostedError(error));
    }
    mocks.assertPlaybookCommandStepsInScope.mockRejectedValueOnce(new Error("connection terminated unexpectedly"));
    await expect(createHostedAction({
      conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("run_playbook")!,
      args: { playbookId: "pb-1" }, userId: session.userId, session,
    })).rejects.toSatisfy((error: unknown) => !isNonDisclosingHostedError(error));
    expect(mocks.prisma.aiHostedAction.create).not.toHaveBeenCalled();
  });

  it("keeps the later approval card visible on reload and allows /continue (no 409) after the refusal", async () => {
    const recorded: StoredMessage[] = [];
    let seq = 0;
    mocks.createMessage.mockImplementation(async (input: { role: string; content: string }) => {
      const id = `m-user-${++seq}`;
      recorded.push(message(id, input.role, input.content));
      return { id, leaseToken: "lease-1" };
    });
    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Row }) => {
      const id = typeof data.id === "string" ? data.id : `m-${++seq}`;
      recorded.push(message(id, String(data.role), String(data.content ?? ""), {
        toolCalls: String(data.toolCalls ?? "[]"), toolCallId: (data.toolCallId as string | null) ?? null,
        imageUrls: String(data.imageUrls ?? "[]"),
      }));
      return { id };
    });
    mocks.prisma.aiConversation.findFirst.mockImplementation(async () => ({
      id: "conv-1", systemPrompt: null, enableVision: false, hostingEnabled: true, automationMode: "ASSISTED",
      automationModeExpiresAt: null, pinnedServerIds: [], provider: { id: "prov-1", type: "OPENAI", name: "p" }, model: "gpt-test",
      temperature: 0.7, maxTokens: 4096, topP: 1, frequencyPenalty: 0, presencePenalty: 0, createdAt: now, updatedAt: now,
      messages: [...recorded].reverse(),
    }));
    mocks.prisma.playbook.findFirst.mockResolvedValue(playbook);
    mocks.assertPlaybookCommandStepsInScope.mockRejectedValueOnce(new ForbiddenError("Playbooks with command steps require command:execute"));
    const server = endpoint("srv-1");
    mocks.prisma.server.findFirst.mockResolvedValue(server);
    mockGrants(["srv-1"]);
    mocks.prisma.aiHostedAction.create.mockImplementation(async ({ data }: { data: Row }) => {
      const card = action("act-restart-1", {
        messageId: String(data.messageId), toolCallId: "call-2", actionType: "restart_service", actionName: "Restart service",
        params: String(data.params), status: "PENDING_APPROVAL", completedAt: null,
      });
      recorded.find((entry) => entry.id === card.messageId)?.hostedActions.push(card);
      return card;
    });
    mocks.sendChatRequest
      .mockResolvedValueOnce({ response: toolCallSse([{ id: "call-1", name: "run_playbook", args: { playbookId: "pb-1" } }], "trying"), providerType: "OPENAI", startTime: Date.now() })
      .mockResolvedValueOnce({ response: toolCallSse([{ id: "call-2", name: "restart_service", args: { serverId: "srv-1", serviceName: "nginx", reason: "restart" } }], "Please approve restarting nginx."), providerType: "OPENAI", startTime: Date.now() });

    await (await createAiChatResponse({ session, reloadSession: async () => session, body: { conversationId: "conv-1", content: "deploy" }, locale: "en" })).text();
    const refusal = recorded.find((entry) => entry.role === "tool" && entry.toolCallId === "call-1")!;
    expect(JSON.parse(refusal.content)).toMatchObject({ success: false, data: null, nonDisclosing: true });

    const reloaded = await getConversationById("conv-1", session);
    const lastAssistant = reloaded.messages.filter((entry) => entry.role === "assistant").at(-1)!;
    expect(lastAssistant.content).toBe("Please approve restarting nginx.");
    expect(lastAssistant.hostedActions.map((card) => card.id)).toEqual(["act-restart-1"]);

    const card = recorded.flatMap((entry) => entry.hostedActions).find((entry) => entry.id === "act-restart-1")!;
    card.status = "COMPLETED";
    card.completedAt = now;
    mocks.claimContinuationGeneration.mockResolvedValueOnce({ id: "m-user-1", leaseToken: "lease-2" });
    mocks.sendChatRequest.mockResolvedValueOnce({ response: sse("Nginx restarted cleanly."), providerType: "OPENAI", startTime: Date.now() });
    const continued = await createAiContinueResponse({ session, reloadSession: async () => session, conversationId: "conv-1", locale: "en" });
    expect(await continued.text()).toContain("Nginx restarted cleanly.");
  });
});

/* ── P2-3 ───────────────────────────────────────────────────────────── */

describe("P2-3 pre-card errors are bound to what they disclose", () => {
  const server = { ...endpoint("srv-1"), sshKey: null } as never;

  it("binds config probe refusals and transport errors to the server with the connect capability", async () => {
    mocks.runHostedServerCommand.mockResolvedValueOnce({ ok: true, transport: "ssh", result: { stdout: 'VCH_CONFIG_PROBE {"ok":false,"error":"symlinked_path"}\n', stderr: "", exitCode: 0 } });
    await expect(prepareConfigChange({ args: { configPath: "/etc/nginx/nginx.conf", content: "x" }, server, teamId: "team-1", access: {}, locale: "en" }))
      .rejects.toSatisfy((error: unknown) => error instanceof HostedServerDisclosureError && error.capability === "connect" &&
        error.disclosedServers[0]!.id === "srv-1" && !isNonDisclosingHostedError(error));
    mocks.runHostedServerCommand.mockRejectedValueOnce(new BusinessError("SSH error on 10.0.0.11"));
    await expect(prepareConfigChange({ args: { configPath: "/etc/nginx/nginx.conf", content: "x" }, server, teamId: "team-1", access: {}, locale: "en" }))
      .rejects.toSatisfy((error: unknown) => error instanceof HostedServerDisclosureError && error.capability === "connect");
  });

  it("binds a Windows-target refusal to the server (an inventory fact)", async () => {
    mocks.prisma.server.findFirst.mockResolvedValue(endpoint("srv-w", { operatingSystem: "WINDOWS", managementMode: "AGENT" }));
    await expect(createHostedAction({
      conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("read_server_logs")!,
      args: { serverId: "srv-w", logPath: "/var/log/syslog" }, userId: session.userId, session,
    })).rejects.toSatisfy((error: unknown) => error instanceof HostedServerDisclosureError && error.capability === "read" && error.disclosedServers[0]!.id === "srv-w");
  });

  it("forwards generic copy (never the raw text) for an unbound error, and re-checks bound ones on reload", async () => {
    const recorded: StoredMessage[] = [];
    let seq = 0;
    mocks.createMessage.mockImplementation(async (input: { role: string; content: string }) => {
      recorded.push(message(`u-${++seq}`, input.role, input.content));
      return { id: `u-${seq}`, leaseToken: "lease" };
    });
    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Row }) => {
      const id = typeof data.id === "string" ? data.id : `m-${++seq}`;
      recorded.push(message(id, String(data.role), String(data.content ?? ""), { toolCalls: String(data.toolCalls ?? "[]"), toolCallId: (data.toolCallId as string) ?? null, imageUrls: String(data.imageUrls ?? "[]") }));
      return { id };
    });
    mocks.prisma.aiConversation.findFirst.mockImplementation(async () => ({
      id: "conv-1", systemPrompt: null, enableVision: false, hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null,
      pinnedServerIds: [], provider: { id: "prov-1", type: "OPENAI", name: "p" }, model: "m", temperature: 0.7, maxTokens: 100, topP: 1,
      frequencyPenalty: 0, presencePenalty: 0, createdAt: now, updatedAt: now, messages: [...recorded].reverse(),
    }));
    mocks.prisma.server.findFirst.mockRejectedValueOnce(new Error("relation servers: host 10.9.9.9 unreachable"));
    mocks.sendChatRequest
      .mockResolvedValueOnce({ response: toolCallSse([{ id: "call-1", name: "restart_service", args: { serverId: "srv-1", serviceName: "nginx", reason: "r" } }]), providerType: "OPENAI", startTime: Date.now() })
      .mockResolvedValueOnce({ response: sse("It failed."), providerType: "OPENAI", startTime: Date.now() });
    const body = await (await createAiChatResponse({ session, reloadSession: async () => session, body: { conversationId: "conv-1", content: "restart" }, locale: "en" })).text();
    expect(body).not.toContain("10.9.9.9");
    expect(JSON.stringify(mocks.sendChatRequest.mock.calls[1]![0].messages)).not.toContain("10.9.9.9");
    expect(JSON.stringify(recorded)).not.toContain("10.9.9.9");
    expect(JSON.stringify(mocks.sendChatRequest.mock.calls[1]![0].messages)).toContain("Unknown error");
  });
});

/* ── P2-11 ──────────────────────────────────────────────────────────── */

describe("P2-11 a rejected card settles the turn", () => {
  it("sets completedAt with the rejection and its reply", async () => {
    mocks.prisma.aiHostedAction.findUniqueOrThrow.mockResolvedValue(action("act-1", { status: "REJECTED", errorMessage: "no" }));
    await rejectHostedAction("act-1", session, "no");
    expect(mocks.prisma.aiHostedAction.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "REJECTED", completedAt: expect.any(Date) }),
    }));
  });

  it("lets /continue claim a turn whose legacy rejected card has its reply but no completion time", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([{ updatedAt: now }]);
    mocks.prisma.aiMessage.findMany.mockResolvedValue([]);
    mocks.prisma.aiMessage.findFirst.mockResolvedValueOnce({ id: "a1", role: "assistant" }).mockResolvedValueOnce({ id: "u1" });
    mocks.prisma.aiHostedAction.findMany.mockResolvedValue([{ id: "act-1", status: "REJECTED", toolCallId: "call-1", completedAt: null }]);
    mocks.prisma.aiMessage.count.mockResolvedValue(1);
    await expect(claimContinuationGeneration({ conversationId: "conv-1", expectedUpdatedAt: now, expectedAssistantMessageId: "a1" }))
      .resolves.toMatchObject({ id: "u1" });
  });

  it("repairs legacy rejected rows in the maintenance sweep", async () => {
    mocks.prisma.aiHostedAction.findMany.mockResolvedValue([{ ...action("act-1", { status: "REJECTED", completedAt: null, errorMessage: "no" }), toolCallId: "call-1" }]);
    mocks.prisma.aiMessage.updateMany.mockResolvedValue({ count: 1 });
    expect(await recoverInterruptedHostedActions(now)).toEqual({ recovered: 1 });
    expect(mocks.prisma.aiHostedAction.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "act-1", status: "REJECTED", completedAt: null }), data: { completedAt: now },
    }));
    expect(mocks.prisma.aiMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { content: expect.stringContaining('"status":"REJECTED"') },
    }));
  });
});
