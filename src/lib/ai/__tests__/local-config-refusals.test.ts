/**
 * Round 8 Opus (`effort: max`) Convergence Gate regression tests:
 * - Local pre-transport `modify_config` refusals in `prepareConfigChange`
 *   (`configPathRefused` and `invalidActionParameters` for unnormalizable
 *   content such as `[REDACTED_CONFIG_CONTENT]`) throw `HostedNonDisclosingError`
 *   so subsequent approval cards stay visible after reload and `/continue`
 *   succeeds instead of returning 409.
 * - Remote probe refusals (`configPreviewRefused.*`) and transport errors from
 *   `runHostedServerCommand` remain unmarked (fail-closed).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  sendChatRequest: vi.fn(),
  buildKnowledgeContextForPrompt: vi.fn(),
  createMessage: vi.fn(),
  claimContinuationGeneration: vi.fn(),
  runHostedServerCommand: vi.fn(),
  prisma: {
    aiConversation: { findFirst: vi.fn() },
    aiHostedAction: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    aiMessage: { create: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    server: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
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
vi.mock("@/lib/ai/hosted-transport", () => ({
  runHostedServerCommand: mocks.runHostedServerCommand,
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
import { CONFIG_PROBE_MARKER } from "@/lib/ai/hosted-command-builder";
import { prepareConfigChange } from "@/lib/ai/hosted-config-change";
import { HostedNonDisclosingError, isNonDisclosingHostedError } from "@/lib/ai/hosted-helpers";
import { getConversationById } from "@/lib/ai/service-crud";

const now = new Date("2026-12-01T00:00:00Z");

const session: SessionPayload = {
  userId: "u1",
  username: "operator",
  roles: [],
  mustChangePassword: false,
  currentTeamId: "team-1",
  permissions: ["ai:chat", "server:read", "server:ssh", "command:create"],
};

const sampleServer = {
  id: "srv-1",
  name: "prod-1",
  host: "10.0.0.11",
  port: 22,
  username: "root",
  authType: "KEY",
  password: null,
  privateKey: null,
  sshKeyId: null,
  sshKey: null,
  teamId: "team-1",
  operatingSystem: "LINUX",
  osDialect: null,
  managementMode: "DIRECT",
  policyTags: [],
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

describe("Round 8 Opus max convergence fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.buildKnowledgeContextForPrompt.mockResolvedValue({ context: "" });
    mocks.prisma.approvalPolicy.findMany.mockResolvedValue([]);
    mocks.prisma.runtimeSetting.findUnique.mockResolvedValue(null);
    mocks.prisma.aiHostedAction.findMany.mockResolvedValue([]);
    mocks.prisma.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.$transaction.mockImplementation(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) => fn(mocks.prisma));
  });

  it("marks local config path/content refusals as HostedNonDisclosingError while leaving remote probe and transport errors unmarked", async () => {
    for (const args of [
      { configPath: "~/app/config.yml", content: "a: 1", reason: "update" },
      { configPath: "/root/.ssh/authorized_keys", content: "ssh-ed25519 AAAA", reason: "update" },
      { configPath: "/etc/sudoers.d/deploy", content: "deploy ALL=(ALL) NOPASSWD:ALL", reason: "update" },
      { configPath: "/etc/nginx/nginx.conf", content: "[REDACTED_CONFIG_CONTENT]", reason: "update" },
    ]) {
      await expect(
        prepareConfigChange({
          args,
          server: sampleServer as never,
          teamId: "team-1",
          access: { teamId: "team-1" },
          locale: "en",
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(BusinessError);
        expect(err).toBeInstanceOf(HostedNonDisclosingError);
        expect((err as Error).name).toBe("BusinessError");
        expect(isNonDisclosingHostedError(err)).toBe(true);
        return true;
      });
    }
    expect(mocks.runHostedServerCommand).not.toHaveBeenCalled();

    // Remote probe refusal (e.g. symlink on target host) MUST remain unmarked.
    mocks.runHostedServerCommand.mockResolvedValueOnce({
      ok: true,
      transport: "ssh",
      result: {
        stdout: `${CONFIG_PROBE_MARKER} ${JSON.stringify({ ok: false, error: "symlinked_path" })}\n`,
        stderr: "",
        exitCode: 0,
      },
    });
    await expect(
      prepareConfigChange({
        args: { configPath: "/etc/nginx/nginx.conf", content: "worker_processes 1;", reason: "update" },
        server: sampleServer as never,
        teamId: "team-1",
        access: { teamId: "team-1" },
        locale: "en",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BusinessError);
      expect(isNonDisclosingHostedError(err)).toBe(false);
      return true;
    });

    // Transport BusinessError MUST remain unmarked.
    mocks.runHostedServerCommand.mockRejectedValueOnce(new BusinessError("SSH transport error on 10.0.0.11"));
    await expect(
      prepareConfigChange({
        args: { configPath: "/etc/nginx/nginx.conf", content: "worker_processes 1;", reason: "update" },
        server: sampleServer as never,
        teamId: "team-1",
        access: { teamId: "team-1" },
        locale: "en",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BusinessError);
      expect(isNonDisclosingHostedError(err)).toBe(false);
      return true;
    });
  });

  it("keeps a follow-up approval card visible and allows /continue after a local modify_config path refusal", async () => {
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
      id: "conv-cfg-1",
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
    mocks.prisma.server.findFirst.mockResolvedValue(sampleServer);
    mocks.prisma.server.count.mockResolvedValue(1);
    mocks.prisma.$queryRaw.mockResolvedValue([{ hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null }]);
    mocks.runHostedServerCommand.mockResolvedValue({
      ok: true,
      transport: "ssh",
      result: {
        stdout: `${CONFIG_PROBE_MARKER} ${JSON.stringify({ ok: true, exists: false })}\n`,
        stderr: "",
        exitCode: 0,
      },
    });

    const createdCard = {
      id: "act-cfg-1",
      conversationId: "conv-cfg-1",
      messageId: "",
      requesterId: session.userId,
      toolCallId: "call-2",
      teamId: "team-1",
      serverId: "srv-1",
      targetServerIds: [],
      actionType: "modify_config",
      actionName: "Modify config file",
      params: "",
      status: "PENDING_APPROVAL",
      riskLevel: "high",
      effectiveRisk: "high",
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
        response: toolCallSse(
          [{ id: "call-1", name: "modify_config", args: { serverId: "srv-1", configPath: "~/app/config.yml", content: "a: 1", reason: "update" } }],
          "trying",
        ),
        providerType: "OPENAI",
        startTime: Date.now(),
      })
      .mockResolvedValueOnce({
        response: toolCallSse(
          [{ id: "call-2", name: "modify_config", args: { serverId: "srv-1", configPath: "/etc/app/config.yml", content: "a: 1", reason: "update" } }],
          "Please approve updating /etc/app/config.yml.",
        ),
        providerType: "OPENAI",
        startTime: Date.now(),
      });

    const res = await createAiChatResponse({
      session,
      reloadSession: async () => session,
      body: { conversationId: "conv-cfg-1", content: "update config" },
      locale: "en",
    });
    await res.text();

    const toolErrMsg = recordedMessages.find((m) => m.role === "tool" && m.toolCallId === "call-1");
    expect(toolErrMsg).toBeDefined();
    expect(JSON.parse(toolErrMsg!.content)).toMatchObject({ success: false, data: null, nonDisclosing: true });

    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
    const reloaded = await getConversationById("conv-cfg-1", session);
    const secondAssistant = reloaded.messages.filter((m) => m.role === "assistant").at(-1)!;
    expect(secondAssistant.content).toBe("Please approve updating /etc/app/config.yml.");
    expect(secondAssistant.hostedActions).toHaveLength(1);
    expect(secondAssistant.hostedActions[0]!.id).toBe("act-cfg-1");

    const cardRef = recordedMessages.flatMap((m) => m.hostedActions).find((a) => a.id === "act-cfg-1")!;
    cardRef.status = "COMPLETED";
    cardRef.completedAt = now;
    mocks.claimContinuationGeneration.mockResolvedValueOnce({ id: "m-user-1", leaseToken: "lease-2" });
    mocks.sendChatRequest.mockResolvedValueOnce({
      response: textSse("Config updated cleanly."),
      providerType: "OPENAI",
      startTime: Date.now(),
    });

    const continueRes = await createAiContinueResponse({
      session,
      reloadSession: async () => session,
      conversationId: "conv-cfg-1",
      locale: "en",
    });
    expect(await continueRes.text()).toContain("Config updated cleanly.");
  });
});
