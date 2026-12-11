import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";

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

import { createAiChatResponse } from "@/lib/ai/chat-orchestrator";
import { buildAiChatMessagePayload } from "@/lib/ai/chat-message-payload";
import { requestConfigRollback } from "@/lib/ai/hosted-config-rollback";
import {
  actionDisclosure,
  decodeAssistantDisclosure,
  encodeAssistantDisclosure,
  reprojectStoredQueryResult,
  type ServerDisclosureGrants,
} from "@/lib/ai/hosted-disclosure";
import { type HostedEndpointRow } from "@/lib/ai/hosted-endpoint";
import { isNonDisclosingHostedError } from "@/lib/ai/hosted-helpers";
import { getHostedActionLiveStatus, projectHostedActionForViewer, sanitizeStoredActionResult } from "@/lib/ai/hosted-outcome";
import { executeServerlessQuery } from "@/lib/ai/hosted-safe-queries";
import { getPendingActions } from "@/lib/ai/hosted-service";
import { materializeAutomationProposal } from "@/lib/ai/automation-service";
import { getConversationById, listConversations } from "@/lib/ai/service-crud";
import { serializeConversation } from "@/lib/ai/service-serialize";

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
const approver: SessionPayload = {
  ...session, userId: "approver", username: "approver",
  permissions: [...(session.permissions ?? []), "ai:action:approve", "command:approve"],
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

/** A conversation whose rows are the given chronological messages (the database returns them newest first). */
function mockConversation(messages: StoredMessage[], extra: Row = {}) {
  mocks.prisma.aiConversation.findFirst.mockImplementation(async () => ({
    id: "conv-1", title: "t", systemPrompt: null, enableVision: false, hostingEnabled: true, automationMode: "ASSISTED",
    automationModeExpiresAt: null, pinnedServerIds: [], provider: { id: "prov-1", name: "p", type: "OPENAI" }, model: "gpt-test",
    temperature: 0.7, maxTokens: 4096, topP: 1, frequencyPenalty: 0, presencePenalty: 0, createdAt: now, updatedAt: now,
    createdBy: "u1", teamId: "team-1", ...extra,
    messages: [...messages].reverse(),
  }));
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

/* ── P1-5 ───────────────────────────────────────────────────────────── */

describe("P1-5 remote output and previews need read AND connect", () => {
  it("applies one action-aware predicate", () => {
    const grants: ServerDisclosureGrants = { read: new Map([["srv-1", "team-1"]]), connect: new Map() };
    const inventory = { actionType: "list_servers", teamId: "team-1", serverId: null, params: "{}", result: JSON.stringify({ servers: [{ id: "srv-1" }] }) };
    const command = { actionType: "execute_command", teamId: "team-1", serverId: "srv-1", params: JSON.stringify({ serverId: "srv-1" }) };
    expect(actionDisclosure(session, grants, inventory).allVisible).toBe(true);
    expect(actionDisclosure(session, grants, command).allVisible).toBe(false);
    expect(actionDisclosure(session, { ...grants, connect: new Map([["srv-1", "team-1"]]) }, command).allVisible).toBe(true);
  });

  it("withholds stored output from history, pending cards and polling after connect is revoked (read kept)", async () => {
    mockGrants(["srv-1"], []);
    const run = action("act-run", { toolCallId: "call-1", result: JSON.stringify({ commandRequestId: "cmd-1", command: "cat /srv/app/config", stdout: "db_password=hunter2", targets: [{ serverId: "srv-1", stdout: "db_password=hunter2" }] }) });
    const list = action("act-list", { toolCallId: "call-2", actionType: "list_servers", actionName: "List", serverId: null, params: "{}", result: JSON.stringify({ servers: [{ id: "srv-1", name: "web" }] }) });
    mockConversation([
      message("u1", "user", "check"),
      message("a1", "assistant", "", { toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "execute_command", arguments: "{}" } }, { id: "call-2", type: "function", function: { name: "list_servers", arguments: "{}" } }]), hostedActions: [run, list] }),
      message("act-run", "tool", JSON.stringify({ actionId: "act-run", stdout: "db_password=hunter2" }), { toolCallId: "call-1" }),
      message("act-list", "tool", JSON.stringify({ success: true, data: { servers: [{ id: "srv-1", name: "web" }] } }), { toolCallId: "call-2" }),
    ]);
    const conversation = await getConversationById("conv-1", session);
    expect(JSON.stringify(conversation)).not.toContain("hunter2");
    expect(conversation.messages.find((entry) => entry.id === "act-list")!.content).toContain("web");

    mocks.prisma.aiHostedAction.findMany.mockResolvedValue([{ ...run, status: "PENDING_APPROVAL", result: null, message: null }]);
    const [pending] = await getPendingActions(session);
    expect(pending).toMatchObject({ serverId: null, params: "{}" });

    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue({ ...run, commandRequestId: "cmd-1" });
    mocks.prisma.commandRequest.findFirst.mockResolvedValue({ id: "cmd-1", status: "COMPLETED", command: "cat /srv/app/config", origin: "AI_CHAT", riskLevel: "low", decisionSource: null, targets: [] });
    const live = await getHostedActionLiveStatus("act-run", session);
    expect(live!.command!.command).toBe("");
    expect(JSON.stringify(live)).not.toContain("hunter2");
    const targetsWhere = JSON.stringify(mocks.prisma.commandRequest.findFirst.mock.calls[0]![0].select.targets.where);
    expect(targetsWhere).toContain("canConnect");
  });
});

/* ── P1-6 ───────────────────────────────────────────────────────────── */

describe("P1-6 replayed history and knowledge are re-authorized before release", () => {
  function protectedHistory() {
    const run = action("act-0", { toolCallId: "call-0", actionType: "read_file", params: JSON.stringify({ serverId: "srv-1", filePath: "/srv/app/log" }), result: JSON.stringify({ stdout: "token=s3cr3t" }) });
    mockConversation([
      message("u0", "user", "read it"),
      message("a0", "assistant", "", { toolCalls: JSON.stringify([{ id: "call-0", type: "function", function: { name: "read_file", arguments: "{}" } }]), hostedActions: [run] }),
      message("act-0", "tool", JSON.stringify({ success: true, data: { stdout: "token=s3cr3t" } }), { toolCallId: "call-0" }),
      message("a0b", "assistant", "It contains a token.", { imageUrls: encodeAssistantDisclosure({ actions: ["act-0"], servers: [], knowledgeBases: [] }) }),
    ]);
    mockGrants(["srv-1"]);
    mocks.createMessage.mockResolvedValue({ id: "u-new", toolCallId: "lease" });
    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "assistant-new", ...data }));
  }

  it("holds the reply and persists nothing when access is revoked while it is generated", async () => {
    protectedHistory();
    mocks.sendChatRequest.mockResolvedValueOnce({ response: sse("The token is s3cr3t."), providerType: "OPENAI", startTime: Date.now() });
    let calls = 0;
    const revoked = { ...session, permissions: (session.permissions ?? []).filter((permission) => permission !== "server:read") };
    const response = await createAiChatResponse({
      session, reloadSession: async () => (++calls === 1 ? session : revoked), body: { conversationId: "conv-1", content: "repeat it" }, locale: "en",
    });
    const body = await response.text();
    expect(body).not.toContain("s3cr3t");
    expect(mocks.prisma.aiMessage.create).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ content: "The token is s3cr3t." }) }));
  });

  it("refuses to submit knowledge excerpts the viewer may no longer read", async () => {
    mockConversation([]);
    mocks.createMessage.mockResolvedValue({ id: "u-new", toolCallId: "lease" });
    mocks.buildKnowledgeContextForPrompt.mockResolvedValue({ context: "[KB1] runbook", hits: [{ knowledgeBaseId: "kb-1" }] });
    mocks.prisma.knowledgeBase.findMany.mockResolvedValue([]);
    await expect(createAiChatResponse({ session, reloadSession: async () => session, body: { conversationId: "conv-1", content: "how?" }, locale: "en" }))
      .rejects.toMatchObject({ name: "ForbiddenError" });
    expect(mocks.sendChatRequest).not.toHaveBeenCalled();
  });

  it("streams unprotected replies as before and records an empty source set", async () => {
    mockConversation([]);
    mocks.createMessage.mockResolvedValue({ id: "u-new", toolCallId: "lease" });
    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "assistant-new", ...data }));
    mocks.sendChatRequest.mockResolvedValueOnce({ response: sse("hello"), providerType: "OPENAI", startTime: Date.now() });
    const body = await (await createAiChatResponse({ session, reloadSession: async () => session, body: { conversationId: "conv-1", content: "hi" }, locale: "en" })).text();
    expect(body).toContain('"content":"hello"');
    const stored = mocks.prisma.aiMessage.create.mock.calls.map((call) => call[0].data).find((data: Row) => data.role === "assistant")!;
    expect(decodeAssistantDisclosure(String(stored.imageUrls))).toEqual({ actions: [], servers: [], knowledgeBases: [] });
  });
});

/* ── P1-7 ───────────────────────────────────────────────────────────── */

describe("P1-7 a later turn cannot re-expose a withheld result", () => {
  const run = action("act-1", { serverId: "srv-2", actionType: "read_file", params: JSON.stringify({ serverId: "srv-2", filePath: "/srv/app/env.txt" }), result: JSON.stringify({ stdout: "API_TOKEN=abc" }) });
  const call = JSON.stringify([{ id: "call-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ serverId: "srv-2", filePath: "/srv/app/env.txt" }) } }]);
  const thread = (laterEnvelope: string) => [
    message("u1", "user", "read the env"),
    message("a1", "assistant", "", { toolCalls: call, hostedActions: [run], imageUrls: encodeAssistantDisclosure({ actions: [], servers: [], knowledgeBases: [] }) }),
    message("act-1", "tool", JSON.stringify({ success: true, data: { stdout: "API_TOKEN=abc" } }), { toolCallId: "call-1" }),
    message("a2", "assistant", "The token is abc.", { imageUrls: encodeAssistantDisclosure({ actions: ["act-1"], servers: [], knowledgeBases: [] }) }),
    message("u2", "user", "say it again"),
    message("a3", "assistant", "Again: abc.", { imageUrls: laterEnvelope }),
    message("u3", "user", "unrelated"),
    message("a4", "assistant", "Unrelated answer.", { imageUrls: encodeAssistantDisclosure({ actions: [], servers: [], knowledgeBases: [] }) }),
  ];

  it("re-checks every recorded source across turns", async () => {
    mockGrants([]);
    mockConversation(thread(encodeAssistantDisclosure({ actions: ["act-1"], servers: [], knowledgeBases: [] })));
    const conversation = await getConversationById("conv-1", session);
    const text = (id: string) => conversation.messages.find((entry) => entry.id === id)!.content;
    expect(text("a2")).toBe("");
    expect(text("a3")).toBe("");
    expect(text("a4")).toBe("Unrelated answer.");
    expect(JSON.stringify(conversation)).not.toContain("abc");
    // The provider history built from it carries none of the withheld replies.
    const payload = buildAiChatMessagePayload({ body: { content: "next" }, conv: conversation, isVisionCapable: false, locale: "en" });
    expect(JSON.stringify(payload.historyMessages)).not.toContain("abc");
    expect(JSON.stringify(payload.historyMessages)).toContain("Unrelated answer.");
  });

  it("fails closed for a legacy reply after a withheld turn, on this page and across pages", async () => {
    mockGrants([]);
    mockConversation(thread("[]"));
    const conversation = await getConversationById("conv-1", session);
    expect(conversation.messages.find((entry) => entry.id === "a3")!.content).toBe("");
    // A later page that starts after the withheld turn still knows about it.
    const page = thread("[]").slice(4);
    mockConversation(page);
    mocks.prisma.aiHostedAction.findMany.mockImplementation(async (args: { where?: Row }) => (args?.where && "OR" in args.where ? [run] : []));
    const later = await getConversationById("conv-1", session, { createdAt: now, id: "zz" });
    expect(later.messages.find((entry) => entry.id === "a3")!.content).toBe("");
    expect(later.messages.find((entry) => entry.id === "a4")!.content).toBe("Unrelated answer.");
  });

  it("records the replayed sources on every reply it persists", async () => {
    const visibleRun = action("act-0", { toolCallId: "call-0", actionType: "list_servers", serverId: null, params: "{}", result: JSON.stringify({ servers: [{ id: "srv-1" }] }) });
    mockConversation([
      message("u0", "user", "list"),
      message("a0", "assistant", "", { toolCalls: JSON.stringify([{ id: "call-0", type: "function", function: { name: "list_servers", arguments: "{}" } }]), hostedActions: [visibleRun] }),
      message("act-0", "tool", JSON.stringify({ success: true, data: { servers: [{ id: "srv-1" }] } }), { toolCallId: "call-0" }),
    ]);
    mockGrants(["srv-1"]);
    mocks.createMessage.mockResolvedValue({ id: "u-new", toolCallId: "lease" });
    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "assistant-new", ...data }));
    mocks.sendChatRequest.mockResolvedValueOnce({ response: sse("One server."), providerType: "OPENAI", startTime: Date.now() });
    const body = await (await createAiChatResponse({ session, reloadSession: async () => session, body: { conversationId: "conv-1", content: "again" }, locale: "en" })).text();
    expect(body).toContain("One server.");
    const stored = mocks.prisma.aiMessage.create.mock.calls.map((entry) => entry[0].data).find((data: Row) => data.role === "assistant")!;
    expect(decodeAssistantDisclosure(String(stored.imageUrls))).toMatchObject({ actions: ["act-0"] });
  });
});

/* ── P1-8 ───────────────────────────────────────────────────────────── */

describe("P1-8 another author's template bodies stay theirs", () => {
  const templates = [
    { id: "t-builtin", name: "restart", description: null, command: "systemctl restart {{service}}", rollbackCommand: null, variables: ["service"], tags: [], isBuiltin: true, createdById: null },
    { id: "t-other", name: "deploy", description: null, command: "curl -H 'Authorization: Bearer other-secret' https://x", rollbackCommand: "rollback other-secret", variables: [], tags: [], isBuiltin: false, createdById: "u2" },
    { id: "t-own", name: "mine", description: null, command: "echo mine", rollbackCommand: null, variables: [], tags: [], isBuiltin: false, createdById: "u1" },
  ];

  it("blanks them in list_command_templates and records each author", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue(templates);
    const result = await executeServerlessQuery({ actionType: "list_command_templates", params: {} }, session, "en");
    const listed = (result!.data as { templates: Row[] }).templates;
    expect(JSON.stringify(listed)).not.toContain("other-secret");
    expect(listed.find((entry) => entry.id === "t-other")).toMatchObject({ command: "", rollbackCommand: null, createdById: "u2" });
    expect(listed.find((entry) => entry.id === "t-own")).toMatchObject({ command: "echo mine" });
    expect(listed.find((entry) => entry.id === "t-builtin")).toMatchObject({ command: "systemctl restart {{service}}" });
    const forApprover = await executeServerlessQuery({ actionType: "list_command_templates", params: {} }, approver, "en");
    expect(JSON.stringify(forApprover!.data)).toContain("other-secret");
  });

  it("never renders or materializes another author's template into a proposal", async () => {
    mocks.prisma.commandTemplate.findFirst.mockResolvedValue(templates[1]);
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-1", name: "a", host: "h", teamId: "team-1", operatingSystem: "LINUX" }]);
    const plan = { name: "x", plan: "y", reason: "z", executionMode: "now", targetScope: "selected", serverIds: ["srv-1"], templateId: "t-other", approvalMode: "every_run" };
    await expect(materializeAutomationProposal(plan, session)).rejects.toSatisfy((error: unknown) => isNonDisclosingHostedError(error));
    await expect(materializeAutomationProposal(plan, approver)).resolves.toMatchObject({ command: templates[1]!.command });
  });

  it("re-projects stored listings on replay for whoever reads them now", async () => {
    const stored = JSON.stringify({ success: true, data: { templates: [{ ...templates[1] }, { ...templates[1], id: "legacy", createdById: undefined }] } });
    expect(reprojectStoredQueryResult("list_command_templates", stored, session)).not.toContain("other-secret");
    expect(reprojectStoredQueryResult("list_command_templates", stored, approver)).toContain("other-secret");
    const list = action("act-tpl", { actionType: "list_command_templates", actionName: "List", serverId: null, params: "{}", toolCallId: "call-1", result: JSON.stringify({ templates: [templates[1]] }) });
    mockConversation([
      message("u1", "user", "templates?"),
      message("a1", "assistant", "", { toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "list_command_templates", arguments: "{}" } }]), hostedActions: [list] }),
      message("act-tpl", "tool", stored, { toolCallId: "call-1" }),
    ]);
    const conversation = await getConversationById("conv-1", session);
    expect(JSON.stringify(conversation)).not.toContain("other-secret");
  });
});

/* ── P2-1 ───────────────────────────────────────────────────────────── */

describe("P2-1 partially visible results come from an allowlist", () => {
  it("drops the command copy, first-target fields and totals over hidden targets", () => {
    const raw = JSON.stringify({
      commandRequestId: "cmd-1", status: "COMPLETED", executed: true, command: "deploy --token=xyz", exitCode: 0, stdout: "hidden-first-target", stderr: "",
      targets: [{ serverId: "srv-a", stdout: "hidden-first-target", status: "COMPLETED" }, { serverId: "srv-b", stdout: "visible", status: "FAILED", skipReason: null }],
      rollout: { canaryFirst: true, maxConcurrency: 2, stopOnFailure: true, total: 2, completed: 1, failed: 1, haltReason: "srv-a failed: hidden detail", haltedAt: "2026" },
    });
    const projected = JSON.parse(sanitizeStoredActionResult(raw, new Set(["srv-b"]))!);
    expect(projected).not.toHaveProperty("command");
    expect(projected).not.toHaveProperty("exitCode");
    expect(projected.stdout).toBeNull();
    expect(projected.targets).toEqual([{ serverId: "srv-b", stdout: "visible", status: "FAILED", skipReason: null }]);
    expect(projected.rollout).toMatchObject({ total: 1, completed: 0, failed: 1, haltReason: null, haltedAt: null });
    expect(JSON.stringify(projected)).not.toMatch(/xyz|hidden/);
    // A result of an action not wholly visible keeps identifiers and outcome only.
    const automation = JSON.parse(sanitizeStoredActionResult(JSON.stringify({ kind: "command_request", commandRequestId: "c", command: "secret-cmd", targetCount: 3 }), new Set(["srv-b"]))!);
    expect(automation).toEqual({ kind: "command_request", commandRequestId: "c", stdout: null, stderr: null, redacted: true });
    // Nothing hidden: unchanged.
    expect(sanitizeStoredActionResult(raw, new Set(["srv-a", "srv-b"]), undefined, { allVisible: true })).toBe(raw);
  });
});

/* ── P2-2 ───────────────────────────────────────────────────────────── */

describe("P2-2 a withheld action or reply withholds its call's arguments", () => {
  it("redacts the arguments of the bound call in history and in the provider replay", async () => {
    mockGrants([]);
    const run = action("act-1", { serverId: "srv-hidden", actionType: "read_file", toolCallId: "call-1", params: JSON.stringify({ serverId: "srv-hidden" }) });
    const args = JSON.stringify({ serverId: "srv-hidden", filePath: "/srv/secret-app/credentials.txt" });
    mockConversation([
      message("u1", "user", "read"),
      message("a1", "assistant", "Reading it.", { toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "read_file", arguments: args } }]), hostedActions: [run], imageUrls: encodeAssistantDisclosure({ actions: [], servers: [], knowledgeBases: [] }) }),
      message("act-1", "tool", JSON.stringify({ success: true, data: { stdout: "x" } }), { toolCallId: "call-1" }),
    ]);
    const conversation = await getConversationById("conv-1", session);
    const assistant = conversation.messages.find((entry) => entry.id === "a1")!;
    expect(assistant.content).toBe("Reading it.");
    expect(JSON.parse(assistant.toolCalls)[0]).toMatchObject({ id: "call-1", function: { arguments: JSON.stringify({ redacted: true }) } });
    expect(JSON.stringify(conversation)).not.toContain("secret-app");
    const payload = buildAiChatMessagePayload({ body: { content: "next" }, conv: conversation, isVisionCapable: false, locale: "en" });
    expect(JSON.stringify(payload.historyMessages)).not.toContain("secret-app");
  });

  it("pairs a reply only with a call of its own assistant message", () => {
    const stranger = { id: "act-other", toolCallId: "call-1" };
    const conv = {
      systemPrompt: null,
      messages: [
        message("u1", "user", "q"),
        message("a1", "assistant", "", { toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "list_servers", arguments: "{}" } }]) }),
        message("act-other", "tool", JSON.stringify({ actionId: "act-other", data: "belongs elsewhere" }), { toolCallId: "call-1" }),
        message("a9", "assistant", "", { hostedActions: [stranger] }),
      ],
    } as unknown as Parameters<typeof buildAiChatMessagePayload>[0]["conv"];
    const payload = buildAiChatMessagePayload({ body: { content: "next" }, conv, isVisionCapable: false, locale: "en" });
    expect(JSON.stringify(payload.historyMessages)).not.toContain("belongs elsewhere");
  });
});

/* ── P2-4 ───────────────────────────────────────────────────────────── */

describe("P2-4 another creator's schedule lastResult is withheld", () => {
  it("projects the listing and re-projects it on replay", async () => {
    const base = { name: "n", cronExpression: "0 3 * * *", status: "ACTIVE", nextRunAt: null, lastRunAt: null, command: "x", reason: null, plan: null, verificationCommand: null, rollbackCommand: null };
    mocks.listScheduledTasks.mockResolvedValue([
      { ...base, id: "t-other", createdById: "u2", lastResult: "Exit 0: db_password=hunter2" },
      { ...base, id: "t-own", createdById: "u1", lastResult: "Exit 0: mine" },
    ]);
    const result = await executeServerlessQuery({ actionType: "list_scheduled_tasks", params: {} }, session, "en");
    const tasks = (result!.data as { tasks: Row[] }).tasks;
    expect(tasks.find((task) => task.id === "t-other")).toMatchObject({ lastResult: null, createdById: "u2" });
    expect(tasks.find((task) => task.id === "t-own")).toMatchObject({ lastResult: "Exit 0: mine" });
    const stored = JSON.stringify({ tasks: [{ id: "t-other", createdById: "u2", lastResult: "Exit 0: db_password=hunter2" }, { id: "legacy", lastResult: "legacy-output" }] });
    expect(reprojectStoredQueryResult("list_scheduled_tasks", stored, session)).not.toMatch(/hunter2|legacy-output/);
    expect(reprojectStoredQueryResult("list_scheduled_tasks", stored, approver)).toContain("hunter2");
  });
});

/* ── P2-8 ───────────────────────────────────────────────────────────── */

describe("P2-8 mutation responses use the live-authorized projection", () => {
  it("answers another user's card with a receipt and projects the requester's own", async () => {
    const card = action("act-1", { requesterId: "u1", serverId: "srv-1", targetServerIds: ["srv-1"], params: JSON.stringify({ serverId: "srv-1", command: "uptime" }) });
    expect(await projectHostedActionForViewer(card as never, approver)).toEqual({ id: "act-1", status: "COMPLETED" });
    mockGrants(["srv-1"], []);
    const own = await projectHostedActionForViewer(card as never, session) as Row;
    expect(own.serverId).toBeNull();
    expect(own.params).toBe("{}");
  });

  it("projects the card a rollback request answers with", async () => {
    const source = action("act-src", {
      actionType: "modify_config", requesterId: "u1", serverId: "srv-1", status: "COMPLETED", messageId: "a1",
      params: JSON.stringify({ configPath: "/etc/app.conf" }),
      result: JSON.stringify({ configChange: { status: "applied", backupId: "cfg_0123456789abcdef", path: "/etc/app.conf", afterSha256: "e".repeat(64) } }),
    });
    mocks.prisma.aiHostedAction.findFirst.mockImplementation(async (args: { where?: Row }) =>
      (args?.where as { actionType?: string } | undefined)?.actionType === "rollback_config"
        ? action("act-open", { actionType: "rollback_config", requesterId: "u1", serverId: "srv-1", status: "PENDING_APPROVAL", params: JSON.stringify({ serverId: "srv-1", configPath: "/etc/app.conf", backupId: "cfg_0123456789abcdef" }) })
        : source);
    mocks.prisma.server.findFirst.mockResolvedValue(endpoint("srv-1"));
    mockGrants([], []);
    const result = await requestConfigRollback("act-src", session);
    expect(result.created).toBe(false);
    expect(result.action).toMatchObject({ id: "act-open", serverId: null, params: "{}" });
  });
});

/* ── P2-9 ───────────────────────────────────────────────────────────── */

describe("P2-9 pins are disclosed only while readable", () => {
  it("filters API responses and the provider prompt, but keeps the stored set for execution scoping", async () => {
    mockGrants(["srv-visible"]);
    mocks.prisma.aiConversation.findMany.mockResolvedValue([{ id: "conv-1", pinnedServerIds: ["srv-visible", "srv-hidden"], createdAt: now, updatedAt: now, automationModeExpiresAt: null }]);
    const [listed] = await listConversations(session);
    expect(listed!.pinnedServerIds).toEqual(["srv-visible"]);
    mockConversation([], { pinnedServerIds: ["srv-visible", "srv-hidden"] });
    const conversation = await getConversationById("conv-1", session);
    expect(conversation.pinnedServerIds).toEqual(["srv-visible", "srv-hidden"]);
    expect(serializeConversation(conversation).pinnedServerIds).toEqual(["srv-visible"]);
    expect(serializeConversation(conversation)).not.toHaveProperty("disclosedPinnedServerIds");
    mocks.createMessage.mockResolvedValue({ id: "u-new", toolCallId: "lease" });
    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "assistant-new", ...data }));
    mocks.sendChatRequest.mockResolvedValueOnce({ response: sse("ok"), providerType: "OPENAI", startTime: Date.now() });
    await (await createAiChatResponse({ session, reloadSession: async () => session, body: { conversationId: "conv-1", content: "hi" }, locale: "en" })).text();
    const prompt = String(mocks.sendChatRequest.mock.calls[0]![0].messages[0].content);
    expect(prompt).toContain("srv-visible");
    expect(prompt).not.toContain("srv-hidden");
  });
});
