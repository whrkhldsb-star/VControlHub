import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    enqueueJob: vi.fn(),
    claimNextJob: vi.fn(),
    completeJob: vi.fn(),
    failJob: vi.fn(),
    heartbeatJob: vi.fn(),
    findMany: vi.fn(),
    quickServiceFindMany: vi.fn(),
  },
}));

vi.mock("@/lib/job/service", () => ({
  enqueueJob: mocks.enqueueJob,
  claimNextJob: mocks.claimNextJob,
  completeJob: mocks.completeJob,
  failJob: mocks.failJob,
  heartbeatJob: mocks.heartbeatJob,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    job: {
      findMany: mocks.findMany,
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({}),
    },
    quickService: { findMany: mocks.quickServiceFindMany },
  },
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  tryAcquireAdvisoryLock: vi.fn(async () => async () => {}),
  acquireAdvisoryLock: vi.fn(async () => async () => {}),
}));

vi.mock("../service", () => ({
  installService: vi.fn(),
  startService: vi.fn(),
  stopService: vi.fn(),
  syncServiceStatus: vi.fn(),
  uninstallService: vi.fn(),
  updateService: vi.fn(),
}));
vi.mock("../execution-authorization", () => ({ assertQuickServiceExecutionAuthorized: vi.fn(async () => ({ kind: "local" })) }));

const { enqueueQuickServiceJob, runQuickServiceJobWorkerOnce, reconcileStuckQuickServiceInstalls } = await import("../job-worker");
const { QUICK_SERVICE_JOB_TYPE } = await import("@/lib/job/quick-service-target");
const quickService = await import("../service");

describe("QuickService lifecycle job enqueue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([]);
  });

  it("rejects a different operation while the same service already has active work", async () => {
    const existing = { id: "job_existing", status: "RUNNING", payload: { action: "update", slug: "alist" } };
    mocks.findMany.mockResolvedValueOnce([existing]);

    await expect(enqueueQuickServiceJob({
      title: "QuickService stop: alist",
      createdBy: "u1",
      payload: { action: "stop", slug: "alist" },
    })).rejects.toThrow("already has a different lifecycle task in progress");

    expect(mocks.findMany).toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("rejects an install requesting a different port after acquiring the enqueue lock", async () => {
    const { SERVICE_CATALOG } = await import("../catalog");
    const template = SERVICE_CATALOG.find(item => item.slug === "alist")!;
    mocks.findMany.mockResolvedValueOnce([{ id: "first", status: "RUNNING", payload: { action: "install", slug: "alist", template, customPort: 10001 } }]);
    await expect(enqueueQuickServiceJob({ title: "Install", payload: { action: "install", slug: "alist", template, customPort: 10002 } })).rejects.toThrow();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("reuses only an equivalent active operation", async () => {
    const existing = { id: "job_existing", status: "RUNNING", payload: { action: "uninstall", slug: "alist", deleteVolumes: false } };
    mocks.findMany.mockResolvedValueOnce([existing]);

    const result = await enqueueQuickServiceJob({
      title: "Uninstall alist",
      payload: { action: "uninstall", slug: "alist", deleteVolumes: false },
    });

    expect(result).toEqual({ job: existing, taskId: "job:job_existing", reused: true });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("recognizes a duplicate install without opening its private inputs", async () => {
    const { SERVICE_CATALOG } = await import("../catalog");
    const template = SERVICE_CATALOG[0]!;
    const identity = { action: "install" as const, slug: template.slug, revision: "current", customPort: 10001 };
    const job = { id: "queued", status: "PENDING", payload: { ...identity, secrets: "opaque-to-the-enqueuer" } };
    mocks.findMany.mockResolvedValueOnce([job]);
    await expect(enqueueQuickServiceJob({ title: "Install", payload: { ...identity, template } })).resolves.toMatchObject({ job, reused: true });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("does not reuse an install from another or unknown review, even on the same port", async () => {
    const { SERVICE_CATALOG } = await import("../catalog");
    const { ReviewChangedError } = await import("../template-revision");
    const template = { ...SERVICE_CATALOG[0]!, slug: "community-demo" };
    const payload = { action: "install" as const, slug: template.slug, template, customPort: 10001, revision: "current" };
    for (const revision of ["previous", undefined]) {
      mocks.findMany.mockResolvedValueOnce([{ id: "first", status: "RUNNING", payload: { ...payload, revision } }]);
      await expect(enqueueQuickServiceJob({ title: "Install", payload })).rejects.toBeInstanceOf(ReviewChangedError);
    }
    const job = { id: "same", status: "RUNNING", payload };
    mocks.findMany.mockResolvedValueOnce([job]);
    await expect(enqueueQuickServiceJob({ title: "Install", payload })).resolves.toMatchObject({ job, reused: true });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("enqueues a lifecycle job when the same slug has no active work", async () => {
    const created = { id: "job_new", status: "PENDING", payload: { action: "sync", slug: "alist" } };
    mocks.findMany.mockResolvedValueOnce([]);
    mocks.enqueueJob.mockResolvedValueOnce(created);

    const result = await enqueueQuickServiceJob({
      title: "QuickService sync: alist",
      payload: { action: "sync", slug: "alist" },
    });

    expect(result).toEqual({ job: created, taskId: "job:job_new", reused: false });
    expect(mocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      type: QUICK_SERVICE_JOB_TYPE,
      title: "QuickService sync: alist",
      payload: { action: "sync", slug: "alist" },
      maxAttempts: 1,
    }));
  });
});

describe("QuickService lifecycle job worker observability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([]);
    mocks.heartbeatJob.mockResolvedValue({ count: 1 });
    mocks.completeJob.mockResolvedValue({ count: 1 });
    mocks.failJob.mockResolvedValue({ count: 1 });
  });

  it("retains the token binding through dispatch, and rejects malformed bindings", async () => {
    const { assertQuickServiceExecutionAuthorized } = await import("../execution-authorization");
    const payload = { action: "start", slug: "alist", instanceKey: "node", serverId: "node", apiTokenId: "token" };
    mocks.claimNextJob.mockResolvedValueOnce({ id: "start", createdBy: "u1", payload });
    await runQuickServiceJobWorkerOnce();
    expect(assertQuickServiceExecutionAuthorized).toHaveBeenCalledWith(expect.objectContaining({ apiTokenId: "token" }), expect.objectContaining(payload));
    expect(quickService.startService).toHaveBeenCalledWith("alist", "node", expect.objectContaining({ apiTokenId: "token" }));

    mocks.claimNextJob.mockResolvedValueOnce({ id: "invalid", createdBy: "u1", payload: { ...payload, apiTokenId: null } });
    await runQuickServiceJobWorkerOnce();
    expect(quickService.startService).toHaveBeenCalledOnce();
    expect(mocks.failJob).toHaveBeenCalled();
  });

  it("installs as the user who queued the install", async () => {
    // The worker left the user out: the service was saved without a
    // creator and its "installed" notification had nobody to go to.
    const { SERVICE_CATALOG } = await import("../catalog");
    const template = SERVICE_CATALOG.find((item) => item.slug === "alist")!;
    mocks.claimNextJob.mockResolvedValueOnce({ id: "job_install", createdBy: "u_owner", payload: { action: "install", slug: "alist", template, customPort: 5244, instanceKey: "hub-host" } });
    vi.mocked(quickService.installService).mockResolvedValueOnce({ id: "svc_1", status: "running" } as never);

    await runQuickServiceJobWorkerOnce(undefined, "test");
    expect(quickService.installService).toHaveBeenCalledWith(expect.objectContaining({ userId: "u_owner" }));
  });

  it("runs an already queued community install from its frozen template without a revision", async () => {
    const { SERVICE_CATALOG } = await import("../catalog");
    const template = { ...SERVICE_CATALOG[0]!, slug: "former-community-app", image: "example/archived:1", envJson: { CONFIG: "at-review" } };
    mocks.claimNextJob.mockResolvedValueOnce({ id: "job_legacy", createdBy: "u_owner", payload: { action: "install", slug: template.slug, template, customPort: 10001 } });
    vi.mocked(quickService.installService).mockResolvedValueOnce({ id: "svc_legacy", status: "running" } as never);
    await runQuickServiceJobWorkerOnce(undefined, "test");
    expect(quickService.installService).toHaveBeenCalledWith(expect.objectContaining({ template, customPort: 10001, userId: "u_owner" }));
  });

  it("records update progress and a log preview result for task-center triage", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({ id: "job_update", payload: { action: "update", slug: "alist" } });
    vi.mocked(quickService.updateService).mockResolvedValueOnce({ status: "running", health: "healthy", logTail: "startup fixture credential" });

    const ran = await runQuickServiceJobWorkerOnce(undefined, "test");
    expect(ran).not.toBe(false);
    expect(quickService.updateService).toHaveBeenCalledWith("alist", "hub-host", expect.objectContaining({ id: "job_update" }));
    const result = mocks.completeJob.mock.calls[0]?.[2];
    expect(result).toMatchObject({ status: "running", health: "healthy", logPreview: expect.stringContaining("healthy") });
    expect(JSON.stringify(result)).not.toContain("startup fixture credential");
  });

  it("holds the server lock through settlement and never fails an ambiguous completion", async () => {
    const release = vi.fn(async () => undefined);
    vi.mocked(acquireAdvisoryLock).mockResolvedValueOnce(release);
    mocks.claimNextJob.mockResolvedValueOnce({
      id: "job_remote", attempts: 2, payload: { action: "start", slug: "alist", instanceKey: "srv_1" },
    });
    const completion = Promise.withResolvers<void>();
    mocks.completeJob.mockReturnValueOnce(completion.promise);
    const tick = runQuickServiceJobWorkerOnce();
    await vi.waitFor(() => expect(mocks.completeJob).toHaveBeenCalledOnce());
    expect(release).not.toHaveBeenCalled();
    completion.reject(new Error("connection lost during commit"));
    await expect(tick).resolves.toBe(false);
    expect(acquireAdvisoryLock).toHaveBeenCalledWith("server-delete", "srv_1", { shared: true });
    expect(mocks.completeJob).toHaveBeenCalledExactlyOnceWith("job_remote", expect.any(String), expect.objectContaining({ status: "running" }), 2);
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.failJob).not.toHaveBeenCalled();
  });

  it("does not uninstall when the final pre-dispatch heartbeat no longer owns the attempt", async () => {
    mocks.claimNextJob.mockResolvedValueOnce({ id: "job_uninstall", attempts: 2, payload: { action: "uninstall", slug: "alist", deleteVolumes: true } });
    mocks.heartbeatJob.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await runQuickServiceJobWorkerOnce(undefined, "test");
    expect(mocks.heartbeatJob).toHaveBeenLastCalledWith("job_uninstall", expect.any(String), expect.objectContaining({
      attempts: 2, progress: encodeStructuredMessage({ code: "backend.stored.progress.qsUninstallClean", params: { slug: "alist" } }),
    }));
    expect(quickService.uninstallService).not.toHaveBeenCalled();
    expect(mocks.completeJob).not.toHaveBeenCalled();
    expect(mocks.failJob).not.toHaveBeenCalled();
  });
});

describe("QuickService stuck install sweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([]);
  });

  it("runs the idle sweep at most once in each five-minute window", async () => {
    const { resetStuckInstallSweepForTests } = await import("../job-worker");
    vi.useFakeTimers();
    resetStuckInstallSweepForTests();
    mocks.claimNextJob.mockResolvedValue(null);
    mocks.quickServiceFindMany.mockResolvedValue([]);
    await expect(runQuickServiceJobWorkerOnce()).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(299_999);
    await runQuickServiceJobWorkerOnce();
    expect(mocks.quickServiceFindMany).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await runQuickServiceJobWorkerOnce();
    expect(mocks.quickServiceFindMany).toHaveBeenCalledTimes(2);
  });

  it("re-reads installs left unfinished with no job running for them", async () => {
    // A replaced container whose final save failed left the row
    // "installing" (every other operation refuses it) with the old id.
    mocks.quickServiceFindMany.mockResolvedValueOnce([
      { slug: "alist", instanceKey: "hub-host" },
      { slug: "busy", instanceKey: "hub-host" },
    ]);
    mocks.findMany.mockImplementation(async (args: { where: { payload: { equals: string } } }) =>
      args.where.payload.equals === "busy" ? [{ id: "job_busy", status: "RUNNING", payload: { action: "start", slug: "busy" } }] : []);
    vi.mocked(quickService.syncServiceStatus).mockResolvedValue("running");

    await expect(reconcileStuckQuickServiceInstalls(new Date("2026-10-20T12:00:00Z"))).resolves.toBe(1);
    expect(mocks.quickServiceFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "installing", updatedAt: { lt: new Date("2026-10-20T11:45:00Z") } },
    }));
    expect(quickService.syncServiceStatus).toHaveBeenCalledTimes(1);
    expect(quickService.syncServiceStatus).toHaveBeenCalledWith("alist", "hub-host");
  });
});

