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
vi.mock("node:fs", (importOriginal) => h.modules.nodeFs(importOriginal));
vi.mock("node:fs/promises", (importOriginal) => h.modules.nodeFsPromises(importOriginal));
vi.mock("@/lib/settings/runtime", () => h.modules.runtimeSettings());
vi.mock("@/lib/storage/access-control", () => h.modules.storageAccess());
vi.mock("@/lib/sync/service-crud", () => h.modules.syncCrud());
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { BusinessError } from "@/lib/errors";
import { uninstallService, updateService } from "@/lib/quick-service/service-lifecycle";
import { recreateDockerContainer } from "@/lib/quick-service/service-lifecycle-install";
import { planHubHostVolumeDeletion } from "@/lib/quick-service/service-internals";
import { runQuickServiceJobWorkerOnce } from "@/lib/quick-service/job-worker";
import type { QuickServiceLease } from "@/lib/quick-service/lease";

beforeEach(() => resetOperationHarness(h));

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
    expect(h.rm).not.toHaveBeenCalled();
    expect(h.prisma.quickService.delete).not.toHaveBeenCalled();
  });

  it("refuses when this process sees a different directory at the same path", async () => {
    h.hostDirs.set("/opt/demo/data", { dev: BigInt(64), ino: BigInt(5) });
    h.statDockerHostPaths.mockResolvedValueOnce([{ device: "2049", inode: "77", type: "directory" }]);
    await expect(uninstallService("demo", { deleteVolumes: true })).rejects.toBeInstanceOf(BusinessError);
    expect(h.dockerExec).not.toHaveBeenCalled();
    expect(h.rm).not.toHaveBeenCalled();
  });

  it("refuses when the Docker host cannot be inspected at all", async () => {
    h.statDockerHostPaths.mockRejectedValueOnce(new Error("pull access denied"));
    await expect(planHubHostVolumeDeletion({ kind: "local" }, ["/opt/demo/data"])).rejects.toThrow(/could not be inspected/);
  });

  it("deletes a directory proven to be the daemon's and verifies it is gone", async () => {
    h.hostDirs.set("/opt/demo/data", { dev: BigInt(2049), ino: BigInt(77) });
    await expect(uninstallService("demo", { deleteVolumes: true })).resolves.toEqual({ removedVolumes: ["/opt/demo/data"], absentVolumes: [] });
    expect(h.dockerExec).toHaveBeenCalledWith({ kind: "local" }, ["rm", "-f", "a".repeat(64)], 15_000);
    expect(h.rm).toHaveBeenCalledWith("/opt/demo/data", { recursive: true, force: true });
    // Removed without stopping the process, in a transaction that outlasts a deletion of minutes.
    expect(h.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 10 * 60_000 });
    expect(h.prisma.quickService.delete).toHaveBeenCalled();
  });

  it("reports a directory still present after deletion instead of success", async () => {
    h.hostDirs.set("/opt/demo/data", { dev: BigInt(2049), ino: BigInt(77) });
    h.rm.mockImplementation(async () => undefined); // the deletion did nothing
    await expect(uninstallService("demo", { deleteVolumes: true })).rejects.toThrow(/still present after deletion/);
    expect(h.prisma.quickService.delete).not.toHaveBeenCalled();
  });

  it("a directory the Docker host never had is reported absent, and nothing is deleted", async () => {
    await expect(uninstallService("demo", { deleteVolumes: true })).resolves.toEqual({ removedVolumes: [], absentVolumes: ["/opt/demo/data"] });
    expect(h.rm).not.toHaveBeenCalled();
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
