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
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/audit/service", () => ({ writeAuditLog: h.writeAuditLog, auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: vi.fn(), loadApiTokenOwnerSession: vi.fn() }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/command/approval-policy-settings", async () => {
  const policy = await vi.importActual<typeof import("@/lib/command/approval-policy")>("@/lib/command/approval-policy");
  return {
    getScopedApprovalPolicies: vi.fn(async ({ targets }: { targets: Parameters<typeof policy.resolveScopedApprovalPolicies>[2] }) =>
      policy.resolveScopedApprovalPolicies(policy.DEFAULT_APPROVAL_POLICIES, [], targets)),
    getApprovalPolicySettings: vi.fn(async () => policy.DEFAULT_APPROVAL_POLICIES),
  };
});
vi.mock("@/lib/server/availability", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/server/availability")>(),
  OPERATION_TARGET_SELECT: {},
  operationTargetAvailability: () => ({ available: true, reason: null }),
}));
vi.mock("@/lib/job/service", () => ({
  claimNextJob: h.claimNextJob, heartbeatJob: h.heartbeatJob, completeJob: h.completeJob, failJob: h.failJob,
  enqueueJob: vi.fn(), pruneCompletedJobsByType: vi.fn(),
}));
vi.mock("@/lib/quick-service/docker-cli", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/quick-service/docker-cli")>(),
  dockerExec: h.dockerExec,
  dockerRun: h.dockerRun,
  assertContainerStarted: h.assertContainerStarted,
  getContainerHealthFor: vi.fn(async () => "healthy"),
  getContainerLogTailFor: vi.fn(async () => null),
}));
vi.mock("@/lib/quick-service/container-ownership", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/quick-service/container-ownership")>(),
  ownedContainer: h.ownedContainer,
}));
vi.mock("@/lib/quick-service/mount-check", () => ({ verifyDockerMounts: vi.fn(async () => undefined), statDockerHostPaths: h.statDockerHostPaths }));
vi.mock("@/lib/quick-service/execution-authorization", () => ({
  resolveQuickServiceExecutionTarget: h.resolveTarget,
  assertQuickServiceExecutionAuthorized: vi.fn(async () => ({ kind: "local" })),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, lstatSync: h.lstatSync, rmSync: h.rmSync }, lstatSync: h.lstatSync, rmSync: h.rmSync };
});
vi.mock("@/lib/runtime-settings/service", () => ({ getOperationTaskListLimit: vi.fn(async () => 100) }));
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

import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { BusinessError, ConflictError, ValidationError } from "@/lib/errors";
import { lockScheduledTaskForDispatch, ScheduledTaskDispatchChangedError, type ScheduledDispatchExpectation } from "@/lib/scheduled-task/dispatch-guard";
import { dispatchDueScheduledTasks } from "@/lib/scheduled-task/worker";
import { createCommandRequest as createCommandRequestReal, getCommandRequestDetailForViewer, listCommandRequestPage } from "@/lib/command/service-requests";
import { resolveCommandBodyOwners } from "@/lib/command/visibility";
import { targetMayHaveRun } from "@/lib/command/dispatch-evidence";
import { fetchTargetOutputTails, maskedTailFromWindow } from "@/lib/command/target-output";
import { createDeploymentRollbackRun, createDeploymentRunFromTemplate, listDeploymentRuns } from "@/lib/deployment/service";
import { pruneOperationTaskHistory } from "@/lib/operation-task/retention";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { uninstallService, updateService } from "@/lib/quick-service/service-lifecycle";
import { recreateDockerContainer } from "@/lib/quick-service/service-lifecycle-install";
import { planHubHostVolumeDeletion } from "@/lib/quick-service/service-internals";
import { runQuickServiceJobWorkerOnce } from "@/lib/quick-service/job-worker";
import type { QuickServiceLease } from "@/lib/quick-service/lease";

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

/* ── 2. Deployment retries never re-submit ───────────────────────────────── */

const teamSession = { userId: "u1", roles: ["operator" as const], currentTeamId: "team_a" };
const template = { id: "tmpl1", name: "Web", command: "deploy {{v}}", rollbackCommand: "undo {{v}}", variables: ["v"], createdById: "u1", isBuiltin: false };

function primeDeploymentLaunch() {
  h.prisma.server.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.map((id) => ({ id, enabled: true, teamId: "team_a", operatingSystem: "LINUX" })));
  h.prisma.commandTemplate.findFirst.mockResolvedValue(template);
}

describe("P1: a deployment that already submitted its command is never submitted again", () => {
  const input = { templateId: "tmpl1", serverIds: ["srv1"], variables: { v: "1" }, requesterId: "u1", idempotencyKey: "browser-key" };
  const existing = (overrides: Record<string, unknown>) => ({
    id: "dep1", teamId: "team_a", createdBy: "u1", templateId: "tmpl1", serverIds: ["srv1"], variables: { v: "1" },
    renderedCommand: "deploy 1", idempotencyKey: "v2:hash", commandRequestId: null, status: "PENDING", ...overrides,
  });

  it.each(["COMPLETED", "FAILED", "CANCELLED", "REJECTED", "RUNNING"])(
    "returns a %s run whose command retention pruned (link cleared) without submitting anything", async (status) => {
      primeDeploymentLaunch();
      const run = existing({ status, completedAt: new Date() });
      h.prisma.deploymentRun.findFirst.mockResolvedValueOnce(run);
      await expect(createDeploymentRunFromTemplate(input, teamSession)).resolves.toBe(run);
      expect(h.createCommandRequest).not.toHaveBeenCalled();
      expect(h.prisma.deploymentRun.updateMany).not.toHaveBeenCalled();
    });

  it("an unlinked PENDING run submits once, linked inside the command's own transaction", async () => {
    primeDeploymentLaunch();
    h.prisma.deploymentRun.findFirst.mockResolvedValueOnce(existing({})).mockResolvedValueOnce(existing({ commandRequestId: "cmd-r" }));
    h.prisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ status: "PENDING_APPROVAL" });
    h.prisma.deploymentRun.updateMany.mockResolvedValue({ count: 1 });
    h.createCommandRequest.mockImplementation(async (payload: Record<string, unknown>, _s: unknown, _src: unknown, record: AnyFn) => {
      await record(h.prisma, "cmd-r");
      return { ...payload, id: "cmd-r", status: "PENDING_APPROVAL", initiatedByType: "ASSISTANT", teamId: "team_a" };
    });
    const run = await createDeploymentRunFromTemplate(input, teamSession);
    expect(run).toMatchObject({ id: "dep1", commandRequestId: "cmd-r" });
    expect(h.createCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "deployment:dep1" }), undefined, undefined, expect.any(Function), expect.anything());
    // The only link write is the transactional one, and it requires the run to still be unsubmitted.
    expect(h.prisma.deploymentRun.updateMany).toHaveBeenCalledTimes(1);
    expect(h.prisma.deploymentRun.updateMany).toHaveBeenCalledWith({
      where: { id: "dep1", teamId: "team_a", commandRequestId: null, status: "PENDING" },
      data: { commandRequestId: "cmd-r", status: "PENDING" },
    });
  });

  it("a fresh launch links its run in the command's transaction (no separate link write)", async () => {
    primeDeploymentLaunch();
    h.prisma.deploymentRun.findFirst.mockResolvedValue(null);
    h.prisma.deploymentRun.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "dep-new", ...data }));
    h.prisma.deploymentSnapshot.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "snap-new", ...data }));
    h.prisma.deploymentRun.update.mockImplementation(async ({ where, data }: { where: { id: string }; data: object }) => ({ id: where.id, ...data }));
    h.prisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ status: "APPROVED" });
    h.prisma.deploymentRun.updateMany.mockResolvedValue({ count: 1 });
    h.prisma.deploymentRun.findUniqueOrThrow.mockResolvedValue({ id: "dep-new", commandRequestId: "cmd-f", status: "RUNNING" });
    h.createCommandRequest.mockImplementation(async (payload: Record<string, unknown>, _s: unknown, _src: unknown, record: AnyFn) => {
      await record(h.prisma, "cmd-f");
      return { ...payload, id: "cmd-f", status: "APPROVED", initiatedByType: "ASSISTANT", teamId: "team_a" };
    });
    const run = await createDeploymentRunFromTemplate({ ...input, idempotencyKey: undefined }, teamSession);
    expect(run).toMatchObject({ id: "dep-new", commandRequestId: "cmd-f", status: "RUNNING" });
    expect(h.prisma.deploymentRun.updateMany).toHaveBeenCalledWith({
      where: { id: "dep-new", teamId: "team_a", commandRequestId: null, status: "PENDING" },
      data: { commandRequestId: "cmd-f", status: "RUNNING" },
    });
    // The snapshot link is the only plain update; no post-hoc command link.
    expect(h.prisma.deploymentRun.update.mock.calls.every(([args]: [any]) => !("commandRequestId" in args.data))).toBe(true);
  });

  it("rolls the command back when the run was settled meanwhile", async () => {
    primeDeploymentLaunch();
    h.prisma.deploymentRun.findFirst.mockResolvedValueOnce(existing({}));
    h.prisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ status: "APPROVED" });
    h.prisma.deploymentRun.updateMany.mockResolvedValue({ count: 0 });
    h.createCommandRequest.mockImplementation(async (_p: unknown, _s: unknown, _src: unknown, record: AnyFn) => {
      await record(h.prisma, "cmd-x");
      return { id: "cmd-x" };
    });
    await expect(createDeploymentRunFromTemplate(input, teamSession)).rejects.toBeInstanceOf(ConflictError);
  });

  it("retention keeps a FAILED deployment's command and every command an unlinked run can still claim by key", async () => {
    h.prisma.commandRequest.groupBy.mockResolvedValue([{ teamId: "team_a" }]);
    h.prisma.downloadTask.groupBy.mockResolvedValue([]);
    h.prisma.deploymentRun.groupBy.mockResolvedValue([]);
    h.prisma.commandRequest.findMany.mockResolvedValue([{ id: "keep-latest" }]);
    h.prisma.commandRequest.deleteMany.mockResolvedValue({ count: 3 });
    h.prisma.downloadTask.findMany.mockResolvedValue([]);
    h.prisma.downloadTask.deleteMany.mockResolvedValue({ count: 0 });
    h.prisma.deploymentRun.deleteMany.mockResolvedValue({ count: 0 });
    h.prisma.deploymentRun.findMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      where.commandRequestId === null ? [{ id: "dep-unlinked", idempotencyKey: "legacy-ext-key" }] : []);
    h.prisma.deploymentRollbackRun.findMany.mockResolvedValue([{ id: "rb-unlinked" }]);

    await pruneOperationTaskHistory({ now: new Date("2026-12-01T00:00:00Z") });

    expect(h.prisma.deploymentRun.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { teamId: "team_a", commandRequestId: null, status: "PENDING" },
    }));
    const where = h.prisma.commandRequest.deleteMany.mock.calls[0]![0].where;
    expect(where.deploymentRuns).toEqual({ none: { status: { in: ["PENDING", "RUNNING", "FAILED"] } } });
    expect(where.OR).toEqual([
      { idempotencyKey: null },
      { idempotencyKey: { notIn: expect.arrayContaining(["deployment:legacy-ext-key", "deployment:dep-unlinked", "deployment-rollback:rb-unlinked"]) } },
    ]);
  });
});

/* ── 3. Rollback targets from dispatch evidence ──────────────────────────── */

describe("P1: a rollback runs only where the deployment can have run", () => {
  const dispatched = { serverId: "srv-ran", status: "FAILED", exitCode: 1, outcomeUnknown: false, executionChannel: "SSH", sshDispatchedAt: new Date() };
  const refusedBeforeDispatch = { serverId: "srv-refused", status: "FAILED", exitCode: 255, outcomeUnknown: false, executionChannel: null, sshDispatchedAt: null };
  const haltedInQueue = { serverId: "srv-halted", status: "CANCELLED", exitCode: null, outcomeUnknown: false, executionChannel: null, sshDispatchedAt: null };
  const agentRan = { serverId: "srv-agent", status: "COMPLETED", exitCode: 0, outcomeUnknown: false, executionChannel: "AGENT", sshDispatchedAt: null };
  const unknown = { serverId: "srv-unknown", status: "FAILED", exitCode: 255, outcomeUnknown: true, executionChannel: null, sshDispatchedAt: null };

  it("classifies dispatch evidence", () => {
    expect(targetMayHaveRun(dispatched)).toBe(true);
    expect(targetMayHaveRun(agentRan)).toBe(true);
    expect(targetMayHaveRun(unknown)).toBe(true);
    expect(targetMayHaveRun({ ...refusedBeforeDispatch, exitCode: 2 })).toBe(true); // a remote process's result (legacy row)
    expect(targetMayHaveRun(refusedBeforeDispatch)).toBe(false);
    expect(targetMayHaveRun(haltedInQueue)).toBe(false);
    expect(targetMayHaveRun({ ...haltedInQueue, status: "REJECTED" })).toBe(false);
    expect(targetMayHaveRun({ ...haltedInQueue, status: "CANCELLED", exitCode: 130 })).toBe(false);
  });

  function primeRollback(targets: unknown[]) {
    h.prisma.deploymentRun.findFirst.mockResolvedValue({
      id: "dep1", teamId: "team_a", status: "FAILED", commandRequestId: "cmd-src", commandRequest: { status: "FAILED" },
      snapshot: { id: "snap1", templateName: "Web", rollbackCommand: "undo", createdBy: "author", serverIds: ["srv-ran", "srv-refused", "srv-halted", "srv-agent"] },
    });
    h.prisma.commandTarget.findMany.mockResolvedValue(targets);
    h.prisma.server.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id })));
    h.prisma.deploymentRollbackRun.findMany.mockResolvedValue([]);
    h.prisma.deploymentRollbackRun.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "rb1", ...data }));
    h.prisma.deploymentRollbackRun.update.mockImplementation(async ({ data }: { data: object }) => ({ id: "rb1", ...data }));
    h.createCommandRequest.mockImplementation(async (payload: Record<string, unknown>) => ({ ...payload, id: "cmd-rb", status: "PENDING_APPROVAL", initiatedByType: "ASSISTANT", teamId: "team_a" }));
  }

  it("leaves out targets refused before dispatch and targets a halted rollout never started", async () => {
    primeRollback([dispatched, refusedBeforeDispatch, haltedInQueue, agentRan]);
    await createDeploymentRollbackRun({ sourceRunId: "dep1", requesterId: "u1" }, teamSession);
    expect(h.prisma.commandTarget.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { commandRequestId: "cmd-src" } }));
    expect(h.prisma.deploymentRollbackRun.create).toHaveBeenCalledWith({ data: expect.objectContaining({ serverIds: ["srv-ran", "srv-agent"] }) });
    expect(h.createCommandRequest).toHaveBeenCalledWith(expect.objectContaining({ serverIds: ["srv-ran", "srv-agent"] }), undefined, undefined, undefined, expect.anything());
  });

  it("refuses a rollback when the deployment reached no server at all", async () => {
    primeRollback([refusedBeforeDispatch, haltedInQueue]);
    await expect(createDeploymentRollbackRun({ sourceRunId: "dep1", requesterId: "u1" }, teamSession)).rejects.toBeInstanceOf(ValidationError);
    expect(h.prisma.deploymentRollbackRun.create).not.toHaveBeenCalled();
    expect(h.createCommandRequest).not.toHaveBeenCalled();
  });
});

/* ── 4. A rollback's text belongs to the deployment author ───────────────── */

describe("P1: starting someone else's rollback does not expose its command text", () => {
  const peer = { userId: "peer", roles: ["operator" as const], currentTeamId: "team_a", permissions: ["command:read", "deploy:run", "deploy:read", "server:read", "command:create"] as never[] };
  const author = { userId: "author", roles: ["operator" as const], currentTeamId: "team_a", permissions: ["command:read", "server:read", "deploy:read"] as never[] };
  const rollbackRow = {
    id: "cmd-rb", title: "Rollback deployment: Web", command: "undo --token TOPSECRET", reason: "bad deploy", status: "COMPLETED",
    initiatedByType: "ASSISTANT", origin: "DEPLOYMENT_ROLLBACK", idempotencyKey: "deployment-rollback:rb1", requesterId: "peer", teamId: "team_a",
    createdAt: new Date("2026-11-30T00:00:00Z"), updatedAt: new Date("2026-11-30T00:00:00Z"),
    requester: { id: "peer", username: "peer", displayName: null }, scheduledTaskRuns: [], approvals: [], _count: { targets: 1 },
    targets: [{ id: "t1", status: "COMPLETED", server: { id: "srv1", name: "web-1", host: "10.0.0.1", port: 22, teamId: "team_a" } }],
    executionLogs: [],
  };
  const ownRow = { ...rollbackRow, id: "cmd-own", title: "Mine", command: "ls /srv", origin: "USER_UI", idempotencyKey: null };

  beforeEach(() => {
    h.prisma.deploymentRollbackRun.findMany.mockResolvedValue([
      { id: "rb1", commandRequestId: "cmd-rb", snapshot: { createdBy: "author" }, sourceRun: { createdBy: "author" } },
    ]);
  });

  it("resolves the body owner of a rollback to the snapshot author (null when untraceable)", async () => {
    const owners = await resolveCommandBodyOwners([
      rollbackRow as never, ownRow as never,
      { id: "cmd-lost", requesterId: "peer", origin: "DEPLOYMENT_ROLLBACK", idempotencyKey: "deployment-rollback:gone" },
    ]);
    expect(owners.get("cmd-rb")).toBe("author");
    expect(owners.get("cmd-own")).toBe("peer");
    expect(owners.get("cmd-lost")).toBeNull();
  });

  it("hides the text and the output from the teammate who started the rollback (detail)", async () => {
    h.prisma.commandRequest.findFirst.mockResolvedValue(rollbackRow);
    const detail = await getCommandRequestDetailForViewer(peer, "cmd-rb");
    expect(detail).toMatchObject({ command: "", commandHidden: true, executionLogs: [], latestLog: null });
    expect(detail!.targets[0]).toMatchObject({ stdout: null, stderr: null, exitCode: null });
    expect(JSON.stringify(detail)).not.toContain("TOPSECRET");
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("still shows the text to the deployment author", async () => {
    h.prisma.commandRequest.findFirst.mockResolvedValue(rollbackRow);
    h.prisma.commandTarget.findMany.mockResolvedValue([{ id: "t1", exitCode: 0 }]);
    const detail = await getCommandRequestDetailForViewer(author, "cmd-rb");
    expect(detail).toMatchObject({ command: "undo --token TOPSECRET", commandHidden: false });
  });

  it("hides the text in the command list too, while the viewer's own commands stay readable", async () => {
    h.prisma.commandRequest.findMany.mockImplementation(async ({ where }: { where: { AND: Array<Record<string, any>> } }) =>
      where.AND.some((clause) => clause.status?.in) ? [rollbackRow, ownRow] : []);
    h.prisma.commandRequest.count.mockResolvedValue(0);
    const page = await listCommandRequestPage(peer);
    const byId = new Map(page.requests.map((row) => [row.id, row]));
    expect(byId.get("cmd-rb")).toMatchObject({ command: "", commandHidden: true });
    expect(byId.get("cmd-own")).toMatchObject({ command: "ls /srv", commandHidden: false });
    expect(JSON.stringify(page)).not.toContain("TOPSECRET");
  });

  it("does not let the operation-task center inspect or re-run it either", async () => {
    for (const source of ["job", "downloadTask", "syncJob", "backupRecord", "deploymentRun"] as const) {
      h.prisma[source].findMany.mockResolvedValue([]);
      h.prisma[source].groupBy?.mockResolvedValue([]);
    }
    h.prisma.deploymentRun.count.mockResolvedValue(0);
    h.prisma.commandRequest.groupBy.mockResolvedValue([]);
    h.prisma.commandRequest.findMany.mockResolvedValue([{ ...rollbackRow, workerId: null, workerHeartbeatAt: null }]);
    const { tasks } = await listOperationTaskResult({ limit: 10 }, { ...peer, permissions: [...peer.permissions, "task:read"] as never[] });
    expect(tasks.find((task) => task.sourceId === "cmd-rb")).toMatchObject({ canInspectCommand: false, canRerunCommand: false });
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

/* ── 5. Quick-service operations stop with their job lease ───────────────── */

const svcRow = {
  id: "svc1", slug: "demo", instanceKey: "hub-host", serverId: null, name: "Demo", category: "other", icon: "x", description: "",
  image: "example/demo:latest", port: 12345, path: "/", internalPort: 80, extraPortsJson: "[]", command: null, envJson: "{}",
  volumesJson: JSON.stringify([{ host: "/opt/demo/data", container: "/data" }]), status: "running", containerId: "a".repeat(64), error: null,
};

function leaseFor(attempts = 3): QuickServiceLease {
  return { jobId: "job-q", workerId: "worker-q", attempts, signal: new AbortController().signal };
}

describe("P2: a quick-service operation that lost its job lease stops touching the service", () => {
  beforeEach(() => {
    h.prisma.quickService.findUnique.mockResolvedValue(svcRow);
    h.prisma.quickService.findMany.mockResolvedValue([]);
    h.prisma.quickService.update.mockResolvedValue({ ...svcRow, status: "running" });
  });

  it("update: the lease lost after the pull leaves the container alone and writes nothing", async () => {
    h.leaseChecksLeft.value = 2; // the "started" audit and the pre-pull check
    await expect(updateService("demo", "hub-host", { createdBy: "u1", lease: leaseFor() })).rejects.toBeInstanceOf(LeaseLostError);
    expect(h.dockerExec.mock.calls.map(([, args]) => (args as string[])[0])).toEqual(["pull"]);
    expect(h.dockerRun).not.toHaveBeenCalled();
    expect(h.prisma.quickService.update).not.toHaveBeenCalled();
    expect(h.writeAuditLog).toHaveBeenCalledTimes(1);
    expect(h.writeAuditLog.mock.calls[0]![0]).toMatchObject({ action: "quick_service.update.started" });
    // Each check locks this attempt's job row.
    expect(h.leaseQueries[0]!.text).toMatch(/FROM jobs WHERE id = \?[\s\S]*"workerId" = \?[\s\S]*attempts = \?[\s\S]*status = 'RUNNING'[\s\S]*"leaseExpiresAt" > [\s\S]*FOR UPDATE/);
    expect(h.leaseQueries[0]!.values.slice(0, 3)).toEqual(["job-q", "worker-q", 3]);
  });

  it("recreate: a lease lost after the old container was stopped creates no replacement and restores nothing", async () => {
    h.dockerExec.mockResolvedValueOnce(`running|${"b".repeat(64)}`);
    h.ownedContainer.mockResolvedValueOnce("b".repeat(64)); // the running container to replace
    h.leaseChecksLeft.value = 4; // first check, journal, before rename, before stop
    await expect(recreateDockerContainer("svc1", {
      slug: "demo", name: "Demo", category: "other", icon: "x", description: "", image: "example/demo:latest", defaultPort: 12345, path: "/",
      envJson: {}, volumesJson: [], internalPort: 80,
    }, 12345, { target: { kind: "local" }, previousId: "b".repeat(64), lease: leaseFor() })).rejects.toBeInstanceOf(LeaseLostError);
    expect(h.dockerExec.mock.calls.map(([, args]) => (args as string[])[0])).toEqual(["inspect", "rename", "stop"]);
    expect(h.dockerRun).not.toHaveBeenCalled();
    expect(h.prisma.quickService.update).not.toHaveBeenCalled();
  });

  it("recreate: a lease lost between the rename and the stop hands the renamed original to recovery", async () => {
    const running = "b".repeat(64);
    h.dockerExec.mockResolvedValueOnce(`running|${running}`);
    h.ownedContainer.mockResolvedValueOnce(running);
    h.leaseChecksLeft.value = 3; // first check, journal, before rename; lost before stop
    await expect(recreateDockerContainer("svc1", {
      slug: "demo", name: "Demo", category: "other", icon: "x", description: "", image: "example/demo:latest", defaultPort: 12345, path: "/",
      envJson: {}, volumesJson: [], internalPort: 80,
    }, 12345, { target: { kind: "local" }, previousId: running, lease: leaseFor() })).rejects.toBeInstanceOf(LeaseLostError);
    const steps = h.dockerExec.mock.calls.map(([, args]) => args as string[]);
    expect(steps.map((args) => args[0])).toEqual(["inspect", "rename"]);
    expect(h.prisma.quickService.updateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: expect.objectContaining({ containerId: running, error: expect.stringMatching(/^replacement:v2:preserving:.*:running$/) }) }));
    expect(h.dockerRun).not.toHaveBeenCalled();
  });

  it("an aborted lease signal stops the operation before any Docker step", async () => {
    const controller = new AbortController();
    controller.abort(new LeaseLostError("job-q"));
    await expect(updateService("demo", "hub-host", { createdBy: "u1", lease: { ...leaseFor(), signal: controller.signal } })).rejects.toBeInstanceOf(LeaseLostError);
    expect(h.dockerExec).not.toHaveBeenCalled();
    expect(h.writeAuditLog).not.toHaveBeenCalled();
  });

  it("the worker hands its job attempt to the lifecycle verb and leaves a lost job to its replacement", async () => {
    h.claimNextJob.mockResolvedValueOnce({ id: "job-q", attempts: 3, createdBy: "u1", teamId: null, payload: { action: "update", slug: "demo", instanceKey: "hub-host" } });
    h.leaseChecksLeft.value = 0; // already lost on the database side
    await runQuickServiceJobWorkerOnce({ running: false } as never, "test");
    expect(h.leaseQueries[0]!.values.slice(0, 3)).toEqual(["job-q", expect.stringContaining(":quick-service:"), 3]);
    expect(h.dockerExec).not.toHaveBeenCalled();
    expect(h.completeJob).not.toHaveBeenCalled();
    expect(h.failJob).not.toHaveBeenCalled();
  });

  it("with the lease held, service state and audit entries are written under the job row's lock", async () => {
    h.ownedContainer.mockImplementation(async (_t: unknown, _n: unknown, _id: unknown, check: { installId?: string }) => (check.installId ? "c".repeat(64) : null));
    // Track whether each write happens inside a transaction that already locked this attempt's job row.
    const state = { inTransaction: false, jobLocked: false };
    const runQuery = h.prisma.$queryRaw.getMockImplementation()!;
    h.prisma.$transaction.mockImplementation(async (callback: AnyFn) => {
      state.inTransaction = true;
      state.jobLocked = false;
      try { return await callback(h.prisma); } finally { state.inTransaction = false; state.jobLocked = false; }
    });
    h.prisma.$queryRaw.mockImplementation(async (first: unknown, ...values: unknown[]) => {
      const rows = await runQuery(first, ...values);
      if (/FROM jobs/.test(sqlText(first).text) && state.inTransaction && rows.length) state.jobLocked = true;
      return rows;
    });
    const writes: Array<{ fenced: boolean; status?: unknown }> = [];
    h.prisma.quickService.update.mockImplementation(async ({ data }: { data: { status?: unknown } }) => {
      writes.push({ fenced: state.inTransaction && state.jobLocked, status: data.status });
      return { ...svcRow, ...data };
    });
    const audits: boolean[] = [];
    h.writeAuditLog.mockImplementation(async (_entry: unknown, db?: unknown) => { audits.push(Boolean(db) && state.inTransaction && state.jobLocked); });

    await expect(updateService("demo", "hub-host", { createdBy: "u1", lease: leaseFor() })).resolves.toMatchObject({ status: "running" });

    expect(writes.map((write) => write.status)).toEqual(["installing", "running"]);
    expect(writes.every((write) => write.fenced)).toBe(true);
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(audits.every(Boolean)).toBe(true);
    // A check precedes each destructive step: pull, (no previous container to rename/stop), run, then the final write.
    expect(h.dockerRun).toHaveBeenCalledTimes(1);
    expect(h.leaseQueries.length).toBeGreaterThanOrEqual(6);
  });
});

/* ── 6. Hub-host data deletion is proven, or refused ─────────────────────── */

describe("P2: hub-host uninstall deletes data only where it can, and says what it did", () => {
  beforeEach(() => {
    h.prisma.quickService.findUnique.mockResolvedValue(svcRow);
    h.prisma.quickService.findMany.mockResolvedValue([]);
    h.prisma.quickService.delete.mockResolvedValue(svcRow);
    h.ownedContainer.mockResolvedValue("a".repeat(64));
  });

  it("refuses before removing the container when the Docker host has the directory but VControlHub cannot see it", async () => {
    // VControlHub in a container with only the Docker socket: the daemon has /opt/demo/data, this process does not.
    h.statDockerHostPaths.mockResolvedValueOnce([{ device: "2049", inode: "77", type: "directory" }]);
    await expect(uninstallService("demo", { deleteVolumes: true })).rejects.toThrow(/\/opt\/demo\/data.*not visible to VControlHub/);
    expect(h.dockerExec).not.toHaveBeenCalled();
    expect(h.rmSync).not.toHaveBeenCalled();
    expect(h.prisma.quickService.delete).not.toHaveBeenCalled();
  });

  it("refuses when this process sees a different directory at the same path", async () => {
    h.hostDirs.set("/opt/demo/data", { dev: BigInt(64), ino: BigInt(5) });
    h.statDockerHostPaths.mockResolvedValueOnce([{ device: "2049", inode: "77", type: "directory" }]);
    await expect(uninstallService("demo", { deleteVolumes: true })).rejects.toBeInstanceOf(BusinessError);
    expect(h.dockerExec).not.toHaveBeenCalled();
    expect(h.rmSync).not.toHaveBeenCalled();
  });

  it("refuses when the Docker host cannot be inspected at all", async () => {
    h.statDockerHostPaths.mockRejectedValueOnce(new Error("pull access denied"));
    await expect(planHubHostVolumeDeletion({ kind: "local" }, ["/opt/demo/data"])).rejects.toThrow(/could not be inspected/);
  });

  it("deletes a directory proven to be the daemon's and verifies it is gone", async () => {
    h.hostDirs.set("/opt/demo/data", { dev: BigInt(2049), ino: BigInt(77) });
    await expect(uninstallService("demo", { deleteVolumes: true })).resolves.toEqual({ removedVolumes: ["/opt/demo/data"], absentVolumes: [] });
    expect(h.dockerExec).toHaveBeenCalledWith({ kind: "local" }, ["rm", "-f", "a".repeat(64)], 15_000);
    expect(h.rmSync).toHaveBeenCalledWith("/opt/demo/data", { recursive: true, force: true });
    expect(h.prisma.quickService.delete).toHaveBeenCalled();
  });

  it("reports a directory still present after deletion instead of success", async () => {
    h.hostDirs.set("/opt/demo/data", { dev: BigInt(2049), ino: BigInt(77) });
    h.rmSync.mockImplementation(() => undefined); // the deletion did nothing
    await expect(uninstallService("demo", { deleteVolumes: true })).rejects.toThrow(/still present after deletion/);
    expect(h.prisma.quickService.delete).not.toHaveBeenCalled();
  });

  it("a directory the Docker host never had is reported absent, and nothing is deleted", async () => {
    await expect(uninstallService("demo", { deleteVolumes: true })).resolves.toEqual({ removedVolumes: [], absentVolumes: ["/opt/demo/data"] });
    expect(h.rmSync).not.toHaveBeenCalled();
  });

  it("refuses deleting a remote host's data rather than reporting it deleted", async () => {
    h.resolveTarget.mockResolvedValueOnce({ kind: "remote", serverId: "srv1", expectedTeamId: "team_a" });
    h.prisma.quickService.findUnique.mockResolvedValue({ ...svcRow, instanceKey: "srv1", serverId: "srv1" });
    await expect(uninstallService("demo", { deleteVolumes: true, instanceKey: "srv1" })).rejects.toBeInstanceOf(BusinessError);
    expect(h.dockerExec).not.toHaveBeenCalled();
  });

  it("the job result says what was actually removed", async () => {
    h.claimNextJob.mockResolvedValueOnce({ id: "job-u", attempts: 1, createdBy: "u1", teamId: null, payload: { action: "uninstall", slug: "demo", instanceKey: "hub-host", deleteVolumes: true } });
    await runQuickServiceJobWorkerOnce({ running: false } as never, "test");
    expect(h.completeJob).toHaveBeenCalledWith("job-u", expect.any(String), expect.objectContaining({
      removedVolumes: [],
      logPreview: expect.stringContaining("No data directory to remove on the Docker host"),
    }), 1);
    expect(JSON.stringify(h.completeJob.mock.calls[0])).not.toContain("Cleaned safely deletable data directories");
  });
});

/* ── 7. Masked tails never start inside a secret ─────────────────────────── */

describe("P2: output previews are masked before the tail is cut", () => {
  it("drops a secret value whose PASSWORD= name the cut left outside the window", () => {
    const window = "supersecretvalue1234567890\nnext line\nlast line";
    expect(maskedTailFromWindow(window, true, false, 1024)).toBe("\nnext line\nlast line");
    // The same text not cut keeps its (harmless) first line.
    expect(maskedTailFromWindow("plain first\nnext", false, false, 1024)).toBe("plain first\nnext");
  });

  it("drops the rest of a spaced assignment whose name was cut", () => {
    expect(maskedTailFromWindow("SWORD = hunter2hunter2 trailing words\nok", true, false, 1024)).toBe(" trailing words\nok");
    expect(maskedTailFromWindow("abc Bearer\nabcdefghijklmnopqrstuvwxyz0123\nok", true, false, 1024)).not.toContain("abcdefghijklmnop");
  });

  it("redacts a private key whose BEGIN line the cut dropped, through its END line", () => {
    const window = "AAAAB3NzaC1yc2EAAAADAQABAAABAQ\nMIIEpAIBAAKCAQEAsecretbody\n-----END RSA PRIVATE KEY-----\nafter";
    expect(maskedTailFromWindow(window, true, true, 1024)).toBe("[REDACTED PRIVATE KEY]\nafter");
    expect(maskedTailFromWindow("MIIEpAIBAAKCAQEAsecretbody\nmore", true, true, 1024)).toBe("[REDACTED PRIVATE KEY]");
  });

  it("masks whole windows and only then keeps the last characters", () => {
    const window = "x".repeat(50) + "\nAPI_KEY=abcdefghijklmnop\n" + "y".repeat(10);
    const tail = maskedTailFromWindow(window, false, false, 30)!;
    expect(tail.length).toBe(30);
    expect(tail).not.toContain("abcdefghijklmnop");
    expect(maskedTailFromWindow(null, true, true, 10)).toBeNull();
  });

  it("asks SQL for a bounded window with cut and inside-key flags and masks every row", async () => {
    const leaked = "hunter2hunter2hunter2 tail of the previous line\nuseful output";
    h.tailRows = [
      // What the old `right(stdout, n)` tail looked like: it began inside DB_PASSWORD=<value>.
      { id: "t1", stdout: leaked, stdout_cut: true, stdout_inside_key: false, stderr: "MIIEsecret\n-----END PRIVATE KEY-----\nerr", stderr_cut: true, stderr_inside_key: true },
    ];
    const tails = await fetchTargetOutputTails(["t1"], { userId: "u1", roles: ["admin"], currentTeamId: null }, 1024);
    const { text, values } = sqlText(h.prisma.$queryRaw.mock.calls[0]![0]);
    expect(text).toContain("right(v.txt");
    expect(text).toContain("CROSS JOIN LATERAL");
    expect(text).toMatch(/reverse\(left\(v\.txt/);
    expect(values).toContain(1024 + 2048);
    expect(tails.get("t1")).toEqual({ stdout: " tail of the previous line\nuseful output", stderr: "[REDACTED PRIVATE KEY]\nerr" });
  });
});

/* ── 8. Deployment history only lists servers the viewer may read ───────── */

describe("P2: deployment history target lists are scoped to the viewer", () => {
  const run = {
    id: "dep1", teamId: "team_a", status: "COMPLETED", completedAt: new Date(), errorMessage: null, createdAt: new Date(), commandRequestId: null, commandRequest: null,
    serverIds: ["srv-ok", "srv-hidden", "srv-moved"], createdBy: "u1",
    snapshot: { id: "snap1", serverIds: ["srv-ok", "srv-hidden", "srv-moved"], createdBy: "u1" },
    rollbackAttempts: [{ id: "rb1", status: "COMPLETED", completedAt: new Date(), errorMessage: null, commandRequest: null, serverIds: ["srv-moved", "srv-ok"] }],
  };

  it("keeps only readable servers that still belong to the run's customer", async () => {
    h.prisma.deploymentRun.findMany.mockResolvedValue([run]);
    // srv-hidden is not readable (per-server grant); srv-moved now belongs to another customer.
    h.prisma.server.findMany.mockResolvedValue([{ id: "srv-ok", teamId: "team_a" }, { id: "srv-moved", teamId: "team_b" }]);
    const [listed] = await listDeploymentRuns({ ...teamSession, permissions: ["deploy:read", "server:read"] as never[] });
    expect(h.prisma.server.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: ["srv-ok", "srv-hidden", "srv-moved"] } }),
      select: { id: true, teamId: true },
    }));
    expect(listed!.serverIds).toEqual(["srv-ok"]);
    expect(listed!.snapshot!.serverIds).toEqual(["srv-ok"]);
    expect(listed!.rollbackAttempts[0]!.serverIds).toEqual(["srv-ok"]);
  });

  it("lists no server ids at all without server:read", async () => {
    h.prisma.deploymentRun.findMany.mockResolvedValue([run]);
    const [listed] = await listDeploymentRuns({ ...teamSession, permissions: ["deploy:read"] as never[] });
    expect(h.prisma.server.findMany).not.toHaveBeenCalled();
    expect(listed!.serverIds).toEqual([]);
    expect(listed!.snapshot!.serverIds).toEqual([]);
    expect(listed!.rollbackAttempts[0]!.serverIds).toEqual([]);
  });
});
