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
import { invalidateApprovalPolicyCache } from "@/lib/command/approval-policy-settings";
import { findMissingTeamIds } from "@/lib/system/import-id-alignment";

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
        snippets: [],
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
});
