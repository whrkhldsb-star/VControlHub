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
  runDirectServerCommand: vi.fn(),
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
    knowledgeBase: { findMany: vi.fn(), count: vi.fn(async () => 0) },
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
  claimGenerationLease: async () => "ai:generating:1:lease",
  assertChatGeneration: vi.fn(async () => undefined),
  finishChatGeneration: vi.fn(async () => undefined),
  withChatGeneration: (_c: string, _u: string, write: (tx: typeof mocks.prisma) => unknown) => write(mocks.prisma),
}));
vi.mock("@/lib/ai/knowledge", () => ({ buildKnowledgeContextForPrompt: mocks.buildKnowledgeContextForPrompt }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: mocks.runDirectServerCommand }));
vi.mock("@/lib/playbook/service", () => ({
  assertPlaybookCommandStepsInScope: mocks.assertPlaybookCommandStepsInScope,
  runPlaybook: vi.fn(),
  reconcileTerminalPlaybookJobs: vi.fn(),
}));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: mocks.createCommandRequest, cancelCommandRequest: vi.fn() }));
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
import { applyHostedCronChange, scheduledTaskRevisionSha256 } from "@/lib/ai/hosted-cron";
import { confirmHostedAction, createHostedAction } from "@/lib/ai/hosted-service";
import { getToolByName } from "@/lib/ai/hosted-tools";
import {
  playbookDefinitionSha256,
  playbookRiskInputsSha256,
  renderPlaybookCommand,
  renderPlaybookCommands,
} from "@/lib/playbook/execution-definition";
import { queuePlaybookRunWithClient } from "@/lib/playbook/run-queue";
import type { PlaybookStep } from "@/lib/playbook/types";
import { executePlaybookChain } from "@/lib/playbook/executor";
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

type Row = Record<string, unknown>;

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

function action(id: string, overrides: Row = {}): Row {
  return {
    id, conversationId: "conv-1", messageId: "a1", toolCallId: "call-1", serverId: "srv-1", targetServerIds: [], teamId: "team-1",
    actionType: "execute_command", actionName: "Execute command", params: JSON.stringify({ serverId: "srv-1", command: "uptime" }),
    status: "COMPLETED", riskLevel: "medium", effectiveRisk: "medium", riskReasons: [], decisionSource: null, modeAtDecision: null,
    commandRequestId: null, autoApproved: false, result: null, errorMessage: null, requesterId: "u1",
    createdAt: overrides.status === "PENDING_APPROVAL" ? new Date() : now, approvedAt: null, executedAt: null, completedAt: now, ...overrides,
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

describe("P1-1 a playbook edited after its proposal never runs", () => {
  const steps: PlaybookStep[] = [
    playbookStep("uptime", ["srv-1"]),
    { id: "s2", name: "hook", type: "call_webhook", config: { url: "https://hooks.example.test/ok", method: "POST" }, retry: 0, timeoutSec: 30 },
  ];
  const definitionSha256 = playbookDefinitionSha256({ steps, chainRetry: 1, teamId: "team-1" });
  const riskInputsSha256 = playbookRiskInputsSha256(renderPlaybookCommands(steps), new Map());

  function queueClient() {
    return {
      $queryRaw: vi.fn(async () => [{ id: "team-1" }]),
      server: { findMany: vi.fn(async () => [{ id: "srv-1", name: "srv-1" }]) },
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
        riskInputsSha256: playbookRiskInputsSha256(renderPlaybookCommands(steps), new Map()),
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

  it("runs the command the proposal classified: one renderer for both", async () => {
    expect(renderPlaybookCommand("{{ cmd }} / && echo {{missing}}", { cmd: "rm -rf" })).toBe("rm -rf / && echo {{missing}}");
    mocks.prisma.playbookRun.updateMany.mockResolvedValue({ count: 1 });
    mocks.createCommandRequest.mockRejectedValue(new Error("not dispatched here"));
    await executePlaybookChain({
      playbook: { id: "pb-1", steps: [playbookStep("{{ cmd }} / && echo {{missing}}", ["srv-1"], { cmd: "rm -rf" })] },
      runId: "run-1", dryRun: false, requesterId: "u1", teamId: "team-1",
    });
    expect(mocks.createCommandRequest.mock.calls[0]![0]).toMatchObject({ command: "rm -rf / && echo {{missing}}" });
  });

  it("gives the card the playbook's customer, not the one the proposer has open", async () => {
    const admin: SessionPayload = { ...session, roles: ["admin"], currentTeamId: null };
    mocks.prisma.playbook.findFirst.mockResolvedValue({ id: "pb-2", name: "rotate", enabled: true, steps: [playbookStep("uptime", ["srv-2"])], chainRetry: 0, teamId: "team-2" });
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-2", teamId: "team-2", operatingSystem: "LINUX", policyTags: [] }]);
    mocks.prisma.aiHostedAction.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "card", ...data }));
    const card = await createHostedAction({
      conversationId: "conv-1", messageId: "m", toolCallId: "c", tool: getToolByName("run_playbook")!,
      args: { playbookId: "pb-2" }, userId: admin.userId, session: admin,
    });
    expect(card.teamId).toBe("team-2");
  });

  it("rates a step whose rendered command is denylisted critical, and requires the acknowledgement", async () => {
    const card = await propose([playbookStep("{{cmd}} /", ["srv-1"], { cmd: "rm -rf" })]);
    expect(card.effectiveRisk).toBe("critical");
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue({ ...card, id: "card", status: "PENDING_APPROVAL", requesterId: "u1" });
    await expect(confirmHostedAction("card", session)).rejects.toThrow(/确认风险|acknowledg/i);
    expect(mocks.prisma.aiHostedAction.updateMany).not.toHaveBeenCalled();
  });

  it("classifies each step for its targets' real operating system", async () => {
    const linux = await propose([playbookStep("shutdown /a", ["srv-1"])], "LINUX");
    expect(linux.effectiveRisk).toBe("critical");
    const windows = await propose([playbookStep("shutdown /a", ["srv-1"])], "WINDOWS");
    expect(windows.effectiveRisk).toBe("medium");
    expect(windows.riskReasons).toContain("medium.windows_non_readonly");
    // The risk inputs are bound to the card: a target whose system changed since needs a new proposal.
    expect(JSON.parse(String(linux.params)).riskInputsSha256).not.toBe(JSON.parse(String(windows.params)).riskInputsSha256);
  });
});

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
