import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  prisma: {
    commandRequest: { findFirst: vi.fn() },
    server: { findMany: vi.fn() },
    aiHostedAction: { findFirst: vi.fn() },
    aiMessage: { findMany: vi.fn() },
    auditLog: { findMany: vi.fn() },
    deploymentRun: { findMany: vi.fn() },
    deploymentRollbackRun: { findMany: vi.fn() },
    ticket: { findMany: vi.fn() },
  },
  fetchTargetOutputTails: vi.fn(),
  withVisibleCommandLogs: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/command/target-output", () => ({
  COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8000,
  fetchTargetOutputTails: mocks.fetchTargetOutputTails,
}));
vi.mock("@/lib/command/visibility", async () => {
  const actual = await vi.importActual<typeof import("@/lib/command/visibility")>("@/lib/command/visibility");
  return {
    ...actual,
    withVisibleCommandLogs: mocks.withVisibleCommandLogs,
  };
});

import { getAuditEvidenceChain } from "@/lib/composition/audit-chain";

const viewerSession: SessionPayload = {
  userId: "user-auditor",
  username: "auditor",
  roles: ["viewer"],
  permissions: ["audit:read", "server:read"],
  currentTeamId: "team-1",
  mustChangePassword: false,
};

// The creator still holds what the action needs today (modify_config: server:ssh + command:create).
const creatorSession: SessionPayload = {
  userId: "user-creator",
  username: "creator",
  roles: ["operator"],
  permissions: ["audit:read", "ai:chat", "server:read", "server:ssh", "command:read", "command:create", "command:approve", "ticket:read", "deploy:read"],
  currentTeamId: "team-1",
  mustChangePassword: false,
};

const baseRequest = {
  id: "cr-1",
  title: "Restart app",
  command: "systemctl restart app --token=API_KEY=secret1234",
  reason: "deploy",
  status: "COMPLETED",
  origin: "AI_CHAT",
  riskLevel: "high",
  riskReasons: ["high.service_restart"],
  decisionSource: "REVIEWER",
  policyEvidence: {
    v: 1,
    degraded: false,
    overridden: true,
    origin: "AI_CHAT",
    effectivePolicy: "always",
    platform: { command: "never", ai: "high_risk", deploy: "always", ceiling: "full_auto", allowCritical: false },
    effective: { command: "always", ai: "always", deploy: "always", ceiling: "confirm", allowCritical: false },
    rules: [{ id: "r1", version: 1, scope: "customer_tag", scopeKey: "team:team-1|tag:prod", teamId: "team-1", serverTag: "prod" }],
    perTarget: [{ serverId: "srv-1", ruleIds: ["r1"] }, { serverId: "srv-other", ruleIds: ["r1"] }],
  },
  canaryFirst: true,
  maxConcurrency: 2,
  stopOnFailure: true,
  haltReason: null,
  haltedAt: null,
  requesterId: "user-creator",
  teamId: "team-1",
  idempotencyKey: "ai-hosted-action:act-1",
  initiatedByType: "ASSISTANT",
  createdAt: new Date("2026-11-28T01:00:00Z"),
  updatedAt: new Date("2026-11-28T01:05:00Z"),
  requester: { id: "user-creator", username: "creator", displayName: "Creator" },
  approvals: [
    {
      id: "apr-1",
      approved: true,
      comment: "LGTM",
      createdAt: new Date("2026-11-28T01:01:00Z"),
      approver: { id: "user-approver", username: "approver", displayName: "Approver" },
    },
  ],
  targets: [
    {
      id: "tgt-1",
      serverId: "srv-1",
      dispatchOrder: 0,
      status: "COMPLETED",
      skipReason: null,
      executionChannel: "AGENT",
      fallbackReason: null,
      outcomeUnknown: false,
      exitCode: 0,
      startedAt: new Date("2026-11-28T01:02:00Z"),
      finishedAt: new Date("2026-11-28T01:03:00Z"),
      server: { id: "srv-1", name: "prod-1", host: "10.0.0.1", port: 22, teamId: "team-1" },
    },
    {
      id: "tgt-2",
      serverId: "srv-other",
      dispatchOrder: 1,
      status: "COMPLETED",
      skipReason: null,
      executionChannel: "SSH",
      fallbackReason: null,
      outcomeUnknown: false,
      exitCode: 0,
      startedAt: new Date("2026-11-28T01:02:00Z"),
      finishedAt: new Date("2026-11-28T01:03:00Z"),
      server: { id: "srv-other", name: "transferred", host: "10.0.0.2", port: 22, teamId: "team-2" },
    },
  ],
  executionLogs: [
    { id: "log-1", serverId: "srv-1", summary: "Command completed on prod-1", createdAt: new Date("2026-11-28T01:03:00Z") },
  ],
};

describe("getAuditEvidenceChain (INV-A1..A6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue({
      id: "act-1",
      conversationId: "conv-1",
      messageId: "msg-1",
      toolCallId: "call-1",
      serverId: "srv-1",
      actionType: "modify_config",
      actionName: "Update nginx",
      params: JSON.stringify({ path: "/etc/nginx/app.conf", content: "secret-body-never-for-others", rollbackOf: "act-0" }),
      status: "COMPLETED",
      riskLevel: "high",
      effectiveRisk: "high",
      decisionSource: "REVIEWER",
      modeAtDecision: "CONFIRM",
      result: JSON.stringify({
        configChange: { v: 1, path: "/etc/nginx/app.conf", protected: false, beforeSha256: "aaa", afterSha256: "bbb", backupId: "chg-1" },
      }),
      createdAt: new Date("2026-11-28T00:59:00Z"),
      approvedAt: new Date("2026-11-28T01:01:00Z"),
      executedAt: new Date("2026-11-28T01:02:00Z"),
      completedAt: new Date("2026-11-28T01:03:00Z"),
      conversation: { id: "conv-1", title: "Private Ops Chat", createdBy: "user-creator", teamId: "team-1" },
    });
    mocks.prisma.aiMessage.findMany.mockResolvedValue([
      { id: "m-1", role: "USER", content: "Please update API_KEY=mysecret1234", createdAt: new Date("2026-11-28T00:58:00Z") },
    ]);
    mocks.prisma.auditLog.findMany.mockResolvedValue([
      {
        id: "al-1",
        action: "command.submit",
        severity: "INFO",
        createdAt: new Date("2026-11-28T01:00:00Z"),
        actor: { id: "user-creator", username: "creator", displayName: "Creator" },
        detail: { commandRequestId: "cr-1", status: "COMPLETED", secretLeakShouldDrop: "nope" },
      },
    ]);
    mocks.prisma.deploymentRun.findMany.mockResolvedValue([]);
    mocks.prisma.deploymentRollbackRun.findMany.mockResolvedValue([]);
    mocks.prisma.ticket.findMany.mockResolvedValue([
      { id: "t-1", ticketNo: "TK-1", title: "Incident", status: "OPEN", priority: "HIGH", description: "Private ticket body", createdAt: new Date("2026-11-28T01:00:00Z") },
    ]);
    mocks.fetchTargetOutputTails.mockResolvedValue(
      new Map([["tgt-1", { stdout: "AUTH_TOKEN=supersecretvalue999", stderr: "" }]]),
    );
    mocks.withVisibleCommandLogs.mockImplementation(async (rows) => rows);
  });

  it("throws 404 (NotFoundError) when request is outside tenant scope", async () => {
    mocks.prisma.commandRequest.findFirst.mockResolvedValueOnce(null);
    await expect(getAuditEvidenceChain("cr-other-tenant", viewerSession)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("strips command body, AI conversation messages, params, outputs, admin policyTags, and cross-tenant targets for non-creator viewer", async () => {
    mocks.prisma.commandRequest.findFirst.mockResolvedValueOnce(baseRequest);
    const chain = await getAuditEvidenceChain("cr-1", viewerSession);

    expect(chain.commandRequest.commandHidden).toBe(true);
    expect(chain.commandRequest.command).toBe("");
    expect(chain.commandRequest.policyEvidence?.rules[0]?.serverTag).toBeNull();
    expect(chain.commandRequest.policyEvidence?.perTarget?.map((t) => t.serverId)).toEqual(["srv-1"]);

    // non-creator sees metadata only, NEVER conversation messages or params
    expect(chain.aiOrigin?.conversationVisible).toBe(false);
    expect(chain.aiOrigin?.conversationTitle).toBeNull();
    expect(chain.aiOrigin?.messages).toEqual([]);
    expect(chain.aiOrigin?.paramsSummary).toBeNull();
    expect(chain.aiOrigin?.configChange?.backupId).toBe("chg-1");
    expect(mocks.prisma.aiMessage.findMany).not.toHaveBeenCalled();

    // transferred server tgt-2 is hidden without leaking its serverId
    expect(chain.targets.totalCount).toBe(2);
    expect(chain.targets.hiddenTargetCount).toBe(1);
    expect(chain.targets.items).toHaveLength(1);
    expect(chain.targets.items[0]?.stdout).toBeNull();

    // Curated audit detail strips uncurated keys
    expect(chain.auditLogs[0]?.detail).toEqual({ commandRequestId: "cr-1", status: "COMPLETED" });
    // Ticket description omitted without ticket:read
    expect(chain.tickets[0]?.description).toBeUndefined();
  });

  it("returns masked output tails and masked AI messages to the conversation creator", async () => {
    mocks.prisma.commandRequest.findFirst.mockResolvedValueOnce(baseRequest);
    const chain = await getAuditEvidenceChain("cr-1", creatorSession);

    expect(chain.commandRequest.commandHidden).toBe(false);
    expect(chain.aiOrigin?.conversationVisible).toBe(true);
    expect(chain.aiOrigin?.messages[0]?.content).toContain("API_KEY=[REDACTED]");
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("content");
    expect(chain.targets.items[0]?.stdout).toBe("AUTH_TOKEN=[REDACTED]");
    expect(chain.approvals.visible).toBe(true);
    expect(chain.approvals.items).toHaveLength(1);
  });

  it("does not promote an audit reader to command or private chat access through the owner's identity", async () => {
    mocks.prisma.commandRequest.findFirst.mockResolvedValueOnce(baseRequest);
    const chain = await getAuditEvidenceChain("cr-1", { ...creatorSession, roles: [], permissions: ["audit:read", "server:read"] });
    expect(chain.aiOrigin).toMatchObject({ conversationVisible: false, conversationTitle: null, messages: [], paramsSummary: null });
    expect(chain.commandRequest).toMatchObject({ command: "", commandHidden: true, reason: null });
    expect(chain.approvals.items).toEqual([]);
    expect(mocks.prisma.aiMessage.findMany).not.toHaveBeenCalled();
    expect(mocks.fetchTargetOutputTails).not.toHaveBeenCalled();
  });

  it.each(["srv-1", null])("scopes rollback runs and hides target data for an inaccessible or deleted primary server (%j)", async serverId => {
    mocks.prisma.commandRequest.findFirst.mockResolvedValueOnce(baseRequest);
    mocks.prisma.server.findMany.mockResolvedValue([]);
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValueOnce({
      id: "act-1",
      conversationId: "conv-1",
      messageId: "msg-1",
      serverId,
      actionType: "modify_config",
      actionName: "Modify config",
      params: JSON.stringify({
        serverId: "srv-1", serverQuery: "web-1",
        configPath: "/etc/nginx/app.conf", expectedAfterSha256: "bbb", backupId: "chg-1",
        content: "secret-body",
        configPreview: { v: 1, status: "diff", path: "/etc/nginx/app.conf", diff: "+secret" },
        serverSnapshot: { id: "srv-1", name: "web-1", host: "10.0.0.1" },
      }),
      status: "COMPLETED",
      riskLevel: "high",
      effectiveRisk: "high",
      decisionSource: "REVIEWER",
      modeAtDecision: "CONFIRM",
      result: JSON.stringify({ configChange: { path: "/etc/nginx/app.conf" }, rollback: { backupId: "chg-1" } }),
      createdAt: new Date("2026-11-28T00:59:00Z"),
      approvedAt: new Date("2026-11-28T01:01:00Z"),
      executedAt: new Date("2026-11-28T01:02:00Z"),
      completedAt: new Date("2026-11-28T01:03:00Z"),
      conversation: { id: "conv-1", title: "Private Ops Chat", createdBy: "user-creator", teamId: "team-1" },
    });
    mocks.prisma.deploymentRollbackRun.findMany.mockResolvedValueOnce([
      { id: "rb-1", sourceRunId: "run-9", status: "COMPLETED", createdAt: new Date("2026-11-28T01:05:00Z") },
    ]);

    const chain = await getAuditEvidenceChain("cr-1", { ...creatorSession, permissions: ["audit:read", "ai:chat", "server:read", "server:ssh", "command:create", "deploy:read"] });

    expect(mocks.prisma.deploymentRollbackRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([expect.objectContaining({ sourceRun: expect.any(Object) })]),
        }),
      }),
    );
    expect(chain.deployments.rollbacks).toEqual([
      { id: "rb-1", sourceRunId: "run-9", status: "COMPLETED", createdAt: "2026-11-28T01:05:00.000Z" },
    ]);
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("configPreview");
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("serverSnapshot");
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("serverId");
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("serverQuery");
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("configPath");
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("expectedAfterSha256");
    expect(chain.aiOrigin?.paramsSummary).not.toHaveProperty("backupId");
    expect(chain.aiOrigin).toMatchObject({ configChange: null, rollback: null });
    expect(chain.aiOrigin?.paramsSummary).not.toBeNull();
  });
});
