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
    server: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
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
import { getPendingActions } from "@/lib/ai/hosted-service";
import { getConversationById } from "@/lib/ai/service-crud";
import { configChangeFromTrailer } from "@/lib/ai/hosted-config-change";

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
          disclosure: JSON.stringify({ disclosure: { v: 1, a: [], s: [], k: [] } }),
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
});
