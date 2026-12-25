import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Permission, RoleKey } from "@/lib/auth/rbac";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  aiHostedAction: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  server: { findFirst: vi.fn(), findMany: vi.fn() },
  setting: { findMany: vi.fn() },
  approvalPolicyOverride: { findMany: vi.fn() },
  aiMessage: { create: vi.fn(), upsert: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn() },
  commandRequest: { findUnique: vi.fn() },
  commandTarget: { findMany: vi.fn() },
}));
const commandServiceMock = vi.hoisted(() => ({ createCommandRequest: vi.fn() }));
const auditMock = vi.hoisted(() => ({ auditUserAction: vi.fn() }));
const authzMock = vi.hoisted(() => ({ assertRequesterMayExecuteCommand: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/command/service", () => commandServiceMock);
vi.mock("@/lib/auth/audit-log", () => auditMock);
vi.mock("@/lib/auth/command-execution-authz", () => authzMock);
vi.mock("@/lib/command/agent-dispatch", () => ({ executeCommandWithAgent: vi.fn() }));
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(), execRemoteCommand: vi.fn() }));
vi.mock("ssh2", () => ({ Client: vi.fn() }));

const BEFORE = "1".repeat(64);
const AFTER = "2".repeat(64);
const BACKUP = "cfg_00112233445566778899aabbccddeeff";
const requester = { userId: "user_1", roles: ["admin"] as RoleKey[], currentTeamId: "team_a" };
const linux = { id: "srv_a", name: "web-1", host: "10.0.0.8", teamId: "team_a", operatingSystem: "LINUX", managementMode: "AGENT", policyTags: [], osDialect: null };

function source(overrides: Record<string, unknown> = {}) {
  return {
    id: "act_src", conversationId: "conv", messageId: "msg", toolCallId: "call", serverId: "srv_a", teamId: "team_a",
    actionType: "modify_config", status: "COMPLETED", requesterId: "user_1",
    result: JSON.stringify({ configChange: { v: 1, path: "/etc/nginx/nginx.conf", protected: false, beforeSha256: BEFORE, afterSha256: AFTER, backupId: BACKUP, status: "applied" } }),
    params: JSON.stringify({ serverId: "srv_a", configPath: "/etc/nginx/nginx.conf" }),
    ...overrides,
  };
}

describe("one-click config rollback (R20 Item 5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation((write: (tx: typeof prismaMock) => unknown) => write(prismaMock));
    prismaMock.$queryRaw.mockResolvedValue([{ hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null }]);
    prismaMock.$executeRaw.mockResolvedValue(1);
    prismaMock.setting.findMany.mockResolvedValue([]);
    prismaMock.approvalPolicyOverride.findMany.mockResolvedValue([]);
    prismaMock.server.findFirst.mockResolvedValue(linux);
    prismaMock.server.findMany.mockResolvedValue([linux]);
    prismaMock.aiHostedAction.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "act_rb", createdAt: new Date("2026-11-28T00:00:00Z"), ...data }));
    prismaMock.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.aiMessage.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.aiMessage.findFirst.mockResolvedValue({ disclosure: JSON.stringify({ disclosure: { v: 1, a: [], s: [], k: [] } }) });
    authzMock.assertRequesterMayExecuteCommand.mockResolvedValue({ ok: true });
  });

  function liveSource(value: ReturnType<typeof source> | null, open: unknown = null) {
    prismaMock.aiHostedAction.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) => {
      if (args.where.actionType === "rollback_config") return open;
      return value;
    });
  }

  it("proposes the restore as a PENDING_APPROVAL card linked by params.rollbackOf and never runs it", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    liveSource(source());
    const result = await requestConfigRollback("act_src", requester);
    expect(result.created).toBe(true);
    expect(commandServiceMock.createCommandRequest).not.toHaveBeenCalled();
    const data = (prismaMock.aiHostedAction.create.mock.calls[0]![0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      actionType: "rollback_config", status: "PENDING_APPROVAL", autoApproved: false, toolCallId: null,
      conversationId: "conv", messageId: "msg", serverId: "srv_a", teamId: "team_a", requesterId: "user_1",
    });
    const params = JSON.parse(data.params as string);
    // Frozen shape read by the audit evidence chain.
    expect(params.rollbackOf).toBe("act_src");
    expect(params).toMatchObject({ configPath: "/etc/nginx/nginx.conf", backupId: BACKUP, expectedAfterSha256: AFTER, force: false });
    expect(auditMock.auditUserAction).toHaveBeenCalledWith(
      "user_1", "ai.hosted-action.update",
      expect.objectContaining({ decision: "rollback_requested", sourceActionId: "act_src", rollbackActionId: "act_rb", backupId: BACKUP }),
      undefined, "team_a",
    );
  });

  it("serializes requests with an advisory lock on the source action and answers an open rollback instead of a second one", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    const open = { id: "act_open", status: "PENDING_APPROVAL", params: "{}", serverId: "srv_a" };
    liveSource(source(), open);
    const result = await requestConfigRollback("act_src", requester);
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ created: false, action: expect.objectContaining({ id: "act_open" }) });
    expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
    expect(prismaMock.aiHostedAction.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ actionType: "rollback_config", params: { contains: '"rollbackOf":"act_src"' } }),
    }));
  });

  it("only rolls back the caller's own completed, applied change with a backup", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    liveSource(null);
    await expect(requestConfigRollback("act_src", requester)).rejects.toThrow();
    liveSource(source({ status: "FAILED" }));
    await expect(requestConfigRollback("act_src", requester)).rejects.toThrow();
    liveSource(source({ actionType: "execute_command" }));
    await expect(requestConfigRollback("act_src", requester)).rejects.toThrow();
    liveSource(source({ result: JSON.stringify({ configChange: { v: 1, path: "/etc/nginx/nginx.conf", backupId: null, status: "failed:before_changed" } }) }));
    await expect(requestConfigRollback("act_src", requester)).rejects.toThrow();
    expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
  });

  it("finds someone else's change only for an account that may roll back anyone's", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    const theirs = source({ requesterId: "user_2" });
    // The source query is the only scope: a row of another requester comes back only when it does not name the caller.
    prismaMock.aiHostedAction.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.actionType === "rollback_config" || (args.where.requesterId !== undefined && args.where.requesterId !== theirs.requesterId) ? null : theirs);
    const operator = { userId: "user_1", roles: [] as RoleKey[], permissions: ["ai:chat", "server:ssh", "command:create"] as Permission[], currentTeamId: "team_a" };
    await expect(requestConfigRollback("act_src", operator)).rejects.toThrow();
    expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
    // An administrator rolls back any requester's change of the selected customer.
    expect((await requestConfigRollback("act_src", requester)).created).toBe(true);
  });

  it("requires an explicit force when the change recorded no afterSha256", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    liveSource(source({ result: JSON.stringify({ configChange: { v: 1, path: "/etc/nginx/nginx.conf", protected: false, beforeSha256: BEFORE, afterSha256: null, backupId: BACKUP, status: "applied" } }) }));
    await expect(requestConfigRollback("act_src", requester)).rejects.toThrow();
    await requestConfigRollback("act_src", requester, { force: true });
    const params = JSON.parse((prismaMock.aiHostedAction.create.mock.calls[0]![0] as { data: { params: string } }).data.params);
    expect(params).toMatchObject({ force: true, rollbackOf: "act_src" });
    expect(params).not.toHaveProperty("expectedAfterSha256");
  });

  it("re-checks the server: a disabled, moved or Windows server cannot be rolled back", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    liveSource(source());
    prismaMock.server.findFirst.mockResolvedValueOnce(null);
    await expect(requestConfigRollback("act_src", requester)).rejects.toThrow();
    prismaMock.server.findFirst.mockResolvedValueOnce({ ...linux, operatingSystem: "WINDOWS" });
    await expect(requestConfigRollback("act_src", requester)).rejects.toThrow();
    expect(prismaMock.server.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "srv_a", enabled: true, teamId: "team_a" }),
    }));
  });

  it("forces critical risk when rolling back a protected file", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    liveSource(source({ result: JSON.stringify({ configChange: { v: 1, path: "/srv/app/.env", protected: true, beforeSha256: BEFORE, afterSha256: AFTER, backupId: BACKUP, status: "applied" } }) }));
    await requestConfigRollback("act_src", requester);
    const data = (prismaMock.aiHostedAction.create.mock.calls[0]![0] as { data: Record<string, unknown> }).data;
    expect(data.effectiveRisk).toBe("critical");
    expect(JSON.parse(data.params as string).commandRisk).toBe("high");
    expect(data.riskReasons).toContain("high.sensitive_path");
  });

  it("needs command:create and server:ssh", async () => {
    const { requestConfigRollback } = await import("../hosted-config-rollback");
    const reader = { userId: "user_1", roles: [] as RoleKey[], currentTeamId: "team_a", permissions: ["ai:chat"] as Permission[] };
    await expect(requestConfigRollback("act_src", reader)).rejects.toThrow(/server:ssh|command:create/);
  });

  it("runs the restore only through confirmation, which applies the layered policy and builds the CAS restore", async () => {
    const { confirmHostedAction } = await import("../hosted-service");
    const card = {
      id: "act_rb", conversationId: "conv", toolCallId: null, status: "PENDING_APPROVAL", actionType: "rollback_config", actionName: "Roll back config file",
      riskLevel: "high", autoApproved: false, requesterId: "user_1", teamId: "team_a", serverId: "srv_a", targetServerIds: [],
      params: JSON.stringify({ serverId: "srv_a", configPath: "/etc/nginx/nginx.conf", backupId: BACKUP, expectedAfterSha256: AFTER, force: false, rollbackOf: "act_src" }),
    };
    prismaMock.aiHostedAction.findFirst.mockResolvedValue(card);
    commandServiceMock.createCommandRequest.mockResolvedValue({ id: "cmd_rb", requiresApproval: false, status: "APPROVED" });
    await confirmHostedAction("act_rb", requester);
    const [payload, , , , options] = commandServiceMock.createCommandRequest.mock.calls[0]!;
    expect(payload.command).toContain(" restore '/etc/nginx/nginx.conf' ");
    expect(payload.command).toContain(BACKUP);
    expect(payload.command).toContain(AFTER);
    expect(payload).toMatchObject({ serverIds: ["srv_a"], idempotencyKey: "ai-hosted-action:act_rb" });
    expect(options).toMatchObject({ origin: "AI_CHAT" });
  });

  it("keeps separation of duties: a requester without self-review may not approve their own rollback", async () => {
    const { approveHostedAction } = await import("../hosted-service");
    const approver = {
      userId: "user_1", roles: ["operator"] as RoleKey[], currentTeamId: "team_a",
      permissions: ["ai:chat", "ai:action:approve", "command:approve", "command:create", "command:execute", "server:ssh"] as Permission[],
    };
    prismaMock.aiHostedAction.findFirst.mockResolvedValue({
      id: "act_rb", conversationId: "conv", toolCallId: null, status: "PENDING_APPROVAL", actionType: "rollback_config", actionName: "Roll back config file",
      riskLevel: "high", autoApproved: false, requesterId: "user_1", teamId: "team_a", serverId: "srv_a", targetServerIds: [],
      params: JSON.stringify({ serverId: "srv_a", configPath: "/etc/nginx/nginx.conf", backupId: BACKUP, expectedAfterSha256: AFTER, rollbackOf: "act_src" }),
    });
    await expect(approveHostedAction("act_rb", approver)).rejects.toThrow();
    expect(commandServiceMock.createCommandRequest).not.toHaveBeenCalled();
  });
});

describe("config change / rollback outcome projection (frozen shapes)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation((write: (tx: typeof prismaMock) => unknown) => write(prismaMock));
    prismaMock.$queryRaw.mockResolvedValue([{ id: "conv" }]);
    prismaMock.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.aiMessage.updateMany.mockResolvedValue({ count: 1 });
    authzMock.assertRequesterMayExecuteCommand.mockResolvedValue({ ok: true });
  });

  function command(overrides: Record<string, unknown> = {}) {
    prismaMock.commandRequest.findUnique.mockResolvedValue({
      id: "cmd_1", status: "COMPLETED", command: "python3 -I -c 'program' write ...", teamId: "team_a", requesterId: "user_1",
      idempotencyKey: "ai-hosted-action:act_1", riskReasons: [], canaryFirst: false, maxConcurrency: 5, stopOnFailure: false, haltReason: null, haltedAt: null,
      approvals: [], ...overrides,
    });
  }

  function target(stdout: string, overrides: Record<string, unknown> = {}) {
    return {
      id: "tgt_1", serverId: "srv_a", status: "COMPLETED", exitCode: 0, stdout, stderr: "", finishedAt: new Date(), outcomeUnknown: false,
      dispatchOrder: 0, skipReason: null, server: { id: "srv_a", name: "web-1", host: "10.0.0.8", teamId: "team_a" }, ...overrides,
    };
  }

  function projected() {
    const update = prismaMock.aiHostedAction.updateMany.mock.calls.at(-1)![0] as { data: { result: string } };
    const message = prismaMock.aiMessage.upsert.mock.calls.at(-1)![0] as { update: { content: string } };
    return { result: JSON.parse(update.data.result), toolMessage: JSON.parse(message.update.content) };
  }

  it("writes result.configChange in its frozen v1 shape and keeps program and content out of the tool message", async () => {
    const { projectCommandOutcomeToHostedAction } = await import("../hosted-outcome");
    command();
    prismaMock.aiHostedAction.findFirst.mockResolvedValue({
      id: "act_1", conversationId: "conv", toolCallId: "call", requesterId: "user_1", teamId: "team_a", status: "EXECUTING", riskReasons: [],
      commandRequestId: "cmd_1", completedAt: null, actionType: "modify_config", createdAt: new Date(),
      params: JSON.stringify({ configPath: "/etc/nginx/nginx.conf", content: "SECRET_CONTENT", configPreview: { diff: "-old\n+new" } }),
    });
    const trailer = { ok: true, op: "write", status: "applied", path: "/etc/nginx/nginx.conf", protected: false, existed: true, beforeSha256: BEFORE, afterSha256: AFTER, backupId: BACKUP };
    prismaMock.commandTarget.findMany.mockResolvedValue([target(`VCH_CONFIG_RESULT ${JSON.stringify(trailer)}\n`)]);
    expect(await projectCommandOutcomeToHostedAction("cmd_1")).toBe(true);
    const { result, toolMessage } = projected();
    expect(result.configChange).toEqual({ v: 1, path: "/etc/nginx/nginx.conf", protected: false, beforeSha256: BEFORE, afterSha256: AFTER, backupId: BACKUP, status: "applied" });
    expect(result.command).toBeNull();
    expect(toolMessage.configChange).toEqual(result.configChange);
    expect(toolMessage).not.toHaveProperty("command");
    expect(toolMessage).not.toHaveProperty("stdout");
    expect(JSON.stringify(toolMessage)).not.toContain("SECRET_CONTENT");
    expect(JSON.stringify(toolMessage)).not.toContain("+new");
  });

  it("records a failed write's reason without a backup id", async () => {
    const { projectCommandOutcomeToHostedAction } = await import("../hosted-outcome");
    command({ status: "FAILED" });
    prismaMock.aiHostedAction.findFirst.mockResolvedValue({
      id: "act_1", conversationId: "conv", toolCallId: "call", requesterId: "user_1", teamId: "team_a", status: "EXECUTING", riskReasons: [],
      commandRequestId: "cmd_1", completedAt: null, actionType: "modify_config", createdAt: new Date(),
      params: JSON.stringify({ configPath: "/etc/nginx/nginx.conf", configPreview: { beforeSha256: BEFORE, afterSha256: AFTER } }),
    });
    prismaMock.commandTarget.findMany.mockResolvedValue([target('VCH_CONFIG_RESULT {"ok":false,"op":"write","error":"before_changed"}\n', { status: "FAILED", exitCode: 3 })]);
    await projectCommandOutcomeToHostedAction("cmd_1");
    expect(projected().result.configChange).toEqual({ v: 1, path: "/etc/nginx/nginx.conf", protected: false, beforeSha256: BEFORE, afterSha256: AFTER, backupId: null, status: "failed:before_changed" });
  });

  it("writes result.rollback in its frozen v1 shape", async () => {
    const { projectCommandOutcomeToHostedAction } = await import("../hosted-outcome");
    command({ idempotencyKey: "ai-hosted-action:act_rb" });
    const createdAt = new Date("2026-11-28T01:02:03.000Z");
    prismaMock.aiHostedAction.findFirst.mockResolvedValue({
      id: "act_rb", conversationId: "conv", toolCallId: null, requesterId: "user_1", teamId: "team_a", status: "EXECUTING", riskReasons: [],
      commandRequestId: "cmd_1", completedAt: null, actionType: "rollback_config", createdAt,
      params: JSON.stringify({ configPath: "/etc/nginx/nginx.conf", backupId: BACKUP, rollbackOf: "act_src" }),
    });
    prismaMock.commandTarget.findMany.mockResolvedValue([target(`VCH_CONFIG_RESULT ${JSON.stringify({ ok: true, op: "restore", status: "restored", path: "/etc/nginx/nginx.conf", backupId: BACKUP, restoredSha256: BEFORE, previousSha256: AFTER })}\n`)]);
    await projectCommandOutcomeToHostedAction("cmd_1");
    const update = prismaMock.aiHostedAction.updateMany.mock.calls.at(-1)![0] as { data: { result: string } };
    expect(JSON.parse(update.data.result).rollback).toEqual({
      v: 1, sourceActionId: "act_src", backupId: BACKUP, restoredSha256: BEFORE, actionId: "act_rb", requestedAt: "2026-11-28T01:02:03.000Z",
    });
    // A page-created rollback has no model tool call to answer.
    expect(prismaMock.aiMessage.upsert).not.toHaveBeenCalled();
  });

  it("tells the model in the reply to the change that it was rolled back, once it was", async () => {
    const { projectCommandOutcomeToHostedAction } = await import("../hosted-outcome");
    prismaMock.aiHostedAction.findFirst.mockResolvedValue({
      id: "act_rb", conversationId: "conv", toolCallId: null, requesterId: "user_1", teamId: "team_a", status: "EXECUTING", riskReasons: [],
      commandRequestId: "cmd_1", completedAt: null, actionType: "rollback_config", createdAt: new Date(),
      params: JSON.stringify({ configPath: "/etc/nginx/nginx.conf", backupId: BACKUP, rollbackOf: "act_src" }),
    });
    prismaMock.aiMessage.findFirst.mockResolvedValue({ content: JSON.stringify({ actionId: "act_src", success: true, configChange: { status: "applied" } }) });
    command({ status: "FAILED", idempotencyKey: "ai-hosted-action:act_rb" });
    prismaMock.commandTarget.findMany.mockResolvedValue([target('VCH_CONFIG_RESULT {"ok":false,"op":"restore","error":"after_changed"}\n', { status: "FAILED", exitCode: 3 })]);
    await projectCommandOutcomeToHostedAction("cmd_1");
    expect(prismaMock.aiMessage.updateMany).not.toHaveBeenCalled();

    command({ idempotencyKey: "ai-hosted-action:act_rb" });
    prismaMock.commandTarget.findMany.mockResolvedValue([target(`VCH_CONFIG_RESULT ${JSON.stringify({ ok: true, op: "restore", status: "restored", path: "/etc/nginx/nginx.conf", backupId: BACKUP, restoredSha256: BEFORE, previousSha256: AFTER })}\n`)]);
    await projectCommandOutcomeToHostedAction("cmd_1");
    const [{ where, data }] = prismaMock.aiMessage.updateMany.mock.calls.at(-1)! as [{ where: unknown; data: { content: string } }];
    expect(where).toEqual({ id: "act_src", conversationId: "conv", role: "tool" });
    expect(JSON.parse(data.content)).toEqual({ actionId: "act_src", success: true, configChange: { status: "applied" }, rolledBack: { at: expect.any(String), restoredSha256: BEFORE } });
  });

  it("summarizes canary, halt and skipped targets of a multi-target run for the model and the page", async () => {
    const { projectCommandOutcomeToHostedAction } = await import("../hosted-outcome");
    command({ status: "FAILED", command: "uptime", canaryFirst: true, maxConcurrency: 2, stopOnFailure: true, haltReason: "CANARY_FAILED", haltedAt: new Date("2026-11-28T00:00:00Z") });
    prismaMock.aiHostedAction.findFirst.mockResolvedValue({
      id: "act_1", conversationId: "conv", toolCallId: "call", requesterId: "user_1", teamId: "team_a", status: "EXECUTING", riskReasons: [],
      commandRequestId: "cmd_1", completedAt: null, actionType: "execute_command", createdAt: new Date(), params: "{}",
    });
    prismaMock.commandTarget.findMany.mockResolvedValue([
      target("boom", { status: "FAILED", exitCode: 1 }),
      target("", { id: "tgt_2", serverId: "srv_b", status: "CANCELLED", exitCode: null, dispatchOrder: 1, skipReason: "CANARY_FAILED", server: { id: "srv_b", name: "web-2", host: "10.0.0.9", teamId: "team_a" } }),
    ]);
    await projectCommandOutcomeToHostedAction("cmd_1");
    const { result, toolMessage } = projected();
    expect(result.rollout).toMatchObject({ canaryFirst: true, maxConcurrency: 2, stopOnFailure: true, haltReason: "CANARY_FAILED", total: 2, failed: 1, skipped: 1, completed: 0 });
    expect(result.targets[1]).toMatchObject({ serverId: "srv_b", dispatchOrder: 1, skipReason: "CANARY_FAILED" });
    expect(toolMessage.rollout).toMatchObject({ haltReason: "CANARY_FAILED", skipped: 1 });
    expect(toolMessage.targets).toEqual([
      expect.objectContaining({ serverName: "web-1", status: "FAILED", exitCode: 1, skipReason: null }),
      expect.objectContaining({ serverName: "web-2", status: "CANCELLED", skipReason: "CANARY_FAILED" }),
    ]);
  });
});
