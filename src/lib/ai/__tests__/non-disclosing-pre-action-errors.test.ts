/**
 * Round 7 Opus (`effort: max`) Convergence Gate regression tests:
 * - Fixed-text pre-action errors from `createHostedAction` (e.g. `noServerSpecified`,
 *   `invalidActionParameters`, `multiTargetExclusive`, `windowsToolUnsupported`,
 *   `playbookNotFoundOrOutsideTeamScope`) throw `HostedNonDisclosingError` so
 *   `chat-orchestrator` records `{ nonDisclosing: true }`, keeping subsequent
 *   approval cards visible in `getConversationById` and allowing `/continue`
 *   (`createAiContinueResponse`) to succeed instead of returning 409.
 * - Unmarked pre-action errors (such as a `prepareConfigChange` transport
 *   `BusinessError`) are recorded WITHOUT `nonDisclosing: true` and fail closed
 *   in `getConversationById` (withholding the rest of the turn).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  sendChatRequest: vi.fn(),
  buildKnowledgeContextForPrompt: vi.fn(),
  createMessage: vi.fn(),
  claimContinuationGeneration: vi.fn(),
  prepareConfigChange: vi.fn(),
  prisma: {
    aiConversation: { findFirst: vi.fn() },
    aiHostedAction: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    aiMessage: { create: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    server: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    playbook: { findFirst: vi.fn(), findMany: vi.fn() },
    approvalPolicy: { findMany: vi.fn() },
    runtimeSetting: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/ai/chat-generation", () => ({
  assertChatGeneration: vi.fn(async () => undefined),
  finishChatGeneration: vi.fn(async () => undefined),
  withChatGeneration: (_c: string, _u: string, write: (tx: typeof mocks.prisma) => unknown) => write(mocks.prisma),
}));
vi.mock("@/lib/ai/knowledge", () => ({
  buildKnowledgeContextForPrompt: mocks.buildKnowledgeContextForPrompt,
}));
vi.mock("@/lib/ai/hosted-config-change", () => ({
  prepareConfigChange: mocks.prepareConfigChange,
}));
vi.mock("@/lib/ai/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/service")>();
  return {
    ...actual,
    createMessage: mocks.createMessage,
    claimContinuationGeneration: mocks.claimContinuationGeneration,
    sendChatRequest: mocks.sendChatRequest,
  };
});

import { createAiChatResponse, createAiContinueResponse } from "@/lib/ai/chat-orchestrator";
import { HostedNonDisclosingError, isNonDisclosingHostedError } from "@/lib/ai/hosted-helpers";
import { createHostedAction } from "@/lib/ai/hosted-service";
import { getToolByName } from "@/lib/ai/hosted-tools";
import { getConversationById } from "@/lib/ai/service-crud";

const now = new Date("2026-12-01T00:00:00Z");

const session: SessionPayload = {
  userId: "u1",
  username: "operator",
  roles: [],
  mustChangePassword: false,
  currentTeamId: "team-1",
  permissions: ["ai:chat", "server:read", "server:ssh", "command:create", "playbook:run"],
};

function toolCallSse(toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>, content = ""): Response {
  const chunks: string[] = [];
  if (content) chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  toolCalls.forEach((tc, index) => {
    chunks.push(
      `data: ${JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }],
      })}\n\n`,
    );
  });
  chunks.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""));
}

function textSse(content: string): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n",
  );
}

describe("Round 7 Opus max convergence fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.buildKnowledgeContextForPrompt.mockResolvedValue({ context: "" });
    mocks.prisma.approvalPolicy.findMany.mockResolvedValue([]);
    mocks.prisma.runtimeSetting.findUnique.mockResolvedValue(null);
    mocks.prisma.aiHostedAction.findMany.mockResolvedValue([]);
    mocks.prisma.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.$transaction.mockImplementation(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) => fn(mocks.prisma));
  });

  it("marks fixed-text pre-action errors from createHostedAction as HostedNonDisclosingError while leaving transport BusinessErrors unmarked", async () => {
    const restartTool = getToolByName("restart_service")!;
    mocks.prisma.server.findMany.mockResolvedValue([]);
    await expect(
      createHostedAction({
        conversationId: "conv-1",
        messageId: "m-1",
        toolCallId: "call-1",
        tool: restartTool,
        args: { serverQuery: "prod-nginx", serviceName: "nginx", reason: "restart nginx" },
        userId: session.userId,
        session,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BusinessError);
      expect(err).toBeInstanceOf(HostedNonDisclosingError);
      expect(isNonDisclosingHostedError(err)).toBe(true);
      return true;
    });

    await expect(
      createHostedAction({
        conversationId: "conv-1",
        messageId: "m-1",
        toolCallId: "call-2",
        tool: restartTool,
        args: { unknownArg: 123 },
        userId: session.userId,
        session,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(isNonDisclosingHostedError(err)).toBe(true);
      return true;
    });

    await expect(
      createHostedAction({
        conversationId: "conv-1",
        messageId: "m-1",
        toolCallId: "call-3",
        tool: getToolByName("execute_command")!,
        args: { serverIds: ["srv-1"], serverQuery: "web", command: "uptime", reason: "check" },
        userId: session.userId,
        session,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(isNonDisclosingHostedError(err)).toBe(true);
      return true;
    });

    mocks.prisma.playbook.findFirst.mockResolvedValue(null);
    mocks.prisma.playbook.findMany.mockResolvedValue([]);
    await expect(
      createHostedAction({
        conversationId: "conv-1",
        messageId: "m-1",
        toolCallId: "call-4",
        tool: getToolByName("run_playbook")!,
        args: { playbookName: "missing-playbook" },
        userId: session.userId,
        session,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(isNonDisclosingHostedError(err)).toBe(true);
      return true;
    });

    // A transport BusinessError rethrown by prepareConfigChange must NOT be marked non-disclosing.
    const srv = {
      id: "srv-1",
      name: "web-1",
      host: "10.0.0.11",
      teamId: "team-1",
      operatingSystem: "LINUX",
      managementMode: "DIRECT",
      policyTags: [],
      sshKey: null,
    };
    mocks.prisma.server.findFirst.mockResolvedValue(srv);
    mocks.prepareConfigChange.mockRejectedValueOnce(new BusinessError("SSH transport failed on 10.0.0.11"));
    await expect(
      createHostedAction({
        conversationId: "conv-1",
        messageId: "m-1",
        toolCallId: "call-5",
        tool: getToolByName("modify_config")!,
        args: { serverId: "srv-1", configPath: "/etc/nginx/nginx.conf", content: "worker_processes 1;", reason: "update" },
        userId: session.userId,
        session,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BusinessError);
      expect(isNonDisclosingHostedError(err)).toBe(false);
      return true;
    });
  });

  it("records real noServerSpecified error with nonDisclosing: true so later approval cards stay visible and /continue succeeds (no 409)", async () => {
    const recordedMessages: Array<{
      id: string;
      role: string;
      content: string;
      reasoningContent: string | null;
      toolCalls: string;
      toolCallId: string | null;
      imageUrls: string;
      createdAt: Date;
      hostedActions: Array<Record<string, unknown>>;
    }> = [];
    let msgSeq = 0;

    const baseConversation = {
      id: "conv-1",
      systemPrompt: null,
      enableVision: false,
      hostingEnabled: true,
      automationMode: "ASSISTED",
      automationModeExpiresAt: null,
      pinnedServerIds: [],
      provider: { id: "prov-1", type: "OPENAI", name: "test" },
      model: "gpt-test",
      temperature: 0.7,
      maxTokens: 4096,
      topP: 1,
      frequencyPenalty: 0,
      presencePenalty: 0,
      createdAt: now,
      updatedAt: now,
    };

    mocks.createMessage.mockImplementation(async (input: { role: string; content: string }) => {
      const id = `m-user-${++msgSeq}`;
      recordedMessages.push({
        id,
        role: input.role,
        content: input.content,
        reasoningContent: null,
        toolCalls: "[]",
        toolCallId: null,
        imageUrls: "[]",
        createdAt: now,
        hostedActions: [],
      });
      return { id, leaseToken: "lease-1" };
    });

    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      const id = typeof data.id === "string" ? data.id : `m-${++msgSeq}`;
      recordedMessages.push({
        id,
        role: String(data.role),
        content: String(data.content ?? ""),
        reasoningContent: (data.reasoningContent as string | null | undefined) ?? null,
        toolCalls: String(data.toolCalls ?? "[]"),
        toolCallId: (data.toolCallId as string | null | undefined) ?? null,
        imageUrls: String(data.imageUrls ?? "[]"),
        createdAt: now,
        hostedActions: [],
      });
      return { id };
    });

    // Initial getConversationById for createAiChatResponse
    mocks.prisma.aiConversation.findFirst.mockImplementation(async () => ({
      ...baseConversation,
      messages: [...recordedMessages].reverse(),
    }));

    // Round 1: restart_service with unmatched serverQuery -> real createHostedAction throws noServerSpecified.
    // Round 2: restart_service with valid serverId -> creates PENDING_APPROVAL card.
    const srv = {
      id: "srv-1",
      name: "prod-1",
      host: "10.0.0.11",
      teamId: "team-1",
      operatingSystem: "LINUX",
      osDialect: null,
      managementMode: "DIRECT",
      policyTags: [],
    };
    mocks.prisma.server.findMany
      .mockResolvedValueOnce([]) // resolveServerId exact miss
      .mockResolvedValueOnce([]); // resolveServerId partial miss
    mocks.prisma.server.findFirst.mockResolvedValue(srv);
    mocks.prisma.server.count.mockResolvedValue(1);
    mocks.prisma.$queryRaw.mockResolvedValue([{ hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null }]);

    const createdCard = {
      id: "act-restart-1",
      conversationId: "conv-1",
      messageId: "",
      requesterId: session.userId,
      toolCallId: "call-2",
      teamId: "team-1",
      serverId: "srv-1",
      targetServerIds: [],
      actionType: "restart_service",
      actionName: "Restart service",
      params: JSON.stringify({ serverId: "srv-1", service: "nginx", serverSnapshot: { id: "srv-1", name: "prod-1", host: "10.0.0.11" } }),
      status: "PENDING_APPROVAL",
      riskLevel: "medium",
      effectiveRisk: "medium",
      riskReasons: "[]",
      decisionSource: "policy",
      modeAtDecision: "ASSISTED",
      commandRequestId: null,
      autoApproved: false,
      result: null,
      errorMessage: null,
      createdAt: now,
      approvedAt: null,
      executedAt: null,
      completedAt: null,
    };
    mocks.prisma.aiHostedAction.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      const card = { ...createdCard, messageId: String(data.messageId), params: String(data.params) };
      const ownerMsg = recordedMessages.find((m) => m.id === card.messageId);
      if (ownerMsg) ownerMsg.hostedActions.push(card);
      return card;
    });

    mocks.sendChatRequest
      .mockResolvedValueOnce({
        response: toolCallSse([{ id: "call-1", name: "restart_service", args: { serverQuery: "prod-nginx", serviceName: "nginx", reason: "restart nginx" } }], "trying"),
        providerType: "OPENAI",
        startTime: Date.now(),
      })
      .mockResolvedValueOnce({
        response: toolCallSse([{ id: "call-2", name: "restart_service", args: { serverId: "srv-1", serviceName: "nginx", reason: "restart nginx" } }], "Please approve restarting nginx."),
        providerType: "OPENAI",
        startTime: Date.now(),
      });

    const res = await createAiChatResponse({
      session,
      reloadSession: async () => session,
      body: { conversationId: "conv-1", content: "restart nginx" },
      locale: "en",
    });
    // Consume the SSE stream to completion.
    await res.text();

    // Verify the REAL tool error message written by chat-orchestrator carries nonDisclosing: true.
    const toolErrMsg = recordedMessages.find((m) => m.role === "tool" && m.toolCallId === "call-1");
    expect(toolErrMsg).toBeDefined();
    expect(JSON.parse(toolErrMsg!.content)).toMatchObject({ success: false, data: null, nonDisclosing: true });

    // Now read back through REAL getConversationById (simulating reload and /continue).
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
    const reloaded = await getConversationById("conv-1", session);
    const secondAssistant = reloaded.messages.filter((m) => m.role === "assistant").at(-1)!;
    expect(secondAssistant.content).toBe("Please approve restarting nginx.");
    expect(secondAssistant.hostedActions).toHaveLength(1);
    expect(secondAssistant.hostedActions[0]!.id).toBe("act-restart-1");

    // Simulate user approval settling the card, then call REAL createAiContinueResponse (/continue).
    const cardRef = recordedMessages.flatMap((m) => m.hostedActions).find((a) => a.id === "act-restart-1")!;
    cardRef.status = "COMPLETED";
    cardRef.completedAt = now;
    mocks.claimContinuationGeneration.mockResolvedValueOnce({ id: "m-user-1", leaseToken: "lease-2" });
    mocks.sendChatRequest.mockResolvedValueOnce({
      response: textSse("Nginx restarted cleanly."),
      providerType: "OPENAI",
      startTime: Date.now(),
    });

    const continueRes = await createAiContinueResponse({
      session,
      reloadSession: async () => session,
      conversationId: "conv-1",
      locale: "en",
    });
    const continueSse = await continueRes.text();
    expect(continueSse).toContain("Nginx restarted cleanly.");
  });

  it("keeps unmarked transport BusinessErrors fail-closed in chat-orchestrator and getConversationById", async () => {
    const recordedMessages: Array<{
      id: string;
      role: string;
      content: string;
      reasoningContent: string | null;
      toolCalls: string;
      toolCallId: string | null;
      imageUrls: string;
      createdAt: Date;
      hostedActions: Array<Record<string, unknown>>;
    }> = [];
    let msgSeq = 0;

    const baseConversation = {
      id: "conv-2",
      systemPrompt: null,
      enableVision: false,
      hostingEnabled: true,
      automationMode: "ASSISTED",
      automationModeExpiresAt: null,
      pinnedServerIds: [],
      provider: { id: "prov-1", type: "OPENAI", name: "test" },
      model: "gpt-test",
      temperature: 0.7,
      maxTokens: 4096,
      topP: 1,
      frequencyPenalty: 0,
      presencePenalty: 0,
      createdAt: now,
      updatedAt: now,
    };

    mocks.createMessage.mockImplementation(async (input: { role: string; content: string }) => {
      const id = `m-user-${++msgSeq}`;
      recordedMessages.push({
        id,
        role: input.role,
        content: input.content,
        reasoningContent: null,
        toolCalls: "[]",
        toolCallId: null,
        imageUrls: "[]",
        createdAt: now,
        hostedActions: [],
      });
      return { id, leaseToken: "lease-1" };
    });
    mocks.prisma.aiMessage.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      const id = typeof data.id === "string" ? data.id : `m-${++msgSeq}`;
      recordedMessages.push({
        id,
        role: String(data.role),
        content: String(data.content ?? ""),
        reasoningContent: (data.reasoningContent as string | null | undefined) ?? null,
        toolCalls: String(data.toolCalls ?? "[]"),
        toolCallId: (data.toolCallId as string | null | undefined) ?? null,
        imageUrls: String(data.imageUrls ?? "[]"),
        createdAt: now,
        hostedActions: [],
      });
      return { id };
    });
    mocks.prisma.aiConversation.findFirst.mockImplementation(async () => ({
      ...baseConversation,
      messages: [...recordedMessages].reverse(),
    }));

    const srv = {
      id: "srv-1",
      name: "web-1",
      host: "10.0.0.11",
      teamId: "team-1",
      operatingSystem: "LINUX",
      managementMode: "DIRECT",
      policyTags: [],
      sshKey: null,
    };
    mocks.prisma.server.findFirst.mockResolvedValue(srv);
    mocks.prepareConfigChange.mockRejectedValueOnce(new BusinessError("SSH error: /etc/secret.conf on 10.0.0.11"));

    mocks.sendChatRequest
      .mockResolvedValueOnce({
        response: toolCallSse([{ id: "call-cfg", name: "modify_config", args: { serverId: "srv-1", configPath: "/etc/nginx/nginx.conf", content: "x", reason: "edit" } }]),
        providerType: "OPENAI",
        startTime: Date.now(),
      })
      .mockResolvedValueOnce({
        response: textSse("Transport failed reading /etc/secret.conf on 10.0.0.11"),
        providerType: "OPENAI",
        startTime: Date.now(),
      });

    const res = await createAiChatResponse({
      session,
      reloadSession: async () => session,
      body: { conversationId: "conv-2", content: "edit nginx" },
      locale: "en",
    });
    await res.text();

    const toolErrMsg = recordedMessages.find((m) => m.role === "tool" && m.toolCallId === "call-cfg");
    expect(toolErrMsg).toBeDefined();
    expect(JSON.parse(toolErrMsg!.content)).not.toHaveProperty("nonDisclosing");

    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
    const reloaded = await getConversationById("conv-2", session);
    expect(JSON.stringify(reloaded)).not.toContain("/etc/secret.conf");
    expect(reloaded.messages.filter((m) => m.role === "assistant").at(-1)!.content).toBe("");
  });
});
