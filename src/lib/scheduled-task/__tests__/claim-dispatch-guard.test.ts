/**
 * Wave A / W3 — shard 3 regressions: commands, scheduled tasks, deployments, quick services and output masking.
 *
 * 1. P1 A scheduled command could run after its task was deleted or switched to `approvalRequired`: the task row is
 *    now locked (FOR UPDATE) and re-checked in the request's own transaction, before the request is written, and the
 *    request's approval comes from that locked row. Any change rolls the whole transaction back.
 * 2. P1 Retrying a completed deployment after retention pruned its command re-executed it: a run that left PENDING (or
 *    is linked) is never submitted again, the link is written in the command's own transaction, and retention keeps a
 *    command an unlinked run can still claim by key.
 * 3. P1 Rollback ran on servers the deployment never reached: rollback targets come from per-target dispatch evidence,
 *    an empty set is refused, and retention keeps a FAILED deployment's command (its targets are that evidence).
 * 4. P1 Rolling back someone else's deployment exposed its command body: a rollback's text belongs to the snapshot
 *    author, not to whoever started it, in command list, detail and operation-task views.
 * 5. P2 A quick-service worker kept replacing a container after losing its job lease: every destructive Docker step
 *    re-checks the lease, and state writes and audit entries are written under the job row's lock.
 * 6. P2 Hub-host uninstall reported data deleted while the host directory stayed on disk: each directory is proven to
 *    be the daemon's own (device/inode via a helper container) before the container is removed, or the uninstall is
 *    refused; deletion is verified and the job reports what was actually removed.
 * 7. P2 Output previews leaked secrets when the SQL tail cut off `PASSWORD=` or a PEM BEGIN line: SQL returns a
 *    bounded window plus cut / inside-key flags, the window is masked as a whole and its partial first run dropped
 *    before the tail is taken.
 * 8. P2 Deployment history exposed target server ids outside the viewer's scope: run, snapshot and rollback-attempt
 *    lists keep only servers the viewer may read in the run's customer.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type AnyFn = (...args: any[]) => any;

const h = vi.hoisted(() => {
  const fn = () => vi.fn<(...args: any[]) => any>();
  const prisma: Record<string, any> = {
    scheduledTask: { findMany: fn(), findUnique: fn(), update: fn(), updateMany: fn(), findUniqueOrThrow: fn() },
    scheduledTaskRun: { createMany: fn(), findUniqueOrThrow: fn(), findFirst: fn() },
    commandRequest: {
      findFirst: fn(), findUnique: fn(), findUniqueOrThrow: fn(), findMany: fn(), create: fn(), count: fn(), deleteMany: fn(), groupBy: fn(),
    },
    commandTarget: { findMany: fn() },
    commandApproval: { create: fn() },
    executionLog: { createMany: fn(), findMany: fn() },
    server: { findMany: fn(), findUnique: fn(), findFirst: fn() },
    deploymentRun: {
      findFirst: fn(), findMany: fn(), create: fn(), update: fn(), updateMany: fn(), findUniqueOrThrow: fn(), deleteMany: fn(), groupBy: fn(), count: fn(),
    },
    deploymentSnapshot: { create: fn() },
    deploymentRollbackRun: { findMany: fn(), findFirst: fn(), create: fn(), update: fn(), updateMany: fn() },
    commandTemplate: { findFirst: fn() },
    quickService: { findUnique: fn(), findMany: fn(), update: fn(), updateMany: fn(), delete: fn(), create: fn() },
    job: { findMany: fn(), groupBy: fn() },
    downloadTask: { findMany: fn(), deleteMany: fn(), groupBy: fn() },
    syncJob: { findMany: fn(), groupBy: fn() },
    backupRecord: { findMany: fn(), groupBy: fn() },
    storageNode: { findMany: fn() },
    $transaction: fn(),
    $queryRaw: fn(),
    $executeRaw: fn(),
  };
  return {
    prisma,
    createCommandRequest: fn(),
    enqueueApproved: fn(),
    writeAuditLog: fn(),
    dockerExec: fn(),
    dockerRun: fn(),
    assertContainerStarted: fn(),
    ownedContainer: fn(),
    statDockerHostPaths: fn(),
    resolveTarget: fn(),
    lstatSync: fn(),
    rmSync: fn(),
    hostDirs: new Map<string, { dev: bigint; ino: bigint }>(),
    claimNextJob: fn(),
    heartbeatJob: fn(),
    completeJob: fn(),
    failJob: fn(),
    /** How many job-lease checks (SELECT … FROM jobs … FOR UPDATE) still find the lease held. */
    leaseChecksLeft: { value: Number.POSITIVE_INFINITY },
    leaseQueries: [] as Array<{ text: string; values: unknown[] }>,
    tailRows: [] as unknown[],
  };
});

vi.mock("@/lib/db", () => ({ prisma: h.prisma, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: h.createCommandRequest }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: h.enqueueApproved, cancelActiveCommandChild: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({
  notifyCommandPending: vi.fn(async () => undefined), notifyCommandResult: vi.fn(async () => undefined),
  notifyTaskConsecutiveFailed: vi.fn(async () => undefined), createNotification: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: h.writeAuditLog, auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/auth/owner-session", () => ({ loadJobOwnerSession: vi.fn(), loadApiTokenOwnerSession: vi.fn() }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/command/approval-policy-settings", async () => {
  const policy = await vi.importActual<typeof import("@/lib/command/approval-policy")>("@/lib/command/approval-policy");
  const { DEFAULT_APPROVAL_POLICIES } = await vi.importActual<typeof import("@/lib/settings/command-policy")>("@/lib/settings/command-policy");
  return {
    getScopedApprovalPolicies: vi.fn(async ({ targets }: { targets: Parameters<typeof policy.resolveScopedApprovalPolicies>[2] }) =>
      policy.resolveScopedApprovalPolicies(DEFAULT_APPROVAL_POLICIES, [], targets)),
    getApprovalPolicySettings: vi.fn(async () => DEFAULT_APPROVAL_POLICIES),
  };
});
vi.mock("@/lib/command/target-availability", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/command/target-availability")>(),
  OPERATION_TARGET_SELECT: {},
  operationTargetAvailability: () => ({ available: true, reason: null }),
}));
vi.mock("@/lib/job/service", () => ({
  claimNextJob: h.claimNextJob, heartbeatJob: h.heartbeatJob, completeJob: h.completeJob, failJob: h.failJob,
  enqueueJob: vi.fn(), pruneCompletedJobsByType: vi.fn(),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, lstatSync: h.lstatSync, rmSync: h.rmSync }, lstatSync: h.lstatSync, rmSync: h.rmSync };
});
vi.mock("@/lib/settings/runtime", () => ({ getOperationTaskListLimit: vi.fn(async () => 100) }));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: vi.fn(async () => ({ allowed: true })),
  getStorageAccessCapabilityKey: vi.fn(() => "k"),
  getStorageAccessCapabilities: vi.fn(async () => new Map()),
}));
vi.mock("@/lib/sync/service-crud", () => ({
  syncVisibility: vi.fn(() => ({})),
  visibleSyncPaths: vi.fn(async () => () => true),
  filterSyncHistory: vi.fn((rows: unknown[]) => rows),
}));
import { lockScheduledTaskForDispatch, ScheduledTaskDispatchChangedError, type ScheduledDispatchExpectation } from "@/lib/scheduled-task/dispatch-guard";
import { dispatchDueScheduledTasks } from "@/lib/scheduled-task/worker";
import { createCommandRequest as createCommandRequestReal } from "@/lib/command/service-requests";

/** `$queryRaw` receives a Prisma.sql object (`.sql`, `.values`) or a tagged template's strings. */
function sqlText(first: unknown) {
  if (first && typeof first === "object" && "sql" in first && "values" in first) {
    const sql = first as { sql: string; values: unknown[] };
    return { text: sql.sql, values: sql.values };
  }
  if (Array.isArray(first)) return { text: (first as string[]).join("?"), values: [] as unknown[] };
  return { text: String(first), values: [] as unknown[] };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const delegate of Object.values(h.prisma)) {
    if (delegate && typeof delegate === "object") for (const mock of Object.values(delegate)) (mock as ReturnType<typeof vi.fn>).mockReset?.();
  }
  h.prisma.$transaction.mockReset().mockImplementation(async (arg: unknown) =>
    typeof arg === "function" ? (arg as AnyFn)(h.prisma) : Promise.all(arg as unknown[]));
  h.leaseChecksLeft.value = Number.POSITIVE_INFINITY;
  h.prisma.quickService.updateMany.mockResolvedValue({ count: 1 });
  h.leaseQueries.length = 0;
  h.tailRows = [];
  h.prisma.$queryRaw.mockReset().mockImplementation(async (first: unknown, ...values: unknown[]) => {
    const { text, values: sqlValues } = sqlText(first);
    if (/FROM jobs/.test(text)) {
      h.leaseQueries.push({ text, values });
      if (h.leaseChecksLeft.value <= 0) return [];
      h.leaseChecksLeft.value -= 1;
      return [{ id: values[0] }];
    }
    if (/FROM command_targets/.test(text)) return h.tailRows;
    void sqlValues;
    return [{ id: values[0] }];
  });
  h.prisma.$executeRaw.mockResolvedValue(0);
  h.writeAuditLog.mockReset().mockResolvedValue(undefined);
  h.dockerExec.mockReset().mockResolvedValue("");
  h.dockerRun.mockReset().mockResolvedValue({ stdout: "c".repeat(64), stderr: "" });
  h.assertContainerStarted.mockReset().mockResolvedValue("running");
  h.ownedContainer.mockReset().mockResolvedValue(null);
  h.resolveTarget.mockReset().mockResolvedValue({ kind: "local" });
  h.hostDirs.clear();
  h.lstatSync.mockReset().mockImplementation((path: string) => {
    const entry = h.hostDirs.get(path);
    if (!entry) throw Object.assign(new Error(`ENOENT: lstat '${path}'`), { code: "ENOENT" });
    return { ...entry, isSymbolicLink: () => false, isDirectory: () => true };
  });
  h.rmSync.mockReset().mockImplementation((path: string) => { h.hostDirs.delete(path); });
  h.statDockerHostPaths.mockReset().mockImplementation(async (_target: unknown, paths: string[]) => paths.map((path) => {
    const entry = h.hostDirs.get(path);
    return entry ? { device: String(entry.dev), inode: String(entry.ino), type: "directory" } : null;
  }));
  h.createCommandRequest.mockReset();
  h.enqueueApproved.mockReset().mockResolvedValue(true);
  h.claimNextJob.mockReset();
  h.heartbeatJob.mockReset().mockResolvedValue({ count: 1 });
  h.completeJob.mockReset().mockResolvedValue({ count: 1 });
  h.failJob.mockReset().mockResolvedValue({ count: 1 });
});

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
    await expect(createCommandRequestReal(scheduledInput, undefined, undefined, undefined, { scheduledTaskGuard: guard }))
      .rejects.toBeInstanceOf(ScheduledTaskDispatchChangedError);
    expect(guard).toHaveBeenCalledWith(h.prisma);
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.prisma.commandRequest.create).not.toHaveBeenCalled();
    expect(h.enqueueApproved).not.toHaveBeenCalled();
  });

  it("decides the request's approval from the locked row, not from the copy read before the claim", async () => {
    primeCommandCreation();
    const guard = vi.fn(async () => ({ approvalRequired: true }));
    const created = await createCommandRequestReal(scheduledInput, undefined, undefined, undefined, { scheduledTaskGuard: guard });
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(h.prisma.commandRequest.create.mock.invocationCallOrder[0]!);
    expect(h.prisma.commandRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "PENDING_APPROVAL", decisionSource: null, origin: "SCHEDULED_TASK" }),
    }));
    expect(created.requiresApproval).toBe(true);
    expect(h.enqueueApproved).not.toHaveBeenCalled();
  });

  it("still runs an unchanged unattended task directly", async () => {
    primeCommandCreation();
    const created = await createCommandRequestReal(scheduledInput, undefined, undefined, undefined, {
      scheduledTaskGuard: async () => ({ approvalRequired: false }),
    });
    expect(created.status).toBe("APPROVED");
    expect(created.decisionSource).toBe("STANDING_APPROVAL");
    expect(h.enqueueApproved).toHaveBeenCalledWith("cmd-new", expect.any(String));
  });

  it("worker: hands the claim back and records no failure when the task changed under the claim", async () => {
    const task = {
      id: "task-1", name: "Backup", command: "uptime", reason: null, serverIds: ["srv1"], expectedOperatingSystem: null,
      createdById: "author", nextRunAt: occurrence, claimedOccurrenceAt: null, updatedAt: new Date("2026-11-29T00:00:00.000Z"),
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
      where: { id: "task-1", nextRunAt: claimCall.data.nextRunAt, claimedOccurrenceAt: occurrence },
      data: { nextRunAt: occurrence, claimedOccurrenceAt: null },
    });
    // No "Execution failed" run record, no ONCE disable, nothing linked.
    expect(h.prisma.scheduledTask.updateMany).toHaveBeenCalledTimes(2);
    expect(h.prisma.scheduledTaskRun.createMany).not.toHaveBeenCalled();
  });
});
