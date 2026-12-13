import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError } from "@/lib/errors";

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
vi.mock("@/lib/playbook/service", () => ({
  assertPlaybookCommandStepsInScope: mocks.assertPlaybookCommandStepsInScope,
  runPlaybook: vi.fn(),
  reconcileTerminalPlaybookJobs: vi.fn(),
}));
vi.mock("@/lib/command/service", async () => ({ ...await import("@/lib/command/reviewed-content"), createCommandRequest: mocks.createCommandRequest, cancelCommandRequest: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction, auditSystemAction: vi.fn() }));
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
vi.mock("@/lib/auth/owner-session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/owner-session")>(), loadJobOwnerSession: mocks.loadJobOwnerSession }));
import { assertFrozenHostedEndpoints } from "@/lib/ai/hosted-endpoint";
import { hostedEndpointFingerprint, type HostedEndpointRow } from "@/lib/command";
import { commandContentSha256 } from "@/lib/command/service";
import { approveHostedAction, confirmHostedAction, createHostedAction, executeAutoHostedCommandAction } from "@/lib/ai/hosted-service";
import { getToolByName } from "@/lib/ai/hosted-tools";
import { countTurnAutomaticMutations } from "@/lib/ai/turn-budget";
import { MAX_MUTATING_STEPS_ANY_MODE, MAX_MUTATING_STEPS_FULL_AUTO } from "@/lib/ai/execution-mode";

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

const conversationRow = { hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null, pinnedServerIds: [] };

function reviewedParams(command: string) {
  const sha256 = commandContentSha256({ requesterId: session.userId, teamId: "team-1", serverIds: ["srv-1"], command }, 300_000);
  return JSON.stringify({ serverId: "srv-1", command, reason: "r", targetEndpointFingerprints: [hostedEndpointFingerprint(endpoint("srv-1"))],
    reviewedCommand: { sha256, executionTimeoutMs: 300_000 } });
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

beforeEach(() => {
  vi.resetAllMocks();
  mocks.prisma.$transaction.mockImplementation(async (write: (tx: typeof mocks.prisma) => unknown) => write(mocks.prisma));
  mocks.prisma.$queryRaw.mockResolvedValue([conversationRow]);
  mocks.prisma.$executeRaw.mockResolvedValue(1);
  mocks.prisma.setting.findMany.mockResolvedValue([]);
  mocks.prisma.setting.findUnique.mockResolvedValue({ value: "300000" });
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
      params: reviewedParams("uptime"),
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
      status: "PENDING_APPROVAL", requesterId: "u1", effectiveRisk: "medium", params: reviewedParams("rm -rf /"),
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
        serverId: "srv-1", teamId: "team-1", params: reviewedParams("uptime") },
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
