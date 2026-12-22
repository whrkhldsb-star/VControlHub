// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@/lib/i18n/service-translations";
import { commandContentSha256 } from "@/lib/command/service";
import { getRuntimeSettingFallback } from "@/lib/settings/runtime-values";
import { approveHostedAction, confirmHostedAction, createHostedAction, executeAutoHostedCommandAction } from "../hosted-service";
import { publicHostedParams } from "../hosted-snapshot";
import { getToolByName } from "../hosted-tools";

const { db, enqueue } = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    aiHostedAction: { create: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    aiMessage: { create: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
    server: { findFirst: vi.fn(), findMany: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() }, approvalPolicyOverride: { findMany: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    commandTarget: { findMany: vi.fn(), updateMany: vi.fn() }, commandApproval: { create: vi.fn() },
    executionLog: { create: vi.fn(), createMany: vi.fn() },
  },
  enqueue: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/job/service", () => ({ enqueueJob: enqueue }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandResult: vi.fn(async () => {}), notifyCommandPending: vi.fn(async () => {}) }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(), auditAssistantAction: vi.fn() }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("../hosted-outcome", () => ({ projectCommandOutcomeToHostedAction: vi.fn() }));

const session = { userId: "author", currentTeamId: "team", roles: ["admin" as const] };
const reviewer = { ...session, userId: "reviewer" };
const ids = ["b", "c", "a"];
const command = "  printf '%s' 'hello'\n";
const changed = t("backend.ai.automationProposalChanged");
// What was reviewed cannot be checked: the page offers a fresh assessment instead of a confirmation.
const unverifiable = { code: "PRECONDITION_FAILED", message: t("backend.ai.proposalUnverifiable") };
const server = (id: string) => ({
  id, name: id, teamId: "team", host: `${id}.example`, port: 22, username: "ops", hostKeySha256: "pin",
  operatingSystem: "LINUX", managementMode: "DIRECT", connectionType: "SSH_KEY", sshKeyId: "key", enabled: true, policyTags: [],
});

async function propose(targets: { serverId: string } | { serverIds: string[] } = { serverIds: ids }) {
  const action = await createHostedAction({
    conversationId: "chat", messageId: "msg", toolCallId: "call", tool: getToolByName("execute_command")!,
    userId: session.userId, session, args: { ...targets, command, reason: "check" },
  });
  db.aiHostedAction.findFirst.mockResolvedValue(action);
  return action;
}

function auto(action: Awaited<ReturnType<typeof propose>>) {
  return executeAutoHostedCommandAction({ action, session, streamStartMode: "FULL_AUTO", decisionSource: "AI_MODE_FULL_AUTO",
    effectiveRisk: action.effectiveRisk, riskReasons: action.riskReasons });
}

beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation(async work => work(db));
  db.setting.findUnique.mockResolvedValue({ value: "42000" });
  db.setting.findMany.mockResolvedValue([]);
  db.approvalPolicyOverride.findMany.mockResolvedValue([]);
  db.server.findFirst.mockResolvedValue(server("b"));
  db.server.findMany.mockImplementation(({ where }) => [...where.id.in].sort().map(server));
  db.aiHostedAction.create.mockImplementation(({ data }) => ({ ...data, id: "card" }));
  db.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
  db.aiMessage.updateMany.mockResolvedValue({ count: 1 });
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "req", targets: data.targets.create }));
  enqueue.mockImplementation(async data => ({ ...data, id: "job" }));
  db.commandRequest.findUnique.mockImplementation(() => db.commandRequest.create.mock.lastCall?.[0].data ?? null);
  db.commandRequest.updateMany.mockResolvedValue({ count: 1 });
  const targets = () => db.commandRequest.create.mock.lastCall![0].data.targets.create as { serverId: string }[];
  db.commandTarget.findMany.mockImplementation(() => targets().map(({ serverId }) => ({ id: `target-${serverId}`, serverId, server: server(serverId) })));
  db.$queryRaw.mockImplementation(async (query: TemplateStringsArray) => {
    const sql = query.join("?");
    if (sql.includes("FROM ai_conversations")) return [{ hostingEnabled: true, automationMode: "FULL_AUTO", automationModeExpiresAt: new Date(Date.now() + 600_000) }];
    if (sql.includes("FROM servers")) return ids.map(server);
    if (sql.includes("FROM settings")) return [await db.setting.findUnique()].filter(Boolean);
    if (sql.includes("FROM command_targets")) return targets();
    if (sql.includes("FROM command_requests")) {
      const { data } = db.commandRequest.create.mock.lastCall![0];
      return [{ ...data, review: data.policyEvidence.reviewedCommand }];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
});

describe("reviewed execute_command proposals", () => {
  it("binds a single-server proposal to the persisted rollout defaults and the unset timeout's effective value", async () => {
    db.setting.findUnique.mockResolvedValue(null);
    const card = await propose({ serverId: "b" });
    await confirmHostedAction(card.id, session);
    expect(db.commandRequest.create.mock.lastCall![0].data).toMatchObject({
      canaryFirst: false, maxConcurrency: 5, stopOnFailure: false,
      policyEvidence: { reviewedCommand: { executionTimeoutMs: getRuntimeSettingFallback("runtime.commandExecutionTimeoutMs") } },
      targets: { create: [{ serverId: "b", dispatchOrder: 0 }] },
    });
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it.each(["confirm", "approve", "auto"])("passes the same reviewed content through %s to the durable queue", async path => {
    const card = await propose();
    const params = JSON.parse(card.params);
    expect(params.reviewedCommand).toEqual({ sha256: expect.stringMatching(/^[a-f0-9]{64}$/), executionTimeoutMs: 42_000 });
    expect(publicHostedParams(params)).not.toHaveProperty("reviewedCommand");
    if (path === "confirm") await confirmHostedAction(card.id, session);
    else if (path === "approve") await approveHostedAction(card.id, reviewer);
    else await auto(card);
    const request = db.commandRequest.create.mock.lastCall![0].data;
    expect(params.commandRisk).toBe(request.riskLevel);
    expect(request).toMatchObject({ command, requesterId: session.userId, teamId: session.currentTeamId,
      canaryFirst: true, maxConcurrency: 2, stopOnFailure: true, policyEvidence: { reviewedCommand: params.reviewedCommand },
      targets: { create: ids.map((serverId, dispatchOrder) => ({ serverId, dispatchOrder })) } });
    expect(db.aiHostedAction.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: card.id, params: card.params, commandRequestId: null, requesterId: session.userId,
        targetServerIds: { equals: ids }, conversationId: "chat", serverId: "b", actionType: "execute_command" }),
      data: expect.objectContaining({ commandRequestId: "req" }),
    }));
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "command.execution", createdBy: "author" }), db);
  });

  it.each([
    ["whitespace", { command: command.trim() }], ["canary", { canaryFirst: false }], ["concurrency", { maxConcurrency: 4 }],
    ["stop condition", { stopOnFailure: false }], ["missing receipt", { reviewedCommand: undefined }],
    ["invalid receipt", { reviewedCommand: { sha256: "0".repeat(64), executionTimeoutMs: 42_000 } }],
    ["ordered targets", { serverIds: ["b", "a", "c"] }], ["substitution", { serverIds: ["b", "d", "a"] }],
  ] as const)("rejects changed %s before even a requester edit can authorize it", async (_name, delta) => {
    const card = await propose();
    const params = { ...JSON.parse(card.params), ...delta };
    db.aiHostedAction.findFirst.mockResolvedValue({ ...card, params: JSON.stringify(params), targetServerIds: params.serverIds });
    await expect(confirmHostedAction(card.id, session, { editedCommand: "hostname" })).rejects.toMatchObject(unverifiable);
    expect(db.aiHostedAction.updateMany).not.toHaveBeenCalled();
    expect(db.commandRequest.create).not.toHaveBeenCalled();
  });

  it("refuses a changed policy target list or runtime timeout on approval and automatic execution", async () => {
    const card = await propose();
    db.aiHostedAction.findFirst.mockResolvedValue({ ...card, targetServerIds: ["b"] });
    await expect(approveHostedAction(card.id, reviewer)).rejects.toMatchObject(unverifiable);
    db.setting.findUnique.mockResolvedValue({ value: "43000" });
    await expect(auto(card)).rejects.toMatchObject(unverifiable);
    expect(db.aiHostedAction.updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rebinds an explicit edit in the original claim and sends only that edited text to review", async () => {
    const card = await propose();
    const editedCommand = "reboot";
    await confirmHostedAction(card.id, session, { editedCommand });
    const { data, where } = db.aiHostedAction.updateMany.mock.calls[0]![0];
    expect(where).toMatchObject({ status: "PENDING_APPROVAL", params: card.params, requesterId: session.userId });
    const edited = JSON.parse(data.params);
    expect(edited).toMatchObject({ originalCommand: command, command: editedCommand, serverIds: ids, commandRisk: "critical" });
    expect(edited.reviewedCommand.sha256).not.toBe(JSON.parse(card.params).reviewedCommand.sha256);
    expect(edited.reviewedCommand.sha256).toBe(commandContentSha256({ ...edited, teamId: "team", requesterId: "author" }, 42_000));
    expect(data.effectiveRisk).toBe("critical");
    expect(db.aiHostedAction.updateMany.mock.calls[1]![0].where.params).toBe(data.params);
    expect(db.commandRequest.create.mock.lastCall![0].data).toMatchObject({ command: editedCommand, status: "PENDING_APPROVAL",
      policyEvidence: { reviewedCommand: edited.reviewedCommand } });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("aborts the handoff if the claimed card changed in the command transaction", async () => {
    const card = await propose();
    db.aiHostedAction.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    db.commandRequest.findUnique.mockResolvedValue(null);
    await expect(auto(card)).rejects.toThrow(changed);
    expect(db.aiHostedAction.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
    expect(enqueue).not.toHaveBeenCalled();
  });
});
