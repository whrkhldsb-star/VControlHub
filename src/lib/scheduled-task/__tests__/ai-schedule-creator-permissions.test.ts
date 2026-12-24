import { beforeEach, describe, expect, it, vi } from "vitest";
import { retryScheduledTask } from "@/lib/scheduled-task/service";
import { dispatchDueScheduledTasks } from "@/lib/scheduled-task/worker";
import { hostedEndpointFingerprint } from "@/lib/command";
import type { SessionPayload } from "@/lib/auth/session";

const { db, ownerSession, executeAuth, enqueue } = vi.hoisted(() => ({
  db: {
    setting: { findMany: vi.fn(), create: vi.fn() }, approvalPolicyOverride: { findMany: vi.fn() },
    $queryRaw: vi.fn(), $transaction: vi.fn(), server: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), create: vi.fn() }, commandTarget: { findMany: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    scheduledTaskRun: { create: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn(), findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
  }, ownerSession: vi.fn(), executeAuth: vi.fn(), enqueue: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/auth/owner-session", () => ({ loadJobOwnerSession: ownerSession }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: executeAuth }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: enqueue, cancelActiveCommandChild: vi.fn() }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandPending: vi.fn(async () => {}), notifyCommandResult: vi.fn(async () => {}) }));

const server = { id: "server", host: "node.example", port: 22, username: "user", hostKeySha256: "pin", managementMode: "DIRECT",
  agentTokenHash: null, teamId: "team", operatingSystem: "LINUX", connectionType: "PASSWORD", password: "stored", sshKeyId: null, enabled: true };
beforeEach(() => { vi.resetAllMocks(); db.setting.findMany.mockResolvedValue([]); });

describe.each(["worker", "manual"])("AI schedules via %s", path => {
  it.each([
    { self: true, execute: true, policy: "high_risk", requested: false, approved: true },
    { self: false, execute: true, policy: "high_risk", requested: false, approved: false },
    { self: true, execute: false, policy: "high_risk", requested: false, approved: false },
    { self: true, execute: true, policy: "always", requested: false, approved: false },
    { self: true, execute: true, policy: "high_risk", requested: true, approved: false },
  ])("uses the creator's live permissions for a high-risk command: %j", async ({ self, execute, policy, requested, approved }) => {
    const initiator: SessionPayload = { userId: "other-admin", username: "admin", roles: ["admin"], currentTeamId: "team", mustChangePassword: false };
    ownerSession.mockResolvedValue({ ...initiator, userId: "creator", roles: self ? ["admin"] : [], permissions: execute ? ["command:execute"] : [] });
    executeAuth.mockResolvedValue({ ok: true }); enqueue.mockResolvedValue(undefined);
    db.setting.findMany.mockResolvedValue([{ key: "ai.commandApprovalPolicy", value: policy }]);
    db.approvalPolicyOverride.findMany.mockResolvedValue([]);
    const task = { id: "task", name: "Remove old releases", command: "rm -rf /srv/demo/old", source: "AI", approvalRequired: requested,
      createdById: "creator", teamId: "team", serverIds: [server.id], expectedEndpointFingerprints: [hostedEndpointFingerprint(server)],
      updatedAt: new Date(1), nextRunAt: new Date(Date.now() - 1_000), claimedOccurrenceAt: null, status: "ACTIVE", definitionVersion: 1, scheduleType: "ONCE" };
    db.scheduledTask.findMany.mockResolvedValue([task]); db.scheduledTask.findFirst.mockResolvedValue(task);
    let live = { ...task };
    db.scheduledTask.updateMany.mockImplementation(({ data }) => { live = { ...live, ...data }; return { count: 1 }; });
    db.scheduledTask.findUnique.mockImplementation(() => live); db.scheduledTask.findUniqueOrThrow.mockImplementation(() => live);
    db.scheduledTaskRun.createMany.mockResolvedValue({ count: 1 });
    db.$transaction.mockImplementation(fn => fn(db)); db.$queryRaw.mockResolvedValue([server]);
    db.server.findMany.mockResolvedValue([server]); db.commandRequest.create.mockImplementation(({ data }) => ({ id: "request", ...data }));
    db.commandTarget.findMany.mockResolvedValue([{ id: "target", serverId: server.id, server }]);
    if (path === "manual") await retryScheduledTask(task.id, initiator);
    else expect(await dispatchDueScheduledTasks("test")).toEqual({ dispatched: 1 });
    expect(db.commandRequest.create.mock.lastCall![0].data).toMatchObject({ riskLevel: "high", origin: "SCHEDULED_TASK", requesterId: "creator",
      status: approved ? "APPROVED" : "PENDING_APPROVAL", decisionSource: approved ? "STANDING_APPROVAL" : null });
    if (!requested) expect(ownerSession).toHaveBeenCalledWith("creator", "team", db);
    expect(enqueue).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(db.executionLog.createMany).toHaveBeenCalledOnce();
  });
});
