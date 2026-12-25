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
    scheduledTaskRun: { findUnique: vi.fn(async () => null) },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(async () => []),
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
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: mocks.publishOperationTasksUpdated }));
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

const platformAdminNoAiOps: SessionPayload = {
  userId: "admin-1",
  username: "admin",
  roles: ["admin"],
  permissions: ["user:manage", "team:manage", "server:read"],
  currentTeamId: null,
  mustChangePassword: false,
};

describe("policy overrides recovery and approval ack", () => {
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

  it("keeps distinct 409 responses for a duplicate scope across Prisma bundles and a stale edit", async () => {
    const rule = {
      teamId: null, serverTag: "prod", enabled: true, description: null,
      commandApprovalPolicy: "always" as const, aiCommandApprovalPolicy: null,
      deployApprovalPolicy: null, aiMaxAutomationMode: null, aiFullAutoAllowCritical: null,
    };
    mocks.prisma.approvalPolicyOverride.findUnique.mockResolvedValue({ ...rule, id: "rule", version: 2 });
    mocks.prisma.approvalPolicyOverride.updateMany
      .mockRejectedValueOnce({ code: "P2002", clientVersion: "7.9.0" })
      .mockResolvedValueOnce({ count: 0 });
    const update = () => updateApprovalPolicyOverride("rule", { ...rule, expectedVersion: 1 }, platformAdminNoAiOps);

    await expect(update()).rejects.toMatchObject({ status: 409, code: "CONFLICT", message: "scope_exists" });
    await expect(update()).rejects.toMatchObject({ status: 409, code: "CONFLICT", message: "version_conflict" });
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
});
