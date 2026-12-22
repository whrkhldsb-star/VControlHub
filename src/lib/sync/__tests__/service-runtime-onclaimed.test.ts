import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Ordering guard for the sync-schedule advisory-lock early-release fix.
 *
 * executeSyncJob accepts { onClaimed } and must invoke it AFTER the CAS
 * (IDLE/ERROR → RUNNING) has claimed the row, and BEFORE any rsync side
 * effect starts. The scheduler passes its advisory-lock release() here so the
 * scarce lock connection is freed the instant RUNNING makes it redundant —
 * instead of being pinned for the whole (possibly hours-long) rsync.
 */

const order: string[] = [];

const prismaMock = {
  $executeRaw: vi.fn(async () => 1),
    syncJob: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => ({ status: "RUNNING" })),
    updateMany: vi.fn(async (args: { data: { status?: string } }) => {
      if (args.data.status === "RUNNING") order.push("cas");
      return { count: 1 };
    }),
    update: vi.fn(async () => ({})),
  },
  syncLog: {
    create: vi.fn(async () => ({ id: "log-1" })),
    update: vi.fn(async () => ({})),
  },
};
// Execution-time authorisation has its own tests (execution-actor).
vi.mock("@/lib/auth/execution-actor", () => ({ executionRefusal: vi.fn(async () => null), loadExecutionActor: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { ...prismaMock, $transaction: (run: (tx: typeof prismaMock) => Promise<unknown>) => run(prismaMock) } }));

// The execution path reads the credential-bearing variant; `getSyncJobForExecution` (no
// sshKey) is the display/ownership read used by the HTTP routes.
const getSyncJobForExecution = vi.fn(async () => ({
  id: "job-1", sourceServerId: "source", targetServerId: "target",
  syncType: "one-way",
  sourceServer: { host: "source.example", port: 22, sshKey: null, syncTargetAuth: "credential" },
  targetServer: { host: "target.example", port: 22, sshKey: null, syncTargetAuth: "credential" },
  sourcePath: "/data/a",
  targetPath: "/data/b",
  deleteOrphans: false,
  compress: false,
}));
const getSyncJob = vi.fn();
vi.mock("../service-crud", () => ({
  getSyncJobForExecution, getSyncJob, assertExistingSyncJobReach: vi.fn(),
  assertSyncEndpointsWithinReach: vi.fn(async () => {}), assertDisjointSyncEndpoints: vi.fn(),
}));

// First external call inside runOneWayRsync — throw here so the job fails
// fast right after onClaimed, without touching the real SSH/rsync layer.
const buildSshParamsFromServer = vi.fn(async () => {
  order.push("rsync-side-effect");
  throw new Error("ssh unavailable in test");
});
vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer,
  execRemoteCommand: vi.fn(),
  writeRemoteFile: vi.fn(),
}));

vi.mock("@/lib/logging", () => ({
  logError: vi.fn(),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { claimSyncJob, executeSyncJob, requestSyncJobCancel } = await import("../service-runtime");
const { t } = await import("@/lib/i18n/service-translations");
const { SYNC_CANCELLED_RESULT, SYNC_CANCEL_POLL_MS } = await import("../cancel");

beforeEach(() => {
  order.length = 0;
  vi.clearAllMocks();
  prismaMock.syncJob.updateMany.mockImplementation(async (args) => {
    if (args.data.status === "RUNNING") order.push("cas");
    return { count: 1 };
  });
  prismaMock.syncLog.create.mockResolvedValue({ id: "log-1" });
  buildSshParamsFromServer.mockImplementation(async () => {
    order.push("rsync-side-effect");
    throw new Error("ssh unavailable in test");
  });
});

describe("executeSyncJob onClaimed ordering", () => {
  it("stops the matching local run before the next cancellation poll", async () => {
    const run = await claimSyncJob("job-1", {
      async onClaimed() {
        await requestSyncJobCancel("job-1");
        throw new Error("transfer stopped");
      },
    });
    getSyncJob.mockResolvedValueOnce({ id: "job-1", status: "RUNNING", activeRunId: run.runId });
    expect(await run.execute()).toMatchObject({ ok: false, status: "IDLE" });
  });

  it("stops a run whose stop request was recorded by another process, at its next look at the job row", async () => {
    vi.useFakeTimers();
    try {
      const result = await executeSyncJob("job-1", {
        async onClaimed() {
          prismaMock.syncJob.findFirst.mockResolvedValueOnce({ cancelRequestedAt: new Date() } as never);
          await vi.advanceTimersByTimeAsync(SYNC_CANCEL_POLL_MS);
          throw new Error("transfer stopped");
        },
      });
      expect(result).toEqual({ ok: false, status: "IDLE", lastSyncResult: SYNC_CANCELLED_RESULT });
      // It looks only at the row it still owns, and only for the request.
      expect(prismaMock.syncJob.findFirst).toHaveBeenCalledWith({
        where: { id: "job-1", status: "RUNNING", activeRunId: expect.any(String) }, select: { cancelRequestedAt: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the stop request in every update that changes which run owns the job", async () => {
    // One run that fails by itself and one that is stopped: two claims and two settlements.
    await executeSyncJob("job-1");
    const run = await claimSyncJob("job-1", {
      async onClaimed() {
        await requestSyncJobCancel("job-1");
        throw new Error("transfer stopped");
      },
    });
    getSyncJob.mockResolvedValueOnce({ id: "job-1", status: "RUNNING", activeRunId: run.runId });
    await run.execute();

    const ownerChanges = prismaMock.syncJob.updateMany.mock.calls.map(([args]) => args.data).filter(data => "activeRunId" in data);
    expect(ownerChanges.map(data => (data as { activeRunId: string | null }).activeRunId)).toEqual([expect.any(String), null, expect.any(String), null]);
    for (const data of ownerChanges) expect(data).toHaveProperty("cancelRequestedAt", null);
  });

  it("ignores a delayed cancellation acknowledgement for the previous run of this job", async () => {
    const marked = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<{ count: number }>();
    getSyncJob.mockResolvedValueOnce({ id: "job-1", status: "RUNNING", activeRunId: "old-run" });
    prismaMock.syncJob.updateMany.mockImplementationOnce(() => {
      marked.resolve();
      return acknowledged.promise;
    });
    const cancellation = requestSyncJobCancel("job-1");
    await marked.promise;
    const result = await executeSyncJob("job-1", {
      async onClaimed() {
        acknowledged.resolve({ count: 1 });
        await cancellation;
        throw new Error("successor failed independently");
      },
    });
    expect(result).toMatchObject({ status: "ERROR", errorMessage: "successor failed independently" });
  });

  it("invokes onClaimed after the CAS claim and before any rsync side effect", async () => {
    const onClaimed = vi.fn(async () => {
      order.push("onClaimed");
    });

    const result = await executeSyncJob("job-1", { onClaimed });

    expect(onClaimed).toHaveBeenCalledTimes(1);
    // CAS must precede release; release must precede the first rsync call.
    expect(order).toEqual(["cas", "onClaimed", "rsync-side-effect"]);
    // The rsync throw is caught and surfaced as a failed result, not rethrown.
    expect(result.ok).toBe(false);
    expect(result.status).toBe("ERROR");
  });

  it("does not call onClaimed when the CAS loses (already RUNNING)", async () => {
    prismaMock.syncJob.updateMany.mockImplementationOnce(async () => {
      order.push("cas");
      return { count: 0 };
    });
    const onClaimed = vi.fn();

    // A second start is refused with a sentence, as a conflict a client can tell from an internal error.
    await expect(executeSyncJob("job-1", { onClaimed })).rejects.toMatchObject({ status: 409, message: t("backend.sync.alreadyRunning") });
    expect(onClaimed).not.toHaveBeenCalled();
  });

  it("claims only the version and occurrence confirmed by the scheduler", async () => {
    const expectedOccurrence = { schedule: "every:1h", lastSyncAt: new Date(0), updatedAt: new Date(12345) };
    prismaMock.syncJob.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.syncJob.findUnique.mockResolvedValueOnce({ status: "IDLE" });
    await expect(executeSyncJob("job-1", { expectedOccurrence })).rejects.toMatchObject({ status: 409, message: t("backend.sync.changedMeanwhile") });
    expect(prismaMock.syncJob.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining(expectedOccurrence),
    }));
    expect(prismaMock.syncLog.create).not.toHaveBeenCalled();
  });

  it("runs without an onClaimed callback (manual /run path)", async () => {
    const result = await executeSyncJob("job-1");
    expect(result.ok).toBe(false);
    expect(order).toEqual(["cas", "rsync-side-effect"]);
  });
});

describe("executeSyncJob start log failure", () => {
  it("hands the claim back when the start log cannot be written, instead of staying RUNNING", async () => {
    // Nothing ran yet; left RUNNING, the job could not be retried or deleted
    // until the 30-minute stale sweep.
    prismaMock.syncLog.create.mockRejectedValueOnce(new Error("connection reset"));
    const onClaimed = vi.fn();
    await expect(executeSyncJob("job-1", { onClaimed })).rejects.toThrow("connection reset");
    expect(onClaimed).not.toHaveBeenCalled();
    expect(buildSshParamsFromServer).not.toHaveBeenCalled();
    expect(prismaMock.syncJob.updateMany).toHaveBeenCalledTimes(1); // Claim and start log share a transaction.
  });
});

