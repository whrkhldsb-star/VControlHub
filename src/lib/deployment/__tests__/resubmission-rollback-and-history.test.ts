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
import { ConflictError, ValidationError } from "@/lib/errors";
import { targetMayHaveRun } from "@/lib/command/dispatch-evidence";
import { createDeploymentRollbackRun, createDeploymentRunFromTemplate, listDeploymentRuns } from "@/lib/deployment/service";
import { pruneOperationTaskHistory } from "@/lib/operation-task/retention";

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
