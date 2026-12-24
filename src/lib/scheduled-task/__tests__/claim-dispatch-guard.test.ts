import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetOperationHarness, sqlText, type AnyFn } from "@/test/operation-harness";

const h = await vi.hoisted(async () => (await import("@/test/operation-harness")).createOperationHarness());

vi.mock("@/lib/db", () => h.modules.db());
vi.mock("@/lib/command/service", () => h.modules.commandService());
vi.mock("@/lib/command/service-execution", () => h.modules.commandExecution());
vi.mock("@/lib/notification/service", () => h.modules.notification());
vi.mock("@/lib/notification/operation-task-events", () => h.modules.operationTaskEvents());
vi.mock("@/lib/auth/audit-log", () => h.modules.auditLog());
vi.mock("@/lib/auth/command-execution-authz", () => h.modules.commandExecutionAuthz());
vi.mock("@/lib/auth/owner-session", () => h.modules.ownerSession());
vi.mock("@/lib/concurrency/advisory-lock", () => h.modules.advisoryLock());
vi.mock("@/lib/command/approval-policy-settings", () => h.modules.approvalPolicySettings());
vi.mock("@/lib/command/target-availability", (importOriginal) => h.modules.targetAvailability(importOriginal));
vi.mock("@/lib/job/service", () => h.modules.jobService());
vi.mock("node:fs", (importOriginal) => h.modules.nodeFs(importOriginal));
vi.mock("@/lib/settings/runtime", () => h.modules.runtimeSettings());
vi.mock("@/lib/storage/access-control", () => h.modules.storageAccess());
vi.mock("@/lib/sync/service-crud", () => h.modules.syncCrud());
import { lockScheduledTaskForDispatch, ScheduledTaskDispatchChangedError, type ScheduledDispatchExpectation } from "@/lib/scheduled-task/dispatch-guard";
import { dispatchDueScheduledTasks } from "@/lib/scheduled-task/worker";
import { createCommandRequest as createCommandRequestReal } from "@/lib/command/service-requests";

beforeEach(() => resetOperationHarness(h));

/* ── 1. Scheduled dispatch guard ─────────────────────────────────────────── */

describe("P1: a scheduled command cannot outlive its task or skip its new approval", () => {
  const occurrence = new Date("2026-11-30T10:00:00.000Z");
  const lease = new Date("2026-11-30T10:10:00.000Z");
  const revision = new Date("2026-11-30T10:00:01.000Z");
  const expected: ScheduledDispatchExpectation = {
    taskId: "task-1", occurrence, lease, revision, command: "uptime", serverIds: ["srv1"], approvalRequired: false,
    createdById: "author", teamId: "team_a", expectedOperatingSystem: null,
  };
  const liveRow = {
    status: "ACTIVE", nextRunAt: lease, claimedOccurrenceAt: occurrence, updatedAt: revision, command: "uptime", serverIds: ["srv1"],
    approvalRequired: false, createdById: "author", teamId: "team_a", expectedOperatingSystem: null,
  };

  it("locks the task row FOR UPDATE and returns the locked approval setting", async () => {
    h.prisma.scheduledTask.findUnique.mockResolvedValueOnce(liveRow);
    await expect(lockScheduledTaskForDispatch(h.prisma as never, expected)).resolves.toEqual({ approvalRequired: false });
    const { text, values } = sqlText(h.prisma.$queryRaw.mock.calls[0]![0]);
    expect(text).toMatch(/FROM scheduled_tasks WHERE id = \? FOR UPDATE/);
    expect(h.prisma.$queryRaw.mock.calls[0]!.slice(1)).toEqual(["task-1"]);
    void values;
    expect(h.prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(h.prisma.scheduledTask.findUnique.mock.invocationCallOrder[0]!);
  });

  it.each([
    ["deleted", null],
    ["paused", { ...liveRow, status: "PAUSED" }],
    ["re-claimed or rescheduled", { ...liveRow, nextRunAt: new Date("2026-11-30T11:00:00.000Z") }],
    ["saved after the claim (revision moved)", { ...liveRow, updatedAt: new Date("2026-11-30T10:00:05.000Z") }],
    ["switched to approvalRequired", { ...liveRow, approvalRequired: true }],
    ["command rewritten", { ...liveRow, command: "rm -rf /srv/app" }],
    ["targets changed", { ...liveRow, serverIds: ["srv1", "srv2"] }],
    ["author removed (SetNull)", { ...liveRow, createdById: null }],
  ])("refuses a task that was %s after the claim", async (_label, row) => {
    h.prisma.scheduledTask.findUnique.mockResolvedValueOnce(row);
    await expect(lockScheduledTaskForDispatch(h.prisma as never, expected)).rejects.toBeInstanceOf(ScheduledTaskDispatchChangedError);
  });

  const scheduledInput = {
    title: "Scheduled task: Backup", command: "uptime", reason: "nightly", submissionMode: "user" as const, requesterId: "author",
    serverIds: ["srv1"], teamId: "team_a", approvalRequired: false, idempotencyKey: `scheduled-task:task-1:${occurrence.toISOString()}`,
  };
  function primeCommandCreation() {
    h.prisma.commandRequest.findFirst.mockResolvedValue(null);
    h.prisma.server.findMany.mockResolvedValue([{ id: "srv1", enabled: true, teamId: "team_a", policyTags: [], operatingSystem: "LINUX" }]);
    h.prisma.commandRequest.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "cmd-new", ...data, targets: [] }));
  }

  it("runs the guard inside the creating transaction, before the request row is written, and rolls back on a change", async () => {
    primeCommandCreation();
    const guard = vi.fn(async () => { throw new ScheduledTaskDispatchChangedError("task-1", "deleted"); });
    await expect(createCommandRequestReal(scheduledInput, undefined, undefined, undefined, { origin: "SCHEDULED_TASK", scheduledTaskGuard: guard }))
      .rejects.toBeInstanceOf(ScheduledTaskDispatchChangedError);
    expect(guard).toHaveBeenCalledWith(h.prisma);
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.prisma.commandRequest.create).not.toHaveBeenCalled();
    expect(h.enqueueApproved).not.toHaveBeenCalled();
  });

  it("decides the request's approval from the locked row, not from the copy read before the claim", async () => {
    primeCommandCreation();
    const guard = vi.fn(async () => ({ approvalRequired: true }));
    const created = await createCommandRequestReal(scheduledInput, undefined, undefined, undefined, { origin: "SCHEDULED_TASK", scheduledTaskGuard: guard });
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(h.prisma.commandRequest.create.mock.invocationCallOrder[0]!);
    expect(h.prisma.commandRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "PENDING_APPROVAL", decisionSource: null, origin: "SCHEDULED_TASK" }),
    }));
    expect(created.requiresApproval).toBe(true);
    expect(h.enqueueApproved).not.toHaveBeenCalled();
  });

  it("still runs an unchanged unattended task directly", async () => {
    primeCommandCreation();
    const created = await createCommandRequestReal(scheduledInput, undefined, undefined, undefined, { origin: "SCHEDULED_TASK",
      scheduledTaskGuard: async () => ({ approvalRequired: false }),
    });
    expect(created.status).toBe("APPROVED");
    expect(created.decisionSource).toBe("STANDING_APPROVAL");
    expect(h.enqueueApproved).toHaveBeenCalledWith("cmd-new", expect.any(String));
  });

  it("worker: hands the claim back and records no failure when the task changed under the claim", async () => {
    const due = new Date(Date.now() - 1_000);
    const task = {
      id: "task-1", name: "Backup", command: "uptime", reason: null, serverIds: ["srv1"], expectedOperatingSystem: null,
      createdById: "author", nextRunAt: due, claimedOccurrenceAt: null, updatedAt: new Date("2026-11-29T00:00:00.000Z"),
      approvalRequired: false, teamId: "team_a", status: "ACTIVE",
    };
    h.prisma.scheduledTask.findMany.mockResolvedValueOnce([task]);
    h.prisma.server.findMany.mockResolvedValue([{ id: "srv1", operatingSystem: "LINUX", managementMode: "DIRECT" }]);
    h.prisma.scheduledTask.updateMany.mockResolvedValue({ count: 1 });
    // The user switched approval on after the claim: the live row the guard locks says so.
    h.prisma.scheduledTask.findUnique.mockImplementation(async () => {
      const claim = h.prisma.scheduledTask.updateMany.mock.calls[0]![0].data;
      return { ...liveRow, nextRunAt: claim.nextRunAt, claimedOccurrenceAt: claim.claimedOccurrenceAt, updatedAt: new Date(), approvalRequired: true };
    });
    h.createCommandRequest.mockImplementation(async (_input: unknown, _session: unknown, _source: unknown, record: AnyFn, options: { scheduledTaskGuard: AnyFn }) => {
      await options.scheduledTaskGuard(h.prisma);
      await record(h.prisma, "never-created");
      return { id: "never-created" };
    });

    await expect(dispatchDueScheduledTasks("test")).resolves.toEqual({ dispatched: 0 });

    const [claimCall, handBack] = h.prisma.scheduledTask.updateMany.mock.calls.map(([args]: [any]) => args);
    // The claim stamps its own revision, which the guard then requires.
    expect(claimCall.data.updatedAt).toBeInstanceOf(Date);
    expect(claimCall.data.updatedAt.getTime()).toBeGreaterThan(task.updatedAt.getTime());
    expect(handBack).toEqual({
      where: { id: "task-1", nextRunAt: claimCall.data.nextRunAt, claimedOccurrenceAt: due },
      data: { nextRunAt: due, claimedOccurrenceAt: null },
    });
    // No "Execution failed" run record, no ONCE disable, nothing linked.
    expect(h.prisma.scheduledTask.updateMany).toHaveBeenCalledTimes(2);
    expect(h.prisma.scheduledTaskRun.createMany).not.toHaveBeenCalled();
  });
});
