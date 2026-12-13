import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRequest } from "@/lib/command/service-requests";
import { DEFAULT_APPROVAL_POLICIES } from "@/lib/settings/command-policy";
import { createScheduledTask, recordTaskRun, updateScheduledTask } from "@/lib/scheduled-task/service";
import { dispatchDueScheduledTasks } from "@/lib/scheduled-task/worker";

const { db, enqueue, scoped } = vi.hoisted(() => ({
  db: { server: { findMany: vi.fn() }, setting: { findUnique: vi.fn() }, scheduledTask: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() }, deploymentRollbackRun: { findMany: vi.fn() }, commandTarget: { groupBy: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    serverAgentJob: { findMany: vi.fn() }, job: { findMany: vi.fn() }, executionLog: { create: vi.fn() }, $transaction: vi.fn() },
  enqueue: vi.fn(), scoped: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: enqueue, cancelActiveCommandChild: vi.fn(), COMMAND_WORKER_ID: "test", getCommandRuntimeConfigValues: async () => ({ staleRunningAfterMs: 1000 }) }));
vi.mock("@/lib/command/approval-policy-settings", () => ({ getScopedApprovalPolicies: scoped }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: async () => ({ ok: true }) }));
vi.mock("@/lib/auth/owner-session", () => ({
  loadJobOwnerSession: async () => ({ userId: "editor", roles: [], permissions: ["command:execute"] }),
}));
vi.mock("@/lib/notification/service", () => ({ notifyCommandPending: vi.fn(async () => {}), notifyCommandResult: vi.fn(async () => {}) }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));

const session = { userId: "editor", currentTeamId: "team", roles: [], permissions: ["command:create", "command:approve"] as ("command:create" | "command:approve")[] };
const input = { id: "task", name: "check", command: "uptime", cronExpression: "* * * * *", serverIds: ["s"], approvalRequired: false };
const now = new Date();
beforeEach(() => {
  vi.resetAllMocks();
  enqueue.mockResolvedValue(true);
  db.$transaction.mockImplementation(work => work(db));
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "request", targets: [] }));
  db.server.findMany.mockResolvedValue([{ id: "s", enabled: true, managementMode: "DIRECT", hostKeySha256: "pin", connectionType: "SSH_KEY", sshKeyId: "key", operatingSystem: "LINUX", teamId: "team", policyTags: [] }]);
});

describe("scheduled dispatch", () => {
  it("checks fresh policy for the scoped targets before creating an unattended schedule", async () => {
    const approver = { ...session, permissions: [...session.permissions, "command:execute" as const] };
    scoped.mockResolvedValue({ policies: { ...DEFAULT_APPROVAL_POLICIES, commandApprovalPolicy: "always" } });
    await expect(createScheduledTask(input, approver)).rejects.toMatchObject({ status: 400 });
    expect(db.server.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: ["s"] }, teamId: "team" }),
      select: { id: true, operatingSystem: true, teamId: true, policyTags: true },
    }));
    expect(scoped).toHaveBeenCalledExactlyOnceWith({
      targets: [{ serverId: "s", teamId: "team", policyTags: [] }], fresh: true,
    });
    expect(db.scheduledTask.create).not.toHaveBeenCalled();
  });

  it("refuses an unattended create or transition by an approver without execute", async () => {
    db.scheduledTask.findFirst.mockResolvedValue({ ...input, createdById: session.userId, approvalRequired: true, teamId: "team" });
    await expect(createScheduledTask(input, session)).rejects.toMatchObject({ status: 403 });
    await expect(updateScheduledTask(input.id, { approvalRequired: false }, session)).rejects.toMatchObject({ status: 403 });
    expect(db.scheduledTask.create).not.toHaveBeenCalled();
    expect(db.scheduledTask.updateMany).not.toHaveBeenCalled();
  });

  it.each([["always", "never", true], ["inherit", "always", true], ["inherit", "never", false]] as const)("uses the locked AI provenance for %s/%s", async (ai, command, review) => {
    const policies = { ...DEFAULT_APPROVAL_POLICIES, aiCommandApprovalPolicy: ai, commandApprovalPolicy: command };
    scoped.mockResolvedValue({ platform: policies, policies, matchedRules: [], perTarget: [] });
    const result = await createCommandRequest({ title: "scheduled run", command: "uptime", submissionMode: "user", serverIds: ["s"], requesterId: "editor", teamId: "team", approvalRequired: false }, undefined, undefined, undefined,
      { origin: "SCHEDULED_TASK", scheduledTaskGuard: async () => ({ aiSchedule: true, approvalRequired: false }) });
    expect(result.requiresApproval).toBe(review);
    expect(db.commandRequest.create.mock.lastCall![0].data).toMatchObject({ origin: "SCHEDULED_TASK", status: review ? "PENDING_APPROVAL" : "APPROVED", policyEvidence: { effectivePolicy: ai === "inherit" ? command : ai } });
  });

  it("does not consume a one-off after an unclassified lookup failure", async () => {
    db.scheduledTask.findMany.mockResolvedValue([{ ...input, createdById: "editor", updatedAt: now, nextRunAt: now, definitionVersion: 2, teamId: "team", scheduleType: "ONCE" }]);
    db.server.findMany.mockRejectedValue(new Error("read replica unavailable"));
    await expect(dispatchDueScheduledTasks("test")).resolves.toEqual({ dispatched: 0 });
    expect(db.scheduledTask.updateMany).not.toHaveBeenCalled();
  });

  it("cannot disable an edited one-off while settling the prior definition's failure", async () => {
    db.scheduledTask.findUnique.mockResolvedValue({ scheduleType: "ONCE", definitionVersion: 3 });
    db.scheduledTask.updateMany.mockResolvedValue({ count: 0 });
    await recordTaskRun("task", "old failure", "failed", { nextRunAt: now, claimedOccurrenceAt: null, definitionVersion: 2 });
    expect(db.scheduledTask.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "task", status: "ACTIVE", nextRunAt: now, claimedOccurrenceAt: null, definitionVersion: 2 }, data: expect.objectContaining({ status: "DISABLED" }) });
  });
});
