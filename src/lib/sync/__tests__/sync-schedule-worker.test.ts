/** @vitest-environment node */
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainJobWork, resumeJobClaims, stopJobClaims } from "@/lib/job/drain";

/**
 * Dispatch behaviour of the sync schedule tick.
 *
 * The tick used to await each due job in turn, so its wall-clock was the SUM of
 * every due rsync. With `take: 100` and multi-minute syncs, one tick could
 * outlast many 60s interval periods; `state.running` then turned every later
 * tick into a no-op and the tail of the queue starved behind the head.
 */

const mocks = vi.hoisted(() => ({
  syncJobFindMany: vi.fn(),
  syncJobFindUnique: vi.fn(),
  syncLogGroupBy: vi.fn(),
  tryAcquireAdvisoryLock: vi.fn(),
  executeSyncJob: vi.fn(),
  reclaimStaleRunningSyncJobs: vi.fn(),
  isSyncJobDue: vi.fn(),
  errorLog: vi.fn(),
  disconnect: vi.fn(async () => {}),
  closeSsh: vi.fn(async () => {}),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $disconnect: mocks.disconnect,
    syncJob: {
      findMany: mocks.syncJobFindMany,
      findUnique: mocks.syncJobFindUnique,
    },
    syncLog: { groupBy: mocks.syncLogGroupBy },
  },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  tryAcquireAdvisoryLock: mocks.tryAcquireAdvisoryLock,
}));
vi.mock("../service-runtime", () => ({
  executeSyncJob: mocks.executeSyncJob,
  reclaimStaleRunningSyncJobs: mocks.reclaimStaleRunningSyncJobs,
}));
vi.mock("../schedule", () => ({
  isSyncJobDue: mocks.isSyncJobDue,
}));
vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: mocks.errorLog,
    debug: vi.fn(),
  }),
}));
vi.mock("@/lib/config/env", () => ({
  config: { app: { hostname: "test-host" }, test: { isVitest: false }, worker: { disabled: false } },
}));
vi.mock("@/lib/settings/prime", () => ({ primeSettingCaches: async () => {} }));
vi.mock("@/lib/settings/background-locale", () => ({ startBackgroundCopyLocaleSync: async () => {} }));
vi.mock("@/lib/ssh/client", () => ({ closeSshPool: mocks.closeSsh }));
vi.mock("@/lib/command/execution-worker", () => ({ drainCommandExecutionWorker: async () => {} }));
vi.mock("@/lib/workers/runtime-heartbeat", () => ({
  startWorkerRuntimeHeartbeat: async () => {}, stopWorkerRuntimeHeartbeat: async () => {},
}));
vi.mock("@/lib/composition/worker-registry", () => ({
  async startAllWorkers() {
    await startSyncScheduleWorker();
    return { started: ["sync-schedule"], failed: [] };
  },
  stopAllWorkers: () => stopSyncScheduleWorkerForTests(),
}));

const { runSyncScheduleWorkerOnce, startSyncScheduleWorker, stopSyncScheduleWorkerForTests } = await import(
  "../sync-schedule-worker"
);

function dueJobs(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `job-${index}`,
    schedule: "*/5 * * * *",
    lastSyncAt: null,
    status: "IDLE",
    name: `sync-${index}`,
  }));
}

describe("runSyncScheduleWorkerOnce", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stopSyncScheduleWorkerForTests();
    mocks.reclaimStaleRunningSyncJobs.mockResolvedValue([]);
    mocks.isSyncJobDue.mockReturnValue(true);
    mocks.tryAcquireAdvisoryLock.mockImplementation(async () => vi.fn(async () => undefined));
    mocks.syncJobFindUnique.mockResolvedValue({
      schedule: "*/5 * * * *",
      lastSyncAt: null,
      status: "IDLE",
    });
    mocks.executeSyncJob.mockResolvedValue({ ok: true });
    mocks.syncLogGroupBy.mockResolvedValue([]);
  });

  afterEach(() => {
    stopSyncScheduleWorkerForTests();
    resumeJobClaims();
  });

  it("lets the standalone worker exit after one eight-second budget with a stuck scan and cleanup", async () => {
    vi.useFakeTimers();
    const scan = Promise.withResolvers<ReturnType<typeof dueJobs>>();
    const cleanup = Promise.withResolvers<string[]>();
    mocks.syncJobFindMany.mockReturnValueOnce(scan.promise);
    mocks.reclaimStaleRunningSyncJobs.mockReturnValueOnce(cleanup.promise);
    const events = ["SIGTERM", "SIGINT", "unhandledRejection"] as const;
    const original = new Set<unknown>(events.flatMap(event => process.listeners(event)));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    try {
      await import("../../../worker");
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.syncJobFindMany).toHaveBeenCalledOnce();
      const stop = process.listeners("SIGTERM").find(listener => !original.has(listener));
      stop!("SIGTERM");
      await vi.advanceTimersByTimeAsync(7_999);
      expect(mocks.closeSsh).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.closeSsh).toHaveBeenCalledBefore(mocks.disconnect);
      expect(mocks.disconnect).toHaveBeenCalledBefore(exit);
      expect(exit).toHaveBeenCalledExactlyOnceWith(0);
      expect(vi.getTimerCount()).toBe(0);
      resumeJobClaims();
      scan.resolve(dueJobs(1));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.tryAcquireAdvisoryLock).not.toHaveBeenCalled();
    } finally {
      cleanup.resolve([]);
      scan.resolve([]);
      for (const event of events) {
        for (const listener of process.listeners(event)) {
          if (!original.has(listener)) process.removeListener(event, listener);
        }
      }
      exit.mockRestore();
    }
  });

  it("drains the five admitted transfers and leaves the sixth for a new startup", async () => {
    const jobs = dueJobs(6);
    const slots = new Map(jobs.map(job => [job.id, Promise.withResolvers<void>()]));
    const settled: string[] = [];
    mocks.syncJobFindMany.mockResolvedValueOnce(jobs).mockResolvedValue([jobs[5]]);
    mocks.executeSyncJob.mockImplementation(async (id: string) => {
      await slots.get(id)!.promise;
      settled.push(id);
    });

    await startSyncScheduleWorker();
    await settle();
    try {
      expect(mocks.executeSyncJob).toHaveBeenCalledTimes(5);
      stopJobClaims();
      stopSyncScheduleWorkerForTests();
      const drained = vi.fn();
      const stopping = drainJobWork().then(drained);
      slots.get("job-0")!.resolve();
      await settle();
      expect(mocks.tryAcquireAdvisoryLock).toHaveBeenCalledTimes(5);
      expect(mocks.executeSyncJob).toHaveBeenCalledTimes(5);
      expect(drained).not.toHaveBeenCalled();
      for (const slot of slots.values()) slot.resolve();
      await stopping;
      expect(settled).toEqual(jobs.slice(0, 5).map(job => job.id));
      expect(await runSyncScheduleWorkerOnce()).toBe(0);
      expect(mocks.syncJobFindMany).toHaveBeenCalledOnce();
      resumeJobClaims();
      await startSyncScheduleWorker();
      await drainJobWork();
      expect(settled.at(-1)).toBe("job-5");
      expect(mocks.executeSyncJob).toHaveBeenCalledTimes(6);
    } finally {
      for (const slot of slots.values()) slot.resolve();
      await settle();
    }
  });

  it("releases a lock obtained after intake closed without reading or claiming the job", async () => {
    const lock = Promise.withResolvers<() => Promise<void>>();
    const release = vi.fn(async () => {});
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(1));
    mocks.tryAcquireAdvisoryLock.mockReturnValueOnce(lock.promise);
    const tick = runSyncScheduleWorkerOnce();
    await settle();
    expect(mocks.tryAcquireAdvisoryLock).toHaveBeenCalledOnce();
    stopJobClaims();
    lock.resolve(release);
    expect(await tick).toBe(0);
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.syncJobFindUnique).not.toHaveBeenCalled();
    expect(mocks.executeSyncJob).not.toHaveBeenCalled();
  });

  it("rechecks intake after reading the latest attempt under the lock", async () => {
    const attempts = Promise.withResolvers<[]>();
    const release = vi.fn(async () => {});
    const jobs = dueJobs(1);
    mocks.syncJobFindMany.mockResolvedValue(jobs);
    mocks.tryAcquireAdvisoryLock.mockResolvedValueOnce(release);
    mocks.syncJobFindUnique.mockResolvedValueOnce({ ...jobs[0], status: "ERROR" });
    mocks.syncLogGroupBy.mockReturnValueOnce(attempts.promise);
    const tick = runSyncScheduleWorkerOnce();
    await settle();
    expect(mocks.syncLogGroupBy).toHaveBeenCalledOnce();
    stopJobClaims();
    attempts.resolve([]);
    expect(await tick).toBe(0);
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.executeSyncJob).not.toHaveBeenCalled();
  });

  it("waits for a failed job's next occurrence instead of retrying it every tick", async () => {
    // A failure leaves lastSyncAt alone: the job stayed due and failed again every minute.
    const { isSyncJobDue } = await vi.importActual<typeof import("../schedule")>("../schedule");
    let now = new Date("2026-10-20T01:05:00Z");
    mocks.isSyncJobDue.mockImplementation((job: Parameters<typeof isSyncJobDue>[0]) => isSyncJobDue({ ...job, now }));
    const failed = { id: "job-failed", schedule: "every:1h", lastSyncAt: new Date("2026-10-20T00:00:00Z"), createdAt: new Date("2026-10-01T00:00:00Z"), status: "ERROR", name: "nightly" };
    mocks.syncJobFindMany.mockResolvedValue([failed]);
    mocks.syncJobFindUnique.mockResolvedValue(failed);
    mocks.syncLogGroupBy.mockResolvedValue([{ syncJobId: "job-failed", _max: { startedAt: new Date("2026-10-20T01:00:10Z") } }]);

    await expect(runSyncScheduleWorkerOnce("test")).resolves.toBe(0);
    expect(mocks.syncLogGroupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { syncJobId: { in: ["job-failed"] } } }));
    expect(mocks.executeSyncJob).not.toHaveBeenCalled();

    now = new Date("2026-10-20T02:00:10Z");
    await expect(runSyncScheduleWorkerOnce("test")).resolves.toBe(1);
    expect(mocks.executeSyncJob).toHaveBeenCalledWith("job-failed", expect.anything());
  });

  it("leaves a deleted customer's jobs for its restoration", async () => {
    mocks.syncJobFindMany.mockResolvedValue([]);
    await runSyncScheduleWorkerOnce("test");
    expect(mocks.syncJobFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [{ teamId: null }, { team: { deletedAt: null } }] }),
    }));
  });

  it("dispatches across ticks while a single stale cleanup remains in flight", async () => {
    let release!: () => void;
    mocks.reclaimStaleRunningSyncJobs.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); }));
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(1));
    try {
      expect(await runSyncScheduleWorkerOnce()).toBe(1);
      expect(await runSyncScheduleWorkerOnce()).toBe(1);
      expect(mocks.reclaimStaleRunningSyncJobs).toHaveBeenCalledOnce();
    } finally { release(); }
  });

  it("dispatches due jobs concurrently, capped at 5 in flight", async () => {
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(12));
    let inFlight = 0;
    let peak = 0;
    mocks.executeSyncJob.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return { ok: true };
    });

    const started = await runSyncScheduleWorkerOnce("test");

    expect(started).toBe(12);
    expect(peak).toBeLessThanOrEqual(5);
    // Guard against the batching silently degrading back to sequential.
    expect(peak).toBeGreaterThan(1);
  });

  it("reads every scheduled job, so due jobs beyond the first page still run, never-run ones first", async () => {
    // 500 scheduled jobs that are not due, then two due ones on the next page.
    const notDue = dueJobs(500).map((job) => ({ ...job, lastSyncAt: new Date("2026-10-18T00:00:00Z") }));
    const ran = { ...dueJobs(1)[0]!, id: "job-ran", lastSyncAt: new Date("2026-10-01T00:00:00Z") };
    const neverRan = { ...dueJobs(1)[0]!, id: "job-never" };
    mocks.syncJobFindMany.mockResolvedValueOnce(notDue).mockResolvedValueOnce([ran, neverRan]);
    // The re-check under the lock reads a row without an id.
    mocks.isSyncJobDue.mockImplementation((job: { id?: string }) => !job.id || job.id === "job-ran" || job.id === "job-never");
    const order: string[] = [];
    mocks.executeSyncJob.mockImplementation(async (id: string) => { order.push(id); return { ok: true }; });

    await expect(runSyncScheduleWorkerOnce("test")).resolves.toBe(2);

    expect(mocks.syncJobFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.syncJobFindMany.mock.calls[1]![0]).toMatchObject({ cursor: { id: "job-499" }, skip: 1 });
    expect(order).toEqual(["job-never", "job-ran"]);
  });

  it("keeps dispatching the rest of the batch when one job throws", async () => {
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(3));
    mocks.executeSyncJob.mockImplementation(async (jobId: string) => {
      if (jobId === "job-1") throw new Error("rsync exploded");
      return { ok: true };
    });

    const started = await runSyncScheduleWorkerOnce("test");

    expect(mocks.executeSyncJob).toHaveBeenCalledTimes(3);
    // The thrower is not counted, the other two are.
    expect(started).toBe(2);
    expect(mocks.errorLog).toHaveBeenCalledWith(
      "scheduled sync job failed",
      expect.objectContaining({ jobId: "job-1" }),
    );
  });

  it("skips a job whose advisory lock is held elsewhere", async () => {
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(2));
    mocks.tryAcquireAdvisoryLock.mockImplementation(async (_ns: string, id: string) =>
      id === "job-0" ? null : vi.fn(async () => undefined),
    );

    const started = await runSyncScheduleWorkerOnce("test");

    expect(started).toBe(1);
    expect(mocks.executeSyncJob).toHaveBeenCalledTimes(1);
    expect(mocks.executeSyncJob).toHaveBeenCalledWith("job-1", expect.anything());
  });

  it("re-checks due-ness after taking the lock and skips if it changed", async () => {
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(1));
    // Due in the pre-lock pass, no longer due once the lock is held.
    mocks.isSyncJobDue.mockReturnValueOnce(true).mockReturnValue(false);

    expect(await runSyncScheduleWorkerOnce("test")).toBe(0);
    expect(mocks.executeSyncJob).not.toHaveBeenCalled();
  });

  it("scans for stale jobs on the next tick while an earlier transfer is in flight", async () => {
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(1));
    let release!: () => void;
    mocks.executeSyncJob.mockImplementation(
      () => new Promise((resolve) => { release = () => resolve({ ok: true }); }),
    );

    const first = runSyncScheduleWorkerOnce("first");
    // Let the first tick reach executeSyncJob before starting the second.
    await new Promise((resolve) => setImmediate(resolve));
    expect(await runSyncScheduleWorkerOnce("second")).toBe(0);
    expect(mocks.reclaimStaleRunningSyncJobs).toHaveBeenCalledTimes(2);

    release();
    expect(await first).toBe(1);
    expect(mocks.executeSyncJob).toHaveBeenCalledTimes(1);
  });

  it("admits a sixth job while the first is still transferring", async () => {
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(6));
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    mocks.executeSyncJob.mockImplementation(async (id: string) => { if (id === "job-0") await held; });
    const tick = runSyncScheduleWorkerOnce("test");
    try { await vi.waitFor(() => expect(mocks.executeSyncJob).toHaveBeenCalledWith("job-5", expect.anything())); }
    finally { finish(); }
    expect(await tick).toBe(6);
  });

  it("releases each job's advisory lock via onClaimed and again on exit", async () => {
    mocks.syncJobFindMany.mockResolvedValue(dueJobs(1));
    const releaseFn = vi.fn(async () => undefined);
    mocks.tryAcquireAdvisoryLock.mockResolvedValue(releaseFn);

    await runSyncScheduleWorkerOnce("test");

    // The scheduler hands release() to executeSyncJob so the scarce lock
    // connection is freed the moment the CAS makes it redundant.
    const [, options] = mocks.executeSyncJob.mock.calls[0] as [string, { onClaimed: unknown }];
    expect(options.onClaimed).toBe(releaseFn);
    // And the finally still calls it (release is idempotent).
    expect(releaseFn).toHaveBeenCalled();
  });
});
