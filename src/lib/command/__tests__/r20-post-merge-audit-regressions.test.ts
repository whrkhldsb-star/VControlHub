import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError, ForbiddenError } from "@/lib/errors";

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
vi.mock("@/lib/audit/service", () => ({
  auditUserAction: mocks.auditUserAction,
}));
vi.mock("@/lib/ws/operation-task-events", () => ({
  publishOperationTasksUpdated: mocks.publishOperationTasksUpdated,
}));
vi.mock("@/lib/notification/service", () => ({
  notifyCommandPending: vi.fn().mockResolvedValue(undefined),
  notifyCommandResult: mocks.notifyCommandResult,
}));
vi.mock("@/lib/command/execution-queue", () => ({
  COMMAND_EXECUTION_JOB_TYPE: "command.execute",
  enqueueCommandExecutionJob: mocks.enqueueCommandExecutionJob,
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

import { updateApprovalPolicyOverride } from "@/lib/command/approval-policy-overrides-service";
import {
  getScopedApprovalPolicies,
  invalidateApprovalPolicyCache,
  MAX_LOADED_POLICY_OVERRIDES,
} from "@/lib/command/approval-policy-settings";
import { recoverStaleRunningCommandRequests } from "@/lib/command/service-recovery";
import { reviewCommandRequest } from "@/lib/command/service-requests";
import { getPendingActions } from "@/lib/ai/hosted-service";
import { getConversationById } from "@/lib/ai/service-crud";
import { configChangeFromTrailer } from "@/lib/ai/hosted-config-change";
import { getAuditEvidenceChain } from "@/lib/audit/chain-service";
import { findMissingTeamIds } from "@/lib/system/import-id-alignment";

const platformAdminNoAiOps: SessionPayload = {
  userId: "admin-1",
  username: "admin",
  roles: ["admin"],
  permissions: ["user:manage", "team:manage", "server:read"],
  currentTeamId: null,
  mustChangePassword: false,
};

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

  it("blocks an admin without ai:ops:manage from disabling or re-scoping an existing AI-ceiling override", async () => {
    mocks.prisma.approvalPolicyOverride.findUnique.mockResolvedValue({
      id: "ovr-1",
      version: 1,
      scopeKey: "tag:prod",
      teamId: null,
      serverTag: "prod",
      commandApprovalPolicy: "always",
      aiCommandApprovalPolicy: null,
      deployApprovalPolicy: null,
      aiMaxAutomationMode: "confirm",
      aiFullAutoAllowCritical: false,
      description: "Prod AI ceiling",
      enabled: true,
      createdById: "root",
      updatedById: "root",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Attempt 1: disable rule without touching aiMaxAutomationMode/aiFullAutoAllowCritical
    await expect(
      updateApprovalPolicyOverride(
        "ovr-1",
        {
          teamId: null,
          serverTag: "prod",
          commandApprovalPolicy: "always",
          aiCommandApprovalPolicy: null,
          deployApprovalPolicy: null,
          aiMaxAutomationMode: "confirm",
          aiFullAutoAllowCritical: false,
          description: "Prod AI ceiling",
          enabled: false,
          expectedVersion: 1,
        },
        platformAdminNoAiOps,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Attempt 2: move rule away from prod tag without touching AI fields
    await expect(
      updateApprovalPolicyOverride(
        "ovr-1",
        {
          teamId: null,
          serverTag: "dev",
          commandApprovalPolicy: "always",
          aiCommandApprovalPolicy: null,
          deployApprovalPolicy: null,
          aiMaxAutomationMode: "confirm",
          aiFullAutoAllowCritical: false,
          description: "Prod AI ceiling",
          enabled: true,
          expectedVersion: 1,
        },
        platformAdminNoAiOps,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("fails closed when approval_policy_overrides exceeds MAX_LOADED_POLICY_OVERRIDES", async () => {
    mocks.prisma.approvalPolicyOverride.findMany.mockResolvedValueOnce(
      Array.from({ length: MAX_LOADED_POLICY_OVERRIDES + 1 }, (_, i) => ({
        id: `ovr-${i}`,
        version: 1,
        teamId: null,
        serverTag: `tag-${i}`,
        commandApprovalPolicy: "never",
        aiCommandApprovalPolicy: null,
        deployApprovalPolicy: null,
        aiMaxAutomationMode: null,
        aiFullAutoAllowCritical: null,
        description: null,
      })),
    );

    const res = await getScopedApprovalPolicies({
      targets: [{ serverId: "srv-1", teamId: "team-1", policyTags: ["tag-0"] }],
      fresh: true,
    });
    expect(res.degraded).toBe(true);
    expect(res.policies.commandApprovalPolicy).toBe("always");
    expect(res.policies.aiMaxAutomationMode).toBe("confirm");
  });

  it("halts rollout with AUTHORIZATION_REVOKED during crash recovery when Agent claim was denied, and resists stderr spoofing", async () => {
    const staleDate = new Date("2026-11-28T00:00:00Z");
    const now = new Date("2026-11-28T01:00:00Z");

    // Case 1: Genuine hub claim denial (claimedAt: null) -> MUST halt even with stopOnFailure=false
    mocks.prisma.commandRequest.findMany.mockResolvedValueOnce([
      {
        id: "cr-denied",
        status: "RUNNING",
        teamId: "team-1",
        requesterId: "u1",
        executionEpoch: 1,
        canaryFirst: false,
        stopOnFailure: false,
        haltReason: null,
        workerId: "w-dead",
        workerHeartbeatAt: staleDate,
        targets: [
          { id: "t-1", status: "RUNNING", dispatchOrder: 0, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: staleDate, skipReason: null },
          { id: "t-2", status: "APPROVED", dispatchOrder: 1, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: null, skipReason: null },
        ],
      },
    ]);
    mocks.prisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.commandTarget.findMany.mockResolvedValueOnce([
      { id: "t-1", status: "RUNNING", dispatchOrder: 0, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: staleDate, exitCode: null, skipReason: null },
      { id: "t-2", status: "APPROVED", dispatchOrder: 1, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: null, exitCode: null, skipReason: null },
    ]);
    const deniedJob = [
      {
        id: "aj-1",
        commandTargetId: "t-1",
        status: "FAILED",
        stdout: "",
        stderr: "Command dispatch denied: requester disabled",
        exitCode: 255,
        claimedAt: null,
        completedAt: staleDate,
      },
    ];
    mocks.prisma.serverAgentJob.findMany
      .mockResolvedValueOnce(deniedJob)
      .mockResolvedValueOnce(deniedJob);

    await recoverStaleRunningCommandRequests(now);

    expect(mocks.prisma.commandTarget.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "t-2" },
        data: expect.objectContaining({ status: "CANCELLED", skipReason: "AUTHORIZATION_REVOKED" }),
      }),
    );
    expect(mocks.enqueueCommandExecutionJob).not.toHaveBeenCalled();

    // Case 2: Remote command printed "Command dispatch denied:" AFTER being claimed (claimedAt != null)
    // Must NOT spoof AUTHORIZATION_REVOKED; with stopOnFailure=false, t-2 should resume!
    vi.resetAllMocks();
    mocks.prisma.$transaction.mockImplementation(async (fn: (tx: typeof mocks.prisma) => Promise<unknown>) =>
      fn(mocks.prisma),
    );
    mocks.prisma.setting.findMany.mockResolvedValue([]);
    mocks.prisma.job.findMany.mockResolvedValue([]);
    mocks.prisma.commandRequest.findMany.mockResolvedValueOnce([
      {
        id: "cr-spoof",
        status: "RUNNING",
        teamId: "team-1",
        requesterId: "u1",
        executionEpoch: 1,
        canaryFirst: false,
        stopOnFailure: false,
        haltReason: null,
        workerId: "w-dead",
        workerHeartbeatAt: staleDate,
        targets: [
          { id: "t-1", status: "RUNNING", dispatchOrder: 0, executionChannel: "AGENT", sshDispatchedAt: null, outcomeUnknown: true, startedAt: staleDate, skipReason: null },
          { id: "t-2", status: "APPROVED", dispatchOrder: 1, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: null, skipReason: null },
        ],
      },
    ]);
    mocks.prisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.commandTarget.findMany.mockResolvedValueOnce([
      { id: "t-1", status: "RUNNING", dispatchOrder: 0, executionChannel: "AGENT", sshDispatchedAt: null, outcomeUnknown: true, startedAt: staleDate, exitCode: null, skipReason: null },
      { id: "t-2", status: "APPROVED", dispatchOrder: 1, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: null, exitCode: null, skipReason: null },
    ]);
    const spoofedJob = [
      {
        id: "aj-2",
        commandTargetId: "t-1",
        status: "FAILED",
        stdout: "",
        stderr: "Command dispatch denied: spoofed from remote stdout",
        exitCode: 1,
        claimedAt: staleDate,
        completedAt: staleDate,
      },
    ];
    mocks.prisma.serverAgentJob.findMany
      .mockResolvedValueOnce(spoofedJob)
      .mockResolvedValueOnce(spoofedJob);

    await recoverStaleRunningCommandRequests(now);

    expect(mocks.enqueueCommandExecutionJob).toHaveBeenCalledTimes(1);
  });

  it("requeues an unclaimed expired Agent job (exit 124, claimedAt null) during crash recovery", async () => {
    const staleDate = new Date("2026-11-28T00:00:00Z");
    const now = new Date("2026-11-28T01:00:00Z");
    mocks.prisma.commandRequest.findMany.mockResolvedValueOnce([
      {
        id: "cr-unclaimed",
        status: "RUNNING",
        teamId: "team-1",
        requesterId: "u1",
        executionEpoch: 1,
        canaryFirst: false,
        stopOnFailure: true,
        haltReason: null,
        workerId: "w-dead",
        workerHeartbeatAt: staleDate,
        targets: [
          { id: "t-1", status: "RUNNING", dispatchOrder: 0, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: staleDate, skipReason: null },
        ],
      },
    ]);
    mocks.prisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.commandTarget.findMany.mockResolvedValueOnce([
      { id: "t-1", status: "RUNNING", dispatchOrder: 0, executionChannel: null, sshDispatchedAt: null, outcomeUnknown: false, startedAt: staleDate, exitCode: null, skipReason: null },
    ]);
    const unclaimedJob = [
      {
        id: "aj-124",
        commandTargetId: "t-1",
        status: "CANCELLED",
        stdout: null,
        stderr: "Agent did not pick the job up in time",
        exitCode: 124,
        claimedAt: null,
        completedAt: staleDate,
      },
    ];
    mocks.prisma.serverAgentJob.findMany
      .mockResolvedValueOnce(unclaimedJob)
      .mockResolvedValueOnce(unclaimedJob);

    await recoverStaleRunningCommandRequests(now);

    expect(mocks.prisma.commandTarget.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "t-1" },
        data: expect.objectContaining({ status: "APPROVED", startedAt: null, executionChannel: null, outcomeUnknown: false }),
      }),
    );
    expect(mocks.enqueueCommandExecutionJob).toHaveBeenCalledTimes(1);
  });

  it("sanitizes getPendingActions when server access is revoked", async () => {
    mocks.prisma.aiHostedAction.findMany.mockResolvedValueOnce([
      {
        id: "act-1",
        teamId: "team-1",
        serverId: "srv-revoked",
        params: JSON.stringify({
          configPath: "/etc/nginx/app.conf",
          content: "secret-content",
          configPreview: { v: 1, status: "diff", diff: "+secret" },
          serverSnapshot: { id: "srv-revoked", name: "web-1", host: "10.0.0.1" },
        }),
        createdAt: new Date(),
      },
    ]);
    mocks.prisma.server.findMany.mockResolvedValueOnce([]);

    const rows = await getPendingActions({
      userId: "u1",
      roles: ["operator"],
      permissions: ["ai:chat", "server:read"],
      currentTeamId: "team-1",
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.server).toBeNull();
    const parsed = JSON.parse(rows[0]!.params);
    expect(parsed).not.toHaveProperty("configPreview");
    expect(parsed).not.toHaveProperty("content");
    expect(parsed).not.toHaveProperty("serverSnapshot");
  });

  it("preserves all-customer admin cards on getConversation reload and filters revoked secondary targets", async () => {
    mocks.prisma.aiConversation.findFirst.mockResolvedValueOnce({
      id: "conv-global",
      teamId: null,
      createdBy: "admin-1",
      messages: [
        {
          id: "msg-1",
          role: "assistant",
          content: "",
          imageUrls: JSON.stringify({ disclosure: { v: 1, a: [], s: [], k: [] } }),
          hostedActions: [
            {
              id: "act-1",
              serverId: "srv-1",
              teamId: "team-1",
              actionType: "execute_command",
              params: JSON.stringify({
                serverId: "srv-1",
                serverIds: ["srv-1", "srv-2"],
                serverSnapshot: { id: "srv-1", name: "web-1", host: "10.0.0.1" },
                serverSnapshots: [
                  { id: "srv-1", name: "web-1", host: "10.0.0.1" },
                  { id: "srv-2", name: "web-2", host: "10.0.0.2" },
                ],
              }),
              result: JSON.stringify({
                stdout: "primary-output",
                targets: [
                  { serverId: "srv-1", stdout: "ok-1" },
                  { serverId: "srv-2", stdout: "secret-from-revoked-2" },
                ],
              }),
            },
          ],
        },
      ],
    });
    // Only srv-1 (in team-1) is currently visible; srv-2 was moved/revoked.
    mocks.prisma.server.findMany.mockResolvedValueOnce([{ id: "srv-1", teamId: "team-1" }]);

    const conv = await getConversationById("conv-global", {
      userId: "admin-1",
      roles: ["admin"],
      permissions: ["ai:chat", "server:read", "team:manage", "server:ssh", "command:create"],
      currentTeamId: null,
    });

    const action = conv.messages[0]!.hostedActions[0]!;
    expect(action.server).toEqual({ id: "srv-1", name: "web-1", host: "10.0.0.1" });
    const parsedParams = JSON.parse(action.params);
    expect(parsedParams.serverIds).toEqual(["srv-1"]);
    const parsedResult = JSON.parse(action.result!);
    expect(parsedResult.targets).toEqual([{ serverId: "srv-1", stdout: "ok-1" }]);
  });

  it("blocks reviewCommandRequest approval of a protected AI modify_config request without acknowledgeCritical", async () => {
    mocks.prisma.commandRequest.findFirst.mockResolvedValue({
      id: "cr-prot",
      title: "AI: modify_config",
      status: "PENDING_APPROVAL",
      requesterId: "u-req",
      teamId: "team-1",
      idempotencyKey: "ai-hosted-action:act-prot",
      scheduledTaskRuns: [],
    });
    mocks.prisma.aiHostedAction.findFirst.mockResolvedValue({
      actionType: "modify_config",
      params: JSON.stringify({ configPath: "/srv/app/.env" }),
    });

    await expect(
      reviewCommandRequest(
        { commandRequestId: "cr-prot", approverId: "u-apr", approved: true },
        { userId: "u-apr", roles: ["operator"], currentTeamId: "team-1" },
      ),
    ).rejects.toBeInstanceOf(BusinessError);

    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("prefers hub-validated params.configPath over remote-reported trailer.path", () => {
    const change = configChangeFromTrailer(
      { configPath: "/etc/nginx/app.conf" },
      {
        ok: true,
        op: "write",
        status: "applied",
        error: null,
        path: "/spoofed/by/remote.conf",
        protected: false,
        beforeSha256: "a".repeat(64),
        afterSha256: "b".repeat(64),
        backupId: "cfg_12345678",
        restoredSha256: null,
        previousSha256: null,
      },
      "COMPLETED",
    );
    expect(change.path).toBe("/etc/nginx/app.conf");
  });

  it("includes approvalPolicyOverrides in findMissingTeamIds pre-validation", async () => {
    mocks.prisma.team.findMany.mockResolvedValueOnce([]);
    const missing = await findMissingTeamIds(
      mocks.prisma as unknown as Parameters<typeof findMissingTeamIds>[0],
      {
        teams: [],
        sshKeys: [],
        servers: [],
        storageNodes: [],
        commandTemplates: [],
        playbooks: [],
        alertRules: [],
        approvalPolicyOverrides: [
          {
            id: "ovr-1",
            scopeKey: "team:team-ghost",
            teamId: "team-ghost",
            serverTag: null,
            commandApprovalPolicy: "always",
            aiCommandApprovalPolicy: null,
            deployApprovalPolicy: null,
            aiMaxAutomationMode: null,
            aiFullAutoAllowCritical: null,
            description: null,
            enabled: true,
            version: 1,
            createdById: "u1",
            updatedById: null,
            createdAt: new Date().toISOString(),
          },
        ],
      } as unknown as Parameters<typeof findMissingTeamIds>[1],
      false,
    );
    expect(missing).toEqual(["team-ghost"]);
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
