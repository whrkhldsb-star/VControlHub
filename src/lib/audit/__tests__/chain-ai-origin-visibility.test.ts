import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    approvalPolicyOverride: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    setting: { findMany: vi.fn() },
    server: { findMany: vi.fn() },
    team: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    commandRequest: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    commandTarget: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    commandApproval: { create: vi.fn() },
    executionLog: { create: vi.fn(), createMany: vi.fn() },
    job: { findMany: vi.fn(), create: vi.fn() },
    serverAgentJob: { findMany: vi.fn(), updateMany: vi.fn() },
    aiHostedAction: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
    aiConversation: { findFirst: vi.fn() },
    aiMessage: { findMany: vi.fn() },
    auditLog: { findMany: vi.fn() },
    deploymentRun: { findMany: vi.fn() },
    deploymentRollbackRun: { findMany: vi.fn() },
    ticket: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
  auditUserAction: vi.fn(),
  publishOperationTasksUpdated: vi.fn(),
  enqueueCommandExecutionJob: vi.fn(),
  enqueueApprovedCommandExecution: vi.fn(),
  notifyCommandResult: vi.fn().mockResolvedValue(undefined),
  fetchTargetOutputTails: vi.fn().mockResolvedValue(new Map()),
  withVisibleCommandLogs: vi.fn(async (rows: unknown[]) => rows),
}));

vi.mock("@/lib/db", () => ({
  prisma: mocks.prisma,
  isUniqueViolation: () => false,
}));
vi.mock("@/lib/command/output-masker-settings", () => ({
  maskOutputAtRestFor: vi.fn(async (io: { stdout: string | null; stderr: string | null }) => io),
}));
vi.mock("@/lib/command/target-output", () => ({
  COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8000,
  fetchTargetOutputTails: mocks.fetchTargetOutputTails,
}));
vi.mock("@/lib/command/visibility", async () => {
  const actual = await vi.importActual<typeof import("@/lib/command/visibility")>("@/lib/command/visibility");
  return { ...actual, withVisibleCommandLogs: mocks.withVisibleCommandLogs };
});
import { invalidateApprovalPolicyCache } from "@/lib/command/approval-policy-settings";
import { getAuditEvidenceChain } from "@/lib/composition/audit-chain";

describe("R20 post-merge deep audit regressions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    invalidateApprovalPolicyCache();
    mocks.prisma.$transaction.mockImplementation(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
      fn(mocks.prisma),
    );
    mocks.prisma.setting.findMany.mockResolvedValue([]);
    mocks.prisma.approvalPolicyOverride.findMany.mockResolvedValue([]);
    mocks.prisma.job.findMany.mockResolvedValue([]);
    mocks.notifyCommandResult.mockResolvedValue(undefined);
    mocks.fetchTargetOutputTails.mockResolvedValue(new Map());
    mocks.withVisibleCommandLogs.mockImplementation(async (rows: unknown[]) => rows);
  });

  it("omits aiOrigin.configChange and rollback in audit chain when primary server is not visible", async () => {
    mocks.prisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "cr-hidden-srv",
      title: "Modify config",
      command: "python3 -I -c ...",
      reason: null,
      status: "COMPLETED",
      origin: "AI_CHAT",
      riskLevel: "high",
      riskReasons: [],
      decisionSource: "REVIEWER",
      policyEvidence: null,
      canaryFirst: false,
      maxConcurrency: 5,
      stopOnFailure: false,
      haltReason: null,
      haltedAt: null,
      requesterId: "u-other",
      teamId: "team-1",
      idempotencyKey: "ai-hosted-action:act-1",
      initiatedByType: "ASSISTANT",
      createdAt: new Date(),
      updatedAt: new Date(),
      requester: { id: "u-other", username: "other", displayName: null },
      approvals: [],
      targets: [
        {
          id: "t-1",
          serverId: "srv-1",
          dispatchOrder: 0,
          status: "COMPLETED",
          skipReason: null,
          executionChannel: "SSH",
          fallbackReason: null,
          outcomeUnknown: false,
          exitCode: 0,
          startedAt: new Date(),
          finishedAt: new Date(),
          server: { id: "srv-1", name: "web-1", host: "10.0.0.1", port: 22, teamId: "team-1" },
        },
      ],
      executionLogs: [],
    });
    mocks.prisma.server.findMany.mockResolvedValueOnce([]);
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValueOnce({
      id: "act-1",
      conversationId: "conv-1",
      messageId: "msg-1",
      serverId: "srv-1",
      actionType: "modify_config",
      actionName: "Update config",
      params: JSON.stringify({ configPath: "/etc/nginx/secret.conf" }),
      status: "COMPLETED",
      riskLevel: "high",
      effectiveRisk: "high",
      decisionSource: "REVIEWER",
      modeAtDecision: "CONFIRM",
      result: JSON.stringify({
        configChange: { v: 1, path: "/etc/nginx/secret.conf", protected: false, beforeSha256: "a", afterSha256: "b", backupId: "cfg_1" },
      }),
      createdAt: new Date(),
      approvedAt: null,
      executedAt: null,
      completedAt: new Date(),
      conversation: { id: "conv-1", title: "Private", createdBy: "u-other", teamId: "team-1" },
    });
    mocks.prisma.auditLog.findMany.mockResolvedValueOnce([]);
    mocks.prisma.deploymentRun.findMany.mockResolvedValueOnce([]);
    mocks.prisma.deploymentRollbackRun.findMany.mockResolvedValueOnce([]);
    mocks.prisma.ticket.findMany.mockResolvedValueOnce([]);

    const chain = await getAuditEvidenceChain("cr-hidden-srv", {
      userId: "auditor",
      username: "auditor",
      roles: ["viewer"],
      permissions: ["audit:read"], // no server:read
      currentTeamId: "team-1",
      mustChangePassword: false,
    });
    expect(chain.aiOrigin?.configChange).toBeNull();
    expect(chain.aiOrigin?.rollback).toBeNull();
  });
});
