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

import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { BusinessError } from "@/lib/errors";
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
