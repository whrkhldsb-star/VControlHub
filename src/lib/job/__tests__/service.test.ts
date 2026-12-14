import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import type { RecordJobEventInput } from "../events";

const { mockPrisma, configState } = vi.hoisted(() => ({
  mockPrisma: {
    setting: { findUnique: async () => null },
    job: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      updateMany: vi.fn(),
      findMany: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
      updateManyAndReturn: vi.fn(),
      fields: { maxAttempts: "maxAttempts" },
    },
    jobEvent: {
      create: vi.fn(async ({ data }: { data: RecordJobEventInput }) => ({ id: "event-1", ...data })),
      createMany: vi.fn(async () => ({ count: 1 })),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    $transaction: vi.fn(async (callback: any) => callback(mockPrisma)),
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => { throw new Error("queryRaw not available in unit test"); }),
  },
  // Concurrency tests opt into specific caps.
  configState: {
    jobMaxConcurrentGlobal: 0,
    jobMaxConcurrentPerUser: 0,
    jobMaxConcurrentPerNode: 0,
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth/team-scope", () => ({
  teamWhere: (session: { roles?: string[]; currentTeamId?: string | null }) => {
    if (session.roles?.includes("admin")) return {};
    if (session.currentTeamId) {
      return { teamId: session.currentTeamId };
    }
    return { teamId: null };
  },
}));
vi.mock("@/lib/config/env", () => ({
  config: {
    get job() {
      return {
        get maxConcurrentGlobal() { return configState.jobMaxConcurrentGlobal; },
        get maxConcurrentPerUser() { return configState.jobMaxConcurrentPerUser; },
        get maxConcurrentPerNode() { return configState.jobMaxConcurrentPerNode; },
      };
    },
  },
}));

const { cancelJob, claimNextJob, completeJob, enqueueJob, failJob, failJobTerminal, heartbeatJob, pruneCompletedJobsByType, pruneTerminalJobs, pruneTerminalJobsByType, recoverStaleRunningJobs } = await import("../service");

describe("durable job service", () => {
  const lastEvent = () => mockPrisma.jobEvent.create.mock.lastCall![0].data;

  beforeEach(() => {
    // Reset queued one-shot results too, so unused cap checks cannot leak into the next claim.
    vi.resetAllMocks();
    mockPrisma.job.findUnique.mockResolvedValue(null);
    mockPrisma.job.findUniqueOrThrow.mockResolvedValue(null);
    mockPrisma.job.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.job.create.mockResolvedValue({ id: "job-default" });
    mockPrisma.job.count.mockResolvedValue(0);
    mockPrisma.$transaction.mockImplementation(async (callback: any) => callback(mockPrisma));
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockPrisma.$queryRaw.mockResolvedValue([{ id: "job1" }] as never);
    configState.jobMaxConcurrentGlobal = 0;
    configState.jobMaxConcurrentPerUser = 0;
    configState.jobMaxConcurrentPerNode = 0;
  });

  it("enqueues a pending durable job with normalized defaults", async () => {
    mockPrisma.job.create.mockResolvedValue({ id: "job1" });

    await enqueueJob({ type: " backup.full ", title: " Full backup ", createdBy: "u1", maxAttempts: 0 });

    expect(mockPrisma.job.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "backup.full",
        title: "Full backup",
        payload: {},
        createdBy: "u1",
        priority: 0,
        maxAttempts: 1,
      }),
    });
  });

  it("stores the same exact counters in a terminal result and its event", async () => {
    mockPrisma.job.updateMany.mockResolvedValue({ count: 1 });
    const result = { files: [{ size: BigInt("9007199254740993") }], delta: BigInt(-7) };
    await failJobTerminal("job1", "worker-a", "failed", { result });
    const stored = { files: [{ size: "9007199254740993" }], delta: -7 };
    expect(mockPrisma.job.updateMany.mock.lastCall![0].data.result).toEqual(stored);
    expect(lastEvent().payload).toEqual(stored);
    expect(result.delta).toBe(BigInt(-7));
  });

  it("claims the oldest available pending or expired job with a worker lease", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.findUnique.mockResolvedValue({ id: "job1", startedAt: null });
    mockPrisma.job.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.job.findUniqueOrThrow.mockResolvedValue({ id: "job1", workerId: "worker-a" });

    const claimed = await claimNextJob({ workerId: "worker-a", types: ["backup.full"], leaseMs: 60_000, now });

    expect(mockPrisma.job.findUnique).toHaveBeenCalledWith({ where: { id: "job1" } });
    expect(mockPrisma.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "job1" }),
      data: expect.objectContaining({ workerId: "worker-a", workerHeartbeatAt: now, leaseExpiresAt: new Date("2026-06-08T09:01:00Z") }),
    }));
    expect(claimed).toEqual({ id: "job1", workerId: "worker-a" });
    expect(lastEvent()).toMatchObject({
      type: "claimed", message: encodeStructuredMessage({ code: "jobEventsDialog.message.claimed", params: { worker: "worker-a" } }),
    });
  });

  it("extends heartbeat leases and records progress", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.updateMany.mockResolvedValueOnce({ count: 1 });
    await heartbeatJob("job1", "worker-a", { progress: "50%", leaseMs: 120_000, now });
    expect(lastEvent()).toMatchObject({ type: "heartbeat", message: "50%" });

    expect(mockPrisma.job.updateMany).toHaveBeenCalledWith({
      where: { id: "job1", status: "RUNNING", workerId: "worker-a", attempts: 0, leaseExpiresAt: { gt: now } },
      data: { workerHeartbeatAt: now, leaseExpiresAt: new Date("2026-06-08T09:02:00Z"), progress: "50%" },
    });
  });

  it("completes only the worker-owned running job", async () => {
    mockPrisma.job.updateMany.mockResolvedValueOnce({ count: 1 });
    await completeJob("job1", "worker-a", { artifact: "backup.tar.gz" });
    expect(lastEvent()).toMatchObject({
      type: "completed", message: encodeStructuredMessage({ code: "jobEventsDialog.message.completed" }), payload: { artifact: "backup.tar.gz" },
    });

    expect(mockPrisma.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "job1", status: "RUNNING", workerId: "worker-a", attempts: 0, OR: expect.any(Array) },
      data: expect.objectContaining({ status: "COMPLETED", result: { artifact: "backup.tar.gz" }, leaseExpiresAt: null, progress: "100%" }),
    }));
  });

  it.each([1, 2])("guards every callback with the captured attempt %i after a same-worker reclaim", async attempts => {
    const workerId = "reused";
    const id = "reclaimed-job";
    const now = new Date();
    mockPrisma.job.findUnique.mockResolvedValueOnce({ attempts: 2, maxAttempts: 3 });
    await heartbeatJob(id, workerId, { attempts, now });
    await completeJob(id, workerId, undefined, attempts);
    await failJob(id, workerId, "retry", { attempts });
    await failJobTerminal(id, workerId, "error", { attempts });
    const claim = { id, status: "RUNNING", workerId, attempts };
    expect(mockPrisma.job.updateMany.mock.calls.map(([query]) => query.where)).toEqual([
      { ...claim, leaseExpiresAt: { gt: now } }, ...Array(3).fill({ ...claim, OR: [{ leaseExpiresAt: { gt: expect.any(Date) } }, { leaseExpiresAt: null, attempts: 0 }] }),
    ]);
  });

  it("requeues retryable failures and finalizes exhausted failures", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.findUnique.mockResolvedValueOnce({ attempts: 1, maxAttempts: 3 });
    await failJob("job1", "worker-a", "temporary", { retryAfterMs: 10_000, now });
    expect(mockPrisma.job.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "PENDING", availableAt: new Date("2026-06-08T09:00:10Z"), workerId: null }),
    }));

    mockPrisma.job.findUnique.mockResolvedValueOnce({ attempts: 3, maxAttempts: 3 });
    await failJob("job1", "worker-a", "fatal", { now });
    expect(mockPrisma.job.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", completedAt: now, leaseExpiresAt: null }),
    }));
  });

  it("cancels pending/running jobs and recovers stale running jobs", async () => {
    mockPrisma.job.updateMany.mockResolvedValueOnce({ count: 1 });
    await cancelJob("job1", {
      userId: "user-1",
      roles: ["operator"],
      currentTeamId: "team-1",
    });
    expect(lastEvent()).toMatchObject({ type: "cancelled", message: encodeStructuredMessage({ code: "jobEventsDialog.message.cancelled" }) });
    expect(mockPrisma.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "job1",
        status: { in: ["PENDING", "RUNNING"] },
        teamId: "team-1",
      },
      data: expect.objectContaining({
        status: "CANCELLED",
        workerId: null,
        progress: null,
        completedAt: expect.any(Date),
      }),
    }));

    const now = new Date("2026-06-08T09:00:00Z");
    // First returned set = retryable stale; second = exhausted (none).
    mockPrisma.job.updateManyAndReturn
      .mockResolvedValueOnce([
        { id: "stale-1", type: "download.execute", title: "stale 1", attempts: 1, maxAttempts: 3 },
        { id: "stale-2", type: "command.execute", title: "stale 2", attempts: 2, maxAttempts: 3 },
      ])
      .mockResolvedValueOnce([]);
    const recovered = await recoverStaleRunningJobs({ staleBefore: new Date("2026-06-08T08:55:00Z"), now });
    expect(mockPrisma.job.updateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "RUNNING", attempts: { lt: "maxAttempts" } }),
    }));
    expect(mockPrisma.job.updateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: "RUNNING",
        OR: expect.arrayContaining([
          expect.objectContaining({ leaseExpiresAt: expect.anything() }),
          expect.objectContaining({
            leaseExpiresAt: null,
            workerHeartbeatAt: expect.anything(),
          }),
        ]),
      }),
      data: expect.objectContaining({ status: "PENDING", errorMessage: "Backend executor heartbeat expired, re-queued" }),
    }));
    expect(recovered).toEqual({ count: 2, completed: [], recovered: ["stale-1", "stale-2"], failed: [] });
  });

  it("terminal-fails a RUNNING job without requeue (business outcomes)", async () => {
    mockPrisma.job.updateMany.mockResolvedValueOnce({ count: 1 });
    const result = await failJobTerminal("job-term-1", "worker-1", "playbook step failed", {
      result: { status: "failed", summary: "step boom" },
    });
    expect(result).toEqual({ count: 1 });
    expect(lastEvent()).toMatchObject({ type: "failed", message: "playbook step failed" });
    expect(mockPrisma.job.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-term-1", status: "RUNNING", workerId: "worker-1", attempts: 0, OR: expect.any(Array) },
        data: expect.objectContaining({
          status: "FAILED",
          errorMessage: "playbook step failed",
          workerId: null,
          leaseExpiresAt: null,
        }),
      }),
    );
  });

  it("passes an exhausted job and its transaction to the recovery handler", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.updateManyAndReturn
      .mockResolvedValueOnce([]) // retryable
      .mockResolvedValueOnce([
        {
          id: "ex-1",
          type: "playbook.run",
          title: "run",
          attempts: 3,
          maxAttempts: 3,
          payload: { runId: "run-1" },
        },
      ]);

    const handlers = { onExhausted: vi.fn(), afterCommit: vi.fn() };
    const recovered = await recoverStaleRunningJobs({
      handlers,
      staleBefore: new Date("2026-06-08T08:55:00Z"),
      now,
    });

    expect(recovered).toEqual({ count: 1, completed: [], recovered: [], failed: ["ex-1"] });
    expect(mockPrisma.jobEvent.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [expect.objectContaining({ jobId: "ex-1", type: "failed", message: encodeStructuredMessage({ code: "jobEventsDialog.message.heartbeatExhausted" }) })],
    });
    expect(mockPrisma.job.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          attempts: { gte: "maxAttempts" },
          status: "RUNNING",
          OR: expect.arrayContaining([
            expect.objectContaining({ leaseExpiresAt: expect.anything() }),
            expect.objectContaining({
              leaseExpiresAt: null,
              workerHeartbeatAt: expect.anything(),
            }),
          ]),
        }),
        data: expect.objectContaining({
          status: "FAILED",
          errorMessage: "Backend executor heartbeat expired after exhausting attempts",
          completedAt: now,
        }),
      }),
    );
    expect(handlers.onExhausted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "ex-1" }), mockPrisma);
    expect(handlers.afterCommit).toHaveBeenCalledAfter(handlers.onExhausted);
  });

  it("returns only CAS-won ids and skips events when concurrent heartbeat wins", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.updateManyAndReturn
      .mockResolvedValueOnce([{ id: "stale-1", type: "download.execute", title: "a", attempts: 1, maxAttempts: 3 }])
      .mockResolvedValueOnce([]);
    // A second maintenance worker now owns a different row with the same state.
    mockPrisma.job.findMany.mockResolvedValue([{ id: "other-worker" }]);

    const recovered = await recoverStaleRunningJobs({
      staleBefore: new Date("2026-06-08T08:55:00Z"),
      now,
    });

    expect(recovered).toEqual({ count: 1, completed: [], recovered: ["stale-1"], failed: [] });
    expect(mockPrisma.jobEvent.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [expect.objectContaining({ jobId: "stale-1", type: "recovered", message: encodeStructuredMessage({ code: "jobEventsDialog.message.recovered" }) })],
    });
  });

  it("does not emit recovered events when CAS moves zero rows", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.updateManyAndReturn.mockResolvedValue([]);

    const recovered = await recoverStaleRunningJobs({
      staleBefore: new Date("2026-06-08T08:55:00Z"),
      now,
    });

    expect(recovered).toEqual({ count: 0, completed: [], recovered: [], failed: [] });
    expect(mockPrisma.jobEvent.createMany).not.toHaveBeenCalled();
  });

  it("does not treat an old heartbeat as stale while a lease is still present", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.updateManyAndReturn.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await recoverStaleRunningJobs({
      staleBefore: now,
      heartbeatStaleBefore: new Date("2026-06-08T03:00:00Z"),
      now,
    });

    expect(mockPrisma.job.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { leaseExpiresAt: { lt: now } },
            {
              leaseExpiresAt: null,
              workerHeartbeatAt: { lt: new Date("2026-06-08T03:00:00Z") },
            },
          ],
        }),
      }),
    );
  });

  it("prunes only old completed jobs outside the retained latest set", async () => {
    const olderThan = new Date("2026-06-01T00:00:00Z");
    mockPrisma.$executeRaw.mockResolvedValueOnce(8);

    const result = await pruneCompletedJobsByType({ type: " alert.evaluate ", keepLatest: 2, olderThan });

    expect(mockPrisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), "alert.evaluate", expect.objectContaining({values: ["COMPLETED"]}), 2, expect.anything(), expect.objectContaining({ values: [olderThan] }));
    expect(result).toEqual({ count: 8 });
  });

  it("pruneTerminalJobsByType scopes the retained set to the caller's status list", async () => {
    mockPrisma.$executeRaw.mockResolvedValueOnce(4);

    const result = await pruneTerminalJobsByType({
      type: "download.execute",
      statuses: ["COMPLETED"],
      keepLatest: 1,
    });

    expect(mockPrisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), "download.execute", expect.objectContaining({values: ["COMPLETED"]}), 1, expect.anything(), expect.anything());
    expect(result).toEqual({ count: 4 });
  });

  it("pruneTerminalJobsByType ignores empty status sets and blank types", async () => {
    await pruneTerminalJobsByType({ type: "  ", statuses: ["COMPLETED"] });
    await pruneTerminalJobsByType({ type: "download.execute", statuses: ["RUNNING"] });
    expect(mockPrisma.job.deleteMany).not.toHaveBeenCalled();
  });

  it("pruneTerminalJobs deletes FAILED/CANCELLED rows older than the retention window in batches", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    // First batch selects 2 ids (below batch size → loop ends after one round).
    mockPrisma.job.findMany.mockResolvedValueOnce([{ id: "j-failed" }, { id: "j-cancelled" }]);
    mockPrisma.job.deleteMany.mockResolvedValueOnce({ count: 2 });

    const result = await pruneTerminalJobs({ now, batchSize: 5 });

    expect(mockPrisma.job.findMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        status: { in: ["FAILED", "CANCELLED"] },
        updatedAt: { lt: cutoff },
        NOT: expect.objectContaining({
          AND: expect.arrayContaining([
            { type: "itsm.outbound" },
          ]),
        }),
      }),
      select: { id: true, type: true, payload: true },
      orderBy: { updatedAt: "asc" },
      take: 5,
    });
    expect(mockPrisma.job.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        status: { in: ["FAILED", "CANCELLED"] },
        updatedAt: { lt: cutoff },
        id: { in: ["j-failed", "j-cancelled"] },
      }),
    });
    expect(result).toEqual({ count: 2 });
  });

  it("pruneTerminalJobs preserves unresolved ITSM review jobs even when past retention", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.findMany.mockResolvedValueOnce([
      { id: "j-review", type: "itsm.outbound", payload: { reviewEventIds: ["evt-1"] } },
      { id: "j-normal", type: "command.execution", payload: {} },
    ]);
    mockPrisma.job.deleteMany.mockResolvedValueOnce({ count: 1 });

    const result = await pruneTerminalJobs({ now, batchSize: 5 });

    expect(mockPrisma.job.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: { in: ["j-normal"] },
      }),
    });
    expect(result).toEqual({ count: 1 });
  });

  it("pruneTerminalJobs keeps batching until a short page and re-asserts the terminal predicate", async () => {
    const now = new Date("2026-06-08T09:00:00Z");
    mockPrisma.job.findMany
      .mockResolvedValueOnce([{ id: "full-0" }, { id: "full-1" }, { id: "full-2" }])
      .mockResolvedValueOnce([{ id: "tail-1" }]);
    mockPrisma.job.deleteMany.mockResolvedValue({ count: 3 });

    const result = await pruneTerminalJobs({ now, batchSize: 3 });

    // Full page → second round; short page (1 < 3) → stop.
    expect(mockPrisma.job.findMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.job.deleteMany).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ count: 6 });
  });

  // Concurrency caps. The three caps are independent and
  // configured via JOB_MAX_CONCURRENT_GLOBAL / _PER_USER / _PER_NODE; a
  // value of 0 (the default) disables the cap, so these tests explicitly
  // opt into a positive cap and verify the soft guard returns null when
  // the in-flight count has already reached the limit.
  describe("claimNextJob concurrency caps (T13b)", () => {
    it("returns null when the global cap is already at the limit", async () => {
      configState.jobMaxConcurrentGlobal = 2;
      // First count() call is the global cap check; the in-flight total is
      // already at 2 so the claim must bail before findFirst even runs.
      mockPrisma.job.count.mockResolvedValueOnce(2);

      const claimed = await claimNextJob({ workerId: "w-a", types: ["download.execute"] });

      expect(claimed).toBeNull();
      // We must NOT have run findFirst/updateMany, otherwise we'd be
      // claiming past the cap.
      expect(mockPrisma.job.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.job.updateMany).not.toHaveBeenCalled();
    });

    it("returns null when the per-user cap is already at the limit", async () => {
      configState.jobMaxConcurrentPerUser = 3;
      // Global cap is left at 0 (disabled) → production code skips the
      // global count call, so we MUST NOT queue a Once for it. (Earlier
      // version of this test queued Once(0) "for global"; that Once
      // then leaked into the per-user check, returning 0 instead of 3
      // and the test claimed the job when it should have bailed.)
      mockPrisma.job.findUnique.mockResolvedValueOnce({
        id: "job1",
        startedAt: null,
        createdBy: "u-1",
        targetStorageNodeId: null,
      });
      // Per-user check sees 3 already running for u-1.
      mockPrisma.job.count.mockResolvedValueOnce(3);

      const claimed = await claimNextJob({ workerId: "w-a" });

      expect(claimed).toBeNull();
      // We must have run the global count + findFirst (we picked a candidate
      // and decided to bail) but NOT the actual updateMany claim.
      expect(mockPrisma.job.findUnique).toHaveBeenCalledTimes(1);
      expect(mockPrisma.job.updateMany).not.toHaveBeenCalled();
    });

    it("returns null when the per-node cap is already at the limit", async () => {
      configState.jobMaxConcurrentPerNode = 1;
      // Global + per-user caps are both disabled (0) → only the per-node
      // count call happens. Do NOT queue a Once for the skipped checks;
      // a leftover Once would get consumed by the per-node call and
      // return the wrong value.
      mockPrisma.job.findUnique.mockResolvedValueOnce({
        id: "job1",
        startedAt: null,
        createdBy: "u-1",
        targetStorageNodeId: "node-A",
      });
      // The next count call is the per-node check; sees 1 already running
      // for node-A.
      mockPrisma.job.count.mockResolvedValueOnce(1);

      const claimed = await claimNextJob({ workerId: "w-a" });

      expect(claimed).toBeNull();
      expect(mockPrisma.job.updateMany).not.toHaveBeenCalled();
    });

    it("claims the job when under every configured cap", async () => {
      configState.jobMaxConcurrentGlobal = 5;
      configState.jobMaxConcurrentPerUser = 2;
      configState.jobMaxConcurrentPerNode = 1;
      mockPrisma.job.count
        .mockResolvedValueOnce(3) // global check: 3 in-flight, cap=5, OK
        .mockResolvedValueOnce(0) // per-user check: 0 in-flight for u-1, cap=2, OK
        .mockResolvedValueOnce(0); // per-node check: 0 in-flight for node-A, cap=1, OK
      mockPrisma.job.findUnique.mockResolvedValueOnce({
        id: "job1",
        startedAt: null,
        createdBy: "u-1",
        targetStorageNodeId: "node-A",
      });
      mockPrisma.job.updateMany.mockResolvedValueOnce({ count: 1 });
      mockPrisma.job.findUniqueOrThrow.mockResolvedValueOnce({ id: "job1", workerId: "w-a" });

      const claimed = await claimNextJob({ workerId: "w-a" });

      expect(claimed).toEqual({ id: "job1", workerId: "w-a" });
      // All three cap counts must have run before the claim.
      expect(mockPrisma.job.count).toHaveBeenCalledTimes(3);
      expect(mockPrisma.job.updateMany).toHaveBeenCalledTimes(1);
    });

    it("skips the per-user check for system jobs without a createdBy", async () => {
      configState.jobMaxConcurrentPerUser = 1;
      // Global cap is left at 0 (disabled). The candidate is a system
      // job (createdBy=null, no targetStorageNodeId) so the per-user
      // check is skipped by the production guard
      // `if (maxPerUser > 0 && candidate.createdBy)` and the per-node
      // check is skipped because targetStorageNodeId is null. Net
      // effect: no `count()` call at all on this code path.
      mockPrisma.job.findUnique.mockResolvedValueOnce({
        id: "job-sys",
        startedAt: null,
        createdBy: null, // system job (alert.evaluate / scheduled-task.tick)
        targetStorageNodeId: null,
      });
      // No count call happens — claim goes straight to updateMany.
      mockPrisma.job.updateMany.mockResolvedValueOnce({ count: 1 });
      mockPrisma.job.findUniqueOrThrow.mockResolvedValueOnce({ id: "job-sys", workerId: "w-a" });

      const claimed = await claimNextJob({ workerId: "w-a" });

      expect(claimed).toEqual({ id: "job-sys", workerId: "w-a" });
      // Zero count calls: global cap disabled, per-user skipped (no
      // createdBy), per-node skipped (no targetStorageNodeId). The
      // claim should go straight to updateMany.
      expect(mockPrisma.job.count).toHaveBeenCalledTimes(0);
      expect(mockPrisma.job.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  it("persists targetStorageNodeId when enqueueJob is called with one", async () => {
    mockPrisma.job.create.mockResolvedValue({ id: "job-node" });

    await enqueueJob({
      type: "download.execute",
      title: "下载",
      createdBy: "u-1",
      targetStorageNodeId: "node-A",
    });

    expect(mockPrisma.job.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        targetStorageNodeId: "node-A",
        createdBy: "u-1",
      }),
    });
  });

  it("writes the enqueued event with the transaction client when one is passed", async () => {
    // Regression: the job row was created inside the caller's transaction while
    // the "enqueued" event was written through the global prisma client, so the
    // FK job_events_jobId_fkey failed until the tx committed and the event was
    // lost (scheduled-task.tick lost ~63% of its enqueued events in prod).
    const txJobEventCreate = vi.fn(async () => ({ id: "evt-tx" }));
    const tx = {
      job: { create: vi.fn(async () => ({ id: "job-tx", type: "scheduled-task.tick", priority: -5, title: "tick", createdBy: null })) },
      jobEvent: { create: txJobEventCreate },
    } as unknown as Parameters<typeof enqueueJob>[1];

    await enqueueJob({ type: " scheduled-task.tick ", title: "tick", priority: -5 }, tx);

    expect(txJobEventCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        jobId: "job-tx", type: "enqueued",
        message: encodeStructuredMessage({ code: "jobEventsDialog.message.enqueued", params: { type: "scheduled-task.tick", priority: -5 } }),
      }),
    });
    // must NOT leak onto the global client (that write is the one that failed)
    expect(mockPrisma.jobEvent.create).not.toHaveBeenCalled();
    expect(mockPrisma.job.create).not.toHaveBeenCalled();
  });
});
