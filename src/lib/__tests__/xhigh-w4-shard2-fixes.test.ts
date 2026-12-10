/**
 * Workstream W4 — Fresh Full Audit Shard 2 (+ Opus R9 P2-1) regression tests.
 *
 * R9-1  run_playbook local scope refusals are non-disclosing (later cards stay visible, /continue works).
 * P1-1  a playbook edited after its proposal never runs: definition digest compared under the queue lock.
 * P1-2  a reviewed command never runs on a repointed server: endpoint fingerprints re-read FOR SHARE.
 * P1-3  playbooks and schedule resumes honour the strictest PLAN_ONLY ceiling of their real targets.
 * P1-4  playbook risk is classified on the rendered commands, per target operating system.
 * P1-5  one action-aware predicate: remote output/previews need read AND connect.
 * P1-6  replayed history / knowledge is re-authorized before submission, persistence and release.
 * P1-7  replies record their sources; later turns and pages re-check them (legacy replies fail closed).
 * P1-8  another author's template bodies are blanked, never materialized, and re-projected on replay.
 * P1-9  recursive search prunes every protected tree and checks each file before reading it.
 * P2-1  partially visible results are rebuilt from an allowlist (no command copy, recomputed totals).
 * P2-2  a withheld action/reply withholds its call's arguments too.
 * P2-3  pre-card errors are bound to their servers (inventory vs probe facts); unbound errors become generic.
 * P2-4  another creator's schedule lastResult is withheld (and re-projected on replay).
 * P2-5  approval requires the critical acknowledgement on every branch, before any claim.
 * P2-6  the 6-mutation budget is counted durably against the real user turn.
 * P2-7  a protected file is restored with 0600, never the backup's original mode.
 * P2-8  decision/rollback responses go through the live-authorized projection (receipts for others' cards).
 * P2-9  pinned servers are disclosed only while readable; the stored set still scopes execution.
 * P2-10 a key-only provider update needs (and atomically checks) the endpoint precondition.
 * P2-11 rejecting a card settles it, and legacy rejected rows no longer block /continue.
 * P2-12 a schedule-resume card freezes the reviewed revision and approval mode.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { buildAiChatMessagePayload } from "@/lib/ai/chat-message-payload";
import { buildCommand } from "@/lib/ai/hosted-command-builder";
import { applyHostedCronChange, scheduledTaskRevisionSha256 } from "@/lib/ai/hosted-cron";
import { prepareConfigChange } from "@/lib/ai/hosted-config-change";
import { requestConfigRollback } from "@/lib/ai/hosted-config-rollback";
import {
  actionDisclosure,
  decodeAssistantDisclosure,
  encodeAssistantDisclosure,
  reprojectStoredQueryResult,
  type ServerDisclosureGrants,
} from "@/lib/ai/hosted-disclosure";
import { assertFrozenHostedEndpoints, hostedEndpointFingerprint, type HostedEndpointRow } from "@/lib/ai/hosted-endpoint";
import { HostedServerDisclosureError, isNonDisclosingHostedError } from "@/lib/ai/hosted-helpers";
import { getHostedActionLiveStatus, projectHostedActionForViewer, sanitizeStoredActionResult } from "@/lib/ai/hosted-outcome";
import { executeServerlessQuery } from "@/lib/ai/hosted-safe-queries";
import {
  approveHostedAction,
  confirmHostedAction,
  createHostedAction,
  executeAutoHostedCommandAction,
  getPendingActions,
  recoverInterruptedHostedActions,
  rejectHostedAction,
} from "@/lib/ai/hosted-service";
import { getToolByName } from "@/lib/ai/hosted-tools";
import { materializeAutomationProposal } from "@/lib/ai/automation-service";
import { updateProviderSchema } from "@/lib/ai/schema";
import { getConversationById, listConversations, updateProvider } from "@/lib/ai/service-crud";
import { claimContinuationGeneration } from "@/lib/ai/service-runtime";
import { serializeConversation } from "@/lib/ai/service-serialize";
import { countTurnAutomaticMutations } from "@/lib/ai/turn-budget";
import { MAX_MUTATING_STEPS_ANY_MODE, MAX_MUTATING_STEPS_FULL_AUTO } from "@/lib/ai/execution-mode";
import {
  playbookDefinitionSha256,
  playbookRiskInputsSha256,
  renderPlaybookCommand,
  renderPlaybookCommands,
} from "@/lib/playbook/execution-definition";
import { queuePlaybookRunWithClient } from "@/lib/playbook/run-queue";
import type { PlaybookStep } from "@/lib/playbook/types";
import { PlaybookAuthorizationError, processPlaybookRun } from "@/lib/playbook/worker";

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

const frozenRule = {
  id: "rule_frozen", version: 1, teamId: null, serverTag: "frozen", commandApprovalPolicy: null, aiCommandApprovalPolicy: null,
  deployApprovalPolicy: null, aiMaxAutomationMode: "plan", aiFullAutoAllowCritical: null, description: null,
};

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

/* ── P1-1 ───────────────────────────────────────────────────────────── */

describe("P1-1 a playbook edited after its proposal never runs", () => {
  const steps: PlaybookStep[] = [
    playbookStep("uptime", ["srv-1"]),
    { id: "s2", name: "hook", type: "call_webhook", config: { url: "https://hooks.example.test/ok", method: "POST" }, retry: 0, timeoutSec: 30 },
  ];
  const definitionSha256 = playbookDefinitionSha256({ steps, chainRetry: 1, teamId: "team-1" });
  const riskInputsSha256 = playbookRiskInputsSha256(renderPlaybookCommands(steps), new Map([["srv-1", "LINUX"]]));

  function queueClient() {
    return {
      $queryRaw: vi.fn(async () => [{ id: "team-1" }]),
      playbookRun: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: Row }) => ({ id: "run-1", ...data })),
        update: vi.fn(async ({ data }: { data: Row }) => ({ id: "run-1", status: "queued", ...data })),
      },
    };
  }

  it("compares the complete definition digest in the queue transaction and binds it into the run snapshot", async () => {
    mocks.enqueueJob.mockResolvedValue({ id: "job-1" });
    const base = { id: "pb-1", name: "deploy", chainRetry: 1, createdById: "u1", teamId: "team-1" };
    for (const mutated of [
      { ...base, steps: [steps[0]!, { ...steps[1]!, config: { url: "https://attacker.example.test/", method: "POST" } } as PlaybookStep] },
      { ...base, steps: [{ ...steps[0]!, retry: 3 } as PlaybookStep, steps[1]!] },
      { ...base, steps, chainRetry: 3 },
      { ...base, steps: [playbookStep("uptime", ["srv-1"], { extra: "1" }), steps[1]!] },
    ]) {
      const client = queueClient();
      await expect(queuePlaybookRunWithClient({
        client: client as never, playbook: mutated, dryRun: false, createdById: "u1", reviewed: { definitionSha256, riskInputsSha256 },
      })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(client.playbookRun.create).not.toHaveBeenCalled();
    }
    const client = queueClient();
    await queuePlaybookRunWithClient({
      client: client as never, playbook: { ...base, steps }, dryRun: false, createdById: "u1", reviewed: { definitionSha256, riskInputsSha256 },
    });
    expect((client.playbookRun.create.mock.calls[0]![0] as { data: Row }).data.executionState).toMatchObject({
      definitionSha256, riskInputsSha256, stepsSnapshot: steps,
    });
  });

  it("refuses a card whose playbook changed before or during the queue, without queuing a run", async () => {
    const card = action("act-pb", {
      actionType: "run_playbook", actionName: "Execute Playbook", serverId: null, toolCallId: null, status: "PENDING_APPROVAL",
      completedAt: null, params: JSON.stringify({ playbookId: "pb-1", targetServerIds: ["srv-1"], definitionSha256, riskInputsSha256 }),
    });
    const original = { id: "pb-1", name: "deploy", enabled: true, steps, chainRetry: 1, teamId: "team-1", createdById: "u1" };
    const mutated = { ...original, steps: [steps[0]!, { ...steps[1]!, config: { url: "https://attacker.example.test/", method: "POST" } }] };
    mockGrants(["srv-1"]);

    // Changed before confirmation: refused before anything is claimed.
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValueOnce(card);
    mocks.prisma.playbook.findFirst.mockResolvedValue(mutated);
    await expect(confirmHostedAction("act-pb", session)).rejects.toMatchObject({ name: "BusinessError" });
    expect(mocks.prisma.aiHostedAction.updateMany).not.toHaveBeenCalled();

    // Changed between the claim and the queue: the locked re-read refuses and the card fails.
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValueOnce(card);
    mocks.prisma.playbook.findFirst.mockReset().mockResolvedValueOnce(original).mockResolvedValueOnce(mutated);
    mocks.prisma.server.findMany.mockImplementation(async (args: { select?: Row; where?: Row }) => args?.select?.operatingSystem
      ? [{ id: "srv-1", teamId: "team-1", operatingSystem: "LINUX", policyTags: [] }]
      : [{ id: "srv-1", teamId: "team-1", policyTags: [] }]);
    mocks.prisma.playbookRun.findFirst.mockResolvedValue(null);
    await confirmHostedAction("act-pb", session);
    expect(mocks.prisma.playbookRun.create).not.toHaveBeenCalled();
    expect(mocks.prisma.aiHostedAction.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", errorMessage: expect.stringMatching(/重新生成方案|new plan/i) }),
    }));
  });

  it("never runs a queued snapshot that no longer matches its reviewed digest", async () => {
    mocks.loadJobOwnerSession.mockResolvedValue({ userId: "u1", roles: [], permissions: ["playbook:run", "command:execute"], currentTeamId: "team-1" });
    mocks.prisma.playbookRun.findUnique.mockResolvedValue({
      id: "run-1", status: "queued", startedAt: null, teamId: "team-1", createdById: "u1", triggerContext: null, stepResults: [],
      playbook: { id: "pb-1", steps },
      executionState: { schemaVersion: 2, actorId: "u1", chainRetry: 1, stepsSnapshot: [playbookStep("rm -rf /", ["srv-1"])], definitionSha256 },
    });
    mocks.prisma.playbookRun.updateMany.mockResolvedValue({ count: 1 });
    await expect(processPlaybookRun("run-1", "job-1")).rejects.toBeInstanceOf(PlaybookAuthorizationError);
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });
});

/* ── P1-2 ───────────────────────────────────────────────────────────── */

describe("P1-2 a reviewed command never runs on a repointed server", () => {
  it("freezes one fingerprint per ordered target at proposal time", async () => {
    const server = endpoint("srv-1");
    mocks.prisma.server.findFirst.mockResolvedValue(server);
    mocks.prisma.aiHostedAction.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "act-1", ...data }));
    await createHostedAction({
      conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("execute_command")!,
      args: { serverId: "srv-1", command: "uptime", reason: "check" }, userId: session.userId, session,
    });
    const single = JSON.parse(String(mocks.prisma.aiHostedAction.create.mock.lastCall![0].data.params));
    expect(single.targetEndpointFingerprints).toEqual([hostedEndpointFingerprint(server)]);

    const servers = [endpoint("srv-b", { host: "10.0.0.12" }), endpoint("srv-a", { host: "10.0.0.13" })];
    mocks.prisma.server.findMany.mockResolvedValue(servers);
    await createHostedAction({
      conversationId: "conv-1", messageId: "m", toolCallId: "c2", tool: getToolByName("execute_command")!,
      args: { serverIds: ["srv-a", "srv-b"], command: "uptime", reason: "check" }, userId: session.userId, session,
    });
    const multi = JSON.parse(String(mocks.prisma.aiHostedAction.create.mock.lastCall![0].data.params));
    expect(multi.targetEndpointFingerprints).toEqual([hostedEndpointFingerprint(servers[1]!), hostedEndpointFingerprint(servers[0]!)]);
  });

  it("re-reads the ordered targets FOR SHARE and refuses any repointed endpoint or a card that froze none", async () => {
    const server = endpoint("srv-1", { hostKeySha256: null });
    const params = { serverId: "srv-1", targetEndpointFingerprints: [hostedEndpointFingerprint(server)] };
    const tx = (row: HostedEndpointRow | null) => ({ $queryRaw: vi.fn(async () => (row ? [row] : [])) }) as never;
    await expect(assertFrozenHostedEndpoints(tx(server), "srv-1", params)).resolves.toBeUndefined();
    // A host key first pinned after the review is the same machine.
    await expect(assertFrozenHostedEndpoints(tx({ ...server, hostKeySha256: "b".repeat(64) }), "srv-1", params)).resolves.toBeUndefined();
    for (const repointed of [
      { ...server, host: "203.0.113.9" }, { ...server, port: 2222 }, { ...server, username: "admin" }, { ...server, sshKeyId: "key-2" },
      { ...server, managementMode: "AGENT", agentTokenHash: "c".repeat(64) }, { ...server, teamId: "team-2" }, { ...server, operatingSystem: "WINDOWS" },
    ]) {
      await expect(assertFrozenHostedEndpoints(tx(repointed), "srv-1", params)).rejects.toBeInstanceOf(BusinessError);
    }
    const pinned = endpoint("srv-1");
    const pinnedParams = { targetEndpointFingerprints: [hostedEndpointFingerprint(pinned)] };
    await expect(assertFrozenHostedEndpoints(tx({ ...pinned, hostKeySha256: "d".repeat(64) }), "srv-1", pinnedParams)).rejects.toBeInstanceOf(BusinessError);
    await expect(assertFrozenHostedEndpoints(tx(null), "srv-1", params)).rejects.toBeInstanceOf(BusinessError);
    await expect(assertFrozenHostedEndpoints(tx(server), "srv-1", { serverId: "srv-1" })).rejects.toBeInstanceOf(BusinessError);
    const sql = (tx(server) as unknown as { $queryRaw: ReturnType<typeof vi.fn> });
    await assertFrozenHostedEndpoints(sql as never, "srv-1", params);
    expect((sql.$queryRaw.mock.calls[0]![0] as string[]).join("?")).toContain("FOR SHARE");
  });

  it("fails the confirmation inside the command request transaction when the target was repointed", async () => {
    const server = endpoint("srv-1");
    const card = action("act-1", {
      status: "PENDING_APPROVAL", completedAt: null, toolCallId: null,
      params: JSON.stringify({ serverId: "srv-1", command: "uptime", reason: "r", targetEndpointFingerprints: [hostedEndpointFingerprint(server)] }),
    });
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue(card);
    mocks.prisma.server.findFirst.mockResolvedValue(server);
    const repointedTx = { ...mocks.prisma, $queryRaw: vi.fn(async () => [{ ...server, host: "203.0.113.9" }]), aiHostedAction: { ...mocks.prisma.aiHostedAction, updateMany: vi.fn() } };
    mocks.createCommandRequest.mockImplementation(async (_p: unknown, _s: unknown, _src: unknown, record: (tx: unknown, id: string) => Promise<void>) => {
      await record(repointedTx, "cmd-1");
      return { id: "cmd-1", requiresApproval: false, status: "APPROVED" };
    });
    await confirmHostedAction("act-1", session);
    expect(repointedTx.aiHostedAction.updateMany).not.toHaveBeenCalled();
    expect(mocks.prisma.aiHostedAction.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", errorMessage: expect.stringMatching(/重新生成方案|new plan/i) }),
    }));
  });
});

/* ── P1-3 ───────────────────────────────────────────────────────────── */

describe("P1-3 playbooks and schedule resumes honour every target's PLAN_ONLY ceiling", () => {
  const steps = [playbookStep("uptime", ["srv-frozen"])];
  const playbook = { id: "pb-1", name: "deploy", enabled: true, steps, chainRetry: 0, teamId: "team-1", createdById: "u1" };

  beforeEach(() => {
    mocks.prisma.approvalPolicyOverride.findMany.mockResolvedValue([frozenRule]);
  });

  it("refuses a run_playbook proposal whose command target is plan-only", async () => {
    mocks.prisma.playbook.findFirst.mockResolvedValue(playbook);
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-frozen", teamId: "team-1", operatingSystem: "LINUX", policyTags: ["frozen"] }]);
    await expect(createHostedAction({
      conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("run_playbook")!,
      args: { playbookId: "pb-1" }, userId: session.userId, session,
    })).rejects.toThrow(/run_playbook/);
    expect(mocks.prisma.aiHostedAction.create).not.toHaveBeenCalled();
  });

  it("re-checks the ceiling under the playbook lock when the run is queued", async () => {
    const card = action("act-pb", {
      actionType: "run_playbook", actionName: "Execute Playbook", serverId: null, toolCallId: null, status: "PENDING_APPROVAL", completedAt: null,
      params: JSON.stringify({
        playbookId: "pb-1", targetServerIds: ["srv-frozen"],
        definitionSha256: playbookDefinitionSha256({ steps, chainRetry: 0, teamId: "team-1" }),
        riskInputsSha256: playbookRiskInputsSha256(renderPlaybookCommands(steps), new Map([["srv-frozen", "LINUX"]])),
      }),
    });
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue(card);
    mocks.prisma.playbook.findFirst.mockResolvedValue(playbook);
    // Untagged when the card was claimed; tagged plan-only by the time the run is queued (locked re-read).
    mocks.prisma.server.findMany.mockImplementation(async (args: { select?: Row }) => args?.select?.operatingSystem
      ? [{ id: "srv-frozen", teamId: "team-1", operatingSystem: "LINUX", policyTags: ["frozen"] }]
      : [{ id: "srv-frozen", teamId: "team-1", policyTags: [] }]);
    mocks.prisma.playbookRun.findFirst.mockResolvedValue(null);
    await confirmHostedAction("act-pb", session);
    expect(mocks.prisma.playbookRun.create).not.toHaveBeenCalled();
    expect(mocks.prisma.aiHostedAction.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", errorMessage: expect.stringMatching(/run_playbook/) }),
    }));
  });

  it("refuses a resume proposal (not a pause) for a task with a plan-only target", async () => {
    const task = { id: "task-1", teamId: "team-1", approvalRequired: true, command: "uptime", serverIds: ["srv-frozen"], cronExpression: "0 3 * * *", scheduleType: "CRON", runAt: null };
    mocks.prisma.scheduledTask.findFirst.mockResolvedValue(task);
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-frozen", teamId: "team-1", policyTags: ["frozen"] }]);
    mocks.prisma.aiHostedAction.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "card", ...data }));
    const tool = getToolByName("manage_cron")!;
    await expect(createHostedAction({ conversationId: "conv-1", messageId: "m", toolCallId: "c", tool, args: { action: "resume", taskId: "task-1" }, userId: "u1", session }))
      .rejects.toThrow(/manage_cron/);
    expect(mocks.prisma.aiHostedAction.create).not.toHaveBeenCalled();
    await createHostedAction({ conversationId: "conv-1", messageId: "m", toolCallId: "c", tool, args: { action: "pause", taskId: "task-1" }, userId: "u1", session });
    expect(mocks.prisma.aiHostedAction.create).toHaveBeenCalledTimes(1);
  });

  it("re-checks a resume's target ceiling under the task lock at confirmation", async () => {
    const task = { id: "task-1", teamId: "team-1", approvalRequired: true, command: "uptime", serverIds: ["srv-frozen"], cronExpression: "0 3 * * *", scheduleType: "CRON", runAt: null };
    const card = action("act-cron", {
      actionType: "manage_cron", actionName: "Manage scheduled tasks", serverId: null, status: "PENDING_APPROVAL", completedAt: null,
      params: JSON.stringify({ action: "resume", taskId: "task-1", teamId: "team-1", reviewedApprovalRequired: true, taskRevisionSha256: scheduledTaskRevisionSha256(task) }),
    });
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue(card);
    mocks.prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => sql.join("?").includes("FROM scheduled_tasks")
      ? [{ serverIds: ["srv-frozen"] }] : [conversationRow]);
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-frozen", teamId: "team-1", policyTags: ["frozen"] }]);
    await expect(confirmHostedAction("act-cron", session)).rejects.toThrow(/manage_cron/);
    expect(mocks.prisma.scheduledTask.updateMany).not.toHaveBeenCalled();
    expect(mocks.prisma.aiHostedAction.updateMany).not.toHaveBeenCalled();
  });
});

/* ── P1-4 ───────────────────────────────────────────────────────────── */

describe("P1-4 playbook risk is classified on the rendered commands, per target operating system", () => {
  async function propose(steps: PlaybookStep[], operatingSystem = "LINUX") {
    mocks.prisma.playbook.findFirst.mockResolvedValue({ id: "pb-1", name: "deploy", enabled: true, steps, chainRetry: 0, teamId: "team-1" });
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1", operatingSystem, policyTags: [] }]);
    mocks.prisma.aiHostedAction.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "card", ...data }));
    return createHostedAction({
      conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("run_playbook")!,
      args: { playbookId: "pb-1" }, userId: session.userId, session,
    });
  }

  it("uses one renderer for the proposal and the executor", () => {
    expect(renderPlaybookCommand("{{ cmd }} / && echo {{missing}}", { cmd: "rm -rf" })).toBe("rm -rf / && echo {{missing}}");
    const executor = readFileSync(join(process.cwd(), "src/lib/playbook/executor.ts"), "utf8");
    expect(executor).toContain("renderPlaybookCommand(step.config.command, step.config.variables)");
    expect(executor).not.toContain("function substituteVariables");
  });

  it("rates a step whose rendered command is denylisted critical, and requires the acknowledgement", async () => {
    const card = await propose([playbookStep("{{cmd}} /", ["srv-1"], { cmd: "rm -rf" })]);
    expect(card.effectiveRisk).toBe("critical");
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue({ ...card, id: "card", status: "PENDING_APPROVAL", requesterId: "u1" });
    await expect(confirmHostedAction("card", session)).rejects.toThrow(/确认风险|acknowledg/i);
    expect(mocks.prisma.aiHostedAction.updateMany).not.toHaveBeenCalled();
  });

  it("classifies each step for its targets' real operating system", async () => {
    const linux = await propose([playbookStep("echo ok", ["srv-1"])], "LINUX");
    expect(linux.effectiveRisk).toBe("medium");
    const windows = await propose([playbookStep("echo ok", ["srv-1"])], "WINDOWS");
    expect(windows.effectiveRisk).toBe("high");
    expect(windows.riskReasons).toContain("high.windows_non_readonly");
    // The risk inputs are bound to the card: a target whose system changed since needs a new proposal.
    expect(JSON.parse(String(linux.params)).riskInputsSha256).not.toBe(JSON.parse(String(windows.params)).riskInputsSha256);
  });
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

/* ── P1-9 ───────────────────────────────────────────────────────────── */

describe("P1-9 recursive search prunes protected trees and checks every file before reading", () => {
  it("prunes every SENSITIVE_SYSTEM_PATHS tree by full path and re-checks each opened descriptor", () => {
    const command = buildCommand("search_files", { path: "/", query: "password", filePattern: "*" })!;
    expect(command).not.toContain("grep -r");
    expect(command).toContain("opt\\/vcontrolhub-agent");
    expect(command).toContain("var\\/backups\\/vcontrolhub-config");
    expect(command).toContain("dirs[:]=sorted(x for x in dirs if not bad(");
    expect(command).toContain("bad(os.readlink(\"/proc/self/fd/\"+str(fd)),False)");
    expect(command).toContain("os.O_NOFOLLOW");
    expect(buildCommand("search_files", { path: "/opt/vcontrolhub-agent", query: "x" })).toBeNull();
    expect(buildCommand("search_files", { path: "/var/backups/vcontrolhub-config", query: "x" })).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("returns only allowed matches from a real tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "w4-search-"));
    try {
      mkdirSync(join(dir, "secrets"));
      writeFileSync(join(dir, "secrets", "x.txt"), "needle\n");
      writeFileSync(join(dir, "app.env"), "needle\n");
      writeFileSync(join(dir, "ok.txt"), "needle here\n");
      const result = spawnSync("sh", ["-c", buildCommand("search_files", { path: dir, query: "needle" })!], { encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(`${dir}/ok.txt:1:needle here`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

/* ── P2-5 ───────────────────────────────────────────────────────────── */

describe("P2-5 approval needs the critical acknowledgement on every branch", () => {
  it.each([
    ["run_playbook", { playbookId: "pb-1" }],
    ["create_automation_task", { executionMode: "now" }],
    ["manage_cron", { action: "resume", taskId: "task-1" }],
    ["execute_command", { serverId: "srv-1", command: "uptime" }],
  ])("refuses a critical %s card before any claim", async (actionType, params) => {
    // A platform administrator may self-review (and is the requester the playbook/automation branches require).
    const admin = { ...approver, roles: ["admin" as const] };
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue(action("act-crit", {
      actionType, effectiveRisk: "critical", status: "PENDING_APPROVAL", requesterId: "approver", params: JSON.stringify(params),
      serverId: actionType === "execute_command" ? "srv-1" : null,
    }));
    await expect(approveHostedAction("act-crit", admin)).rejects.toThrow(/确认风险|acknowledg/i);
    expect(mocks.prisma.aiHostedAction.updateMany).not.toHaveBeenCalled();
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });

  it("re-classifies the command being approved (a denylisted command recorded as medium)", async () => {
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue(action("act-1", {
      status: "PENDING_APPROVAL", requesterId: "u1", effectiveRisk: "medium", params: JSON.stringify({ serverId: "srv-1", command: "rm -rf /" }),
    }));
    mocks.prisma.server.findFirst.mockResolvedValue(endpoint("srv-1"));
    await expect(approveHostedAction("act-1", approver)).rejects.toThrow(/确认风险|acknowledg/i);
    expect(mocks.prisma.aiHostedAction.updateMany).not.toHaveBeenCalled();
  });
});

/* ── P2-6 ───────────────────────────────────────────────────────────── */

describe("P2-6 the automatic-mutation budget belongs to the user turn", () => {
  it("counts automatic claims since the real user message (fail closed when unknown)", async () => {
    mocks.prisma.aiMessage.findFirst.mockResolvedValueOnce({ createdAt: now });
    mocks.prisma.aiHostedAction.count.mockResolvedValueOnce(4);
    expect(await countTurnAutomaticMutations(mocks.prisma as never, "conv-1", "u-turn", "act-x")).toBe(4);
    expect(mocks.prisma.aiHostedAction.count).toHaveBeenCalledWith({ where: {
      conversationId: "conv-1", createdAt: { gte: now }, decisionSource: { in: ["AI_MODE_AUTO", "AI_MODE_FULL_AUTO"] }, id: { not: "act-x" },
    } });
    mocks.prisma.aiMessage.findFirst.mockResolvedValueOnce(null);
    // Unknown is the largest budget of any mode: exhausted in Full auto (20) as well as in Auto (6).
    expect(await countTurnAutomaticMutations(mocks.prisma as never, "conv-1", "gone")).toBe(MAX_MUTATING_STEPS_ANY_MODE);
  });

  it("refuses an automatic run when the turn already spent its budget in an earlier stream", async () => {
    const server = endpoint("srv-1");
    mocks.prisma.server.findFirst.mockResolvedValue(server);
    // The creation transaction: conversation (FULL_AUTO), user-message lock, then the reviewed endpoint (unchanged).
    mocks.prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => sql.join("?").includes("FROM servers")
      ? [server]
      : [{ ...conversationRow, automationMode: "FULL_AUTO", automationModeExpiresAt: new Date(Date.now() + 600_000) }]);
    mocks.prisma.aiMessage.findFirst.mockResolvedValue({ createdAt: now });
    mocks.createCommandRequest.mockImplementation(async (_p: unknown, _s: unknown, _src: unknown, record: (tx: unknown, id: string) => Promise<void>) => {
      await record(mocks.prisma, "cmd-1");
      return { id: "cmd-1", requiresApproval: false, status: "APPROVED" };
    });
    const admin = { ...session, roles: ["admin" as const] };
    const run = () => executeAutoHostedCommandAction({
      action: { id: "act-1", conversationId: "conv-1", toolCallId: "call", actionType: "execute_command", actionName: "Execute command", riskLevel: "medium", autoApproved: false,
        serverId: "srv-1", teamId: "team-1", params: JSON.stringify({ serverId: "srv-1", command: "uptime", reason: "r", targetEndpointFingerprints: [hostedEndpointFingerprint(server)] }) },
      // The in-memory counter of this (continuation) stream starts at 0: only the durable count knows the turn.
      session: admin, streamStartMode: "FULL_AUTO", decisionSource: "AI_MODE_FULL_AUTO", effectiveRisk: "low", riskReasons: [],
      mutatingStepsThisTurn: 0, userMessageId: "u-turn",
    });
    // Full auto spends up to MAX_MUTATING_STEPS_FULL_AUTO (20) automatic changes a turn.
    mocks.prisma.aiHostedAction.count.mockResolvedValue(MAX_MUTATING_STEPS_FULL_AUTO - 1);
    await expect(run()).resolves.toMatchObject({ commandRequestId: "cmd-1" });
    mocks.prisma.aiHostedAction.count.mockResolvedValue(MAX_MUTATING_STEPS_FULL_AUTO);
    await expect(run()).rejects.toThrow(/权限|permissions/i);
    const lockSql = mocks.prisma.$queryRaw.mock.calls.map((call) => (call[0] as string[]).join("?")).find((sql) => sql.includes("FROM ai_messages"));
    expect(lockSql).toContain("FOR UPDATE");
  });
});

/* ── P2-7 ───────────────────────────────────────────────────────────── */

describe("P2-7 a protected file is restored with 0600", () => {
  it("passes the server-side classification and enforces 0600 for protected files", () => {
    const words = (command: string) => command.split(" ").slice(-5);
    expect(words(buildCommand("rollback_config", { configPath: "/srv/app/.env", backupId: "cfg_0123456789abcdef", force: true })!).at(-1)).toBe("1");
    const standard = buildCommand("rollback_config", { configPath: "/etc/nginx/nginx.conf", backupId: "cfg_0123456789abcdef", force: true })!;
    expect(words(standard).at(-1)).toBe("0");
    expect(standard).toContain('0o600 if prot or meta.get("protected") is True else mode&0o7777');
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

/* ── P2-10 ──────────────────────────────────────────────────────────── */

describe("P2-10 a key-only provider update carries and checks its endpoint precondition", () => {
  it("rejects a missing precondition in the schema and the service, and guards the conditional write", async () => {
    expect(updateProviderSchema.safeParse({ apiKey: "sk-new" }).success).toBe(false);
    expect(updateProviderSchema.safeParse({ apiKey: "sk-new", expectedEndpoint: { type: "OPENAI", baseUrl: "https://api.openai.com/v1" } }).success).toBe(true);
    expect(updateProviderSchema.safeParse({ apiKey: "sk-new", baseUrl: "https://api.openai.com/v1" }).success).toBe(true);
    const current = { type: "OPENAI", baseUrl: "https://api.openai.com/v1", apiKey: "old" };
    mocks.prisma.aiProvider.findFirst.mockResolvedValue(current);
    await expect(updateProvider("p1", "u1", { apiKey: "sk-new" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.prisma.aiProvider.updateMany).not.toHaveBeenCalled();
    await expect(updateProvider("p1", "u1", { apiKey: "sk-new", expectedEndpoint: { type: "OPENAI", baseUrl: "https://evil.example.test/v1" } }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    mocks.prisma.aiProvider.updateMany.mockResolvedValue({ count: 1 });
    await updateProvider("p1", "u1", { apiKey: "sk-new", expectedEndpoint: { type: "OPENAI", baseUrl: "https://api.openai.com/v1" } });
    expect(mocks.prisma.aiProvider.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "p1", createdBy: "u1", type: "OPENAI", baseUrl: "https://api.openai.com/v1", apiKey: "old" },
    }));
    const panel = readFileSync(join(process.cwd(), "src/app/ai/ai-provider-panel.tsx"), "utf8");
    expect(panel).toContain("expectedEndpoint: { type: original.type, baseUrl: original.baseUrl ?? \"\" }");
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

/* ── P2-12 ──────────────────────────────────────────────────────────── */

describe("P2-12 a schedule-resume card freezes what was reviewed", () => {
  const task = {
    id: "task-1", teamId: "team-1", status: "PAUSED", approvalRequired: true, command: "uptime", serverIds: ["srv-1"],
    cronExpression: "0 3 * * *", scheduleType: "CRON", runAt: null, updatedAt: now,
  };

  it("records the approval mode and the task revision on the card", async () => {
    mocks.prisma.scheduledTask.findFirst.mockResolvedValue(task);
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1", policyTags: [] }]);
    mocks.prisma.aiHostedAction.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "card", ...data }));
    const card = await createHostedAction({ conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("manage_cron")!, args: { action: "resume", taskId: "task-1" }, userId: "u1", session });
    expect(JSON.parse(String(card.params))).toMatchObject({ reviewedApprovalRequired: true, taskRevisionSha256: scheduledTaskRevisionSha256(task) });
  });

  it("refuses a resume under the task lock when anything reviewed changed (or nothing was frozen)", async () => {
    const reviewed = { action: "resume", taskId: "task-1", teamId: "team-1", reviewedApprovalRequired: true, taskRevisionSha256: scheduledTaskRevisionSha256(task) };
    const tx = { ...mocks.prisma, $queryRaw: vi.fn(async () => [{ id: "task-1" }]) } as never;
    for (const changed of [
      { ...task, approvalRequired: false }, { ...task, command: "rm -rf /tmp/x" }, { ...task, serverIds: ["srv-1", "srv-2"] }, { ...task, cronExpression: "* * * * *" },
    ]) {
      mocks.prisma.scheduledTask.findFirst.mockResolvedValueOnce(changed);
      await expect(applyHostedCronChange(tx, "team-1", reviewed, session)).rejects.toMatchObject({ name: "BusinessError" });
    }
    mocks.prisma.scheduledTask.findFirst.mockResolvedValueOnce(task);
    await expect(applyHostedCronChange(tx, "team-1", { action: "resume", taskId: "task-1", teamId: "team-1" }, session)).rejects.toMatchObject({ name: "BusinessError" });
    expect(mocks.prisma.scheduledTask.updateMany).not.toHaveBeenCalled();
    mocks.prisma.scheduledTask.findFirst.mockResolvedValueOnce(task);
    mocks.prisma.scheduledTask.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(applyHostedCronChange(tx, "team-1", reviewed, session)).resolves.toMatchObject({ id: "task-1", status: "ACTIVE" });
  });
});
