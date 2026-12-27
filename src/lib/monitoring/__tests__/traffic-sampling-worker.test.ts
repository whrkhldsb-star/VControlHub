/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  jobFindFirst: vi.fn(),
  settingFindUnique: vi.fn(),
  enqueueJob: vi.fn(),
  claimNextJob: vi.fn(),
  heartbeatJob: vi.fn(),
  completeJob: vi.fn(),
  failJob: vi.fn(),
  pruneCompletedJobsByType: vi.fn(),
  trafficSnapshotCreate: vi.fn(),
  trafficSnapshotDeleteMany: vi.fn(),
  trafficSnapshotFindFirst: vi.fn(),
  serverFindMany: vi.fn(),
  readFileSync: vi.fn(),
  isWindows: vi.fn(() => false),
  execFile: vi.fn(),
}));

// A Windows hub has no /proc: its counters come from PowerShell (local-network.ts).
vi.mock("@/lib/runtime/platform-paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runtime/platform-paths")>()),
  isWindows: mocks.isWindows,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: mocks.execFile,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: mocks.readFileSync,
  };
});

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: async () => [{ id: "job1" }],
    $transaction<T>(cb: (tx: unknown) => T) { return cb(this); },
    setting: { findUnique: mocks.settingFindUnique },
    job: { findFirst: mocks.jobFindFirst },
    trafficSnapshot: {
      createMany: mocks.trafficSnapshotCreate,
      deleteMany: mocks.trafficSnapshotDeleteMany,
      findFirst: mocks.trafficSnapshotFindFirst,
    },
    server: { findMany: mocks.serverFindMany },
  },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => vi.fn(async () => undefined)),
}));

vi.mock("@/lib/job/service", () => ({
  enqueueJob: mocks.enqueueJob,
  claimNextJob: mocks.claimNextJob,
  heartbeatJob: mocks.heartbeatJob,
  completeJob: mocks.completeJob,
  failJob: mocks.failJob,
  pruneCompletedJobsByType: mocks.pruneCompletedJobsByType,
}));

import {
  enqueueTrafficSampleIfIdle,
  runTrafficSamplingWorkerOnce,
  stopTrafficSamplingWorkerForTests,
} from "../traffic-sampling-worker";

const PROC_NET_DEV = `
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000       10    0    0    0     0          0         0     1000      10    0    0    0     0       0          0
  eth0: 2000000    20    0    0    0     0          0         0  3000000      30    0    0    0     0       0          0
`;

describe("traffic sampling worker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.heartbeatJob.mockResolvedValue({ count: 1 });
    mocks.completeJob.mockResolvedValue({ count: 1 });
    mocks.failJob.mockResolvedValue({ count: 1 });
    mocks.settingFindUnique.mockResolvedValue(null);
    stopTrafficSamplingWorkerForTests();
    mocks.jobFindFirst.mockResolvedValue(null);
    mocks.enqueueJob.mockResolvedValue({ id: "queued" });
    mocks.claimNextJob.mockResolvedValue({
      id: "job1",
      payload: {},
      attempts: 1,
      maxAttempts: 2,
    });
    mocks.readFileSync.mockReturnValue(PROC_NET_DEV);
    mocks.isWindows.mockReturnValue(false);
    mocks.trafficSnapshotCreate.mockResolvedValue({ count: 1 });
    mocks.trafficSnapshotDeleteMany.mockResolvedValue({ count: 2 });
    mocks.trafficSnapshotFindFirst.mockResolvedValue(null);
    mocks.pruneCompletedJobsByType.mockResolvedValue({ count: 0 });
  });

  it("keeps this month's samples whatever the retention, for the monthly totals", async () => {
    // With the 14-day default the month's first days were pruned from the
    // 15th on, so the VPS status page's monthly traffic shrank.
    const { trafficSnapshotPruneCutoff } = await import("../traffic-sampling-worker");
    const { startOfMonthInAppTimeZone } = await import("@/lib/datetime/time-zone");
    const late = new Date("2026-10-20T09:00:00Z");
    expect(trafficSnapshotPruneCutoff(late, 14)).toEqual(startOfMonthInAppTimeZone(late));
    expect(trafficSnapshotPruneCutoff(late, 60)).toEqual(new Date("2026-08-21T09:00:00Z"));
    const early = new Date("2026-10-05T09:00:00Z");
    expect(trafficSnapshotPruneCutoff(early, 14)).toEqual(new Date("2026-09-21T09:00:00Z"));
  });

  it("prunes nothing from this month on the 20th, with the default retention", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-20T09:00:00Z"));
    try {
      expect(await runTrafficSamplingWorkerOnce("test")).toBe(true);
      const { startOfMonthInAppTimeZone } = await import("@/lib/datetime/time-zone");
      expect(mocks.trafficSnapshotDeleteMany).toHaveBeenCalledWith({
        where: { sampledAt: { lt: startOfMonthInAppTimeZone(new Date("2026-10-20T09:00:00Z")) } },
        limit: 2_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 3])("reports %i rows past the month-end budget and resumes cleanup after a worker restart", async remaining => {
    let expired = 100_000 + remaining;
    const oldest = new Date("2026-01-01T00:00:00Z");
    mocks.trafficSnapshotFindFirst.mockResolvedValueOnce(remaining ? { sampledAt: oldest } : null);
    mocks.trafficSnapshotDeleteMany.mockImplementation(async ({ limit }: { limit: number }) => {
      const count = Math.min(expired, limit);
      expired -= count;
      return { count };
    });
    await runTrafficSamplingWorkerOnce("test");
    expect(mocks.trafficSnapshotDeleteMany).toHaveBeenCalledTimes(50);
    expect(mocks.trafficSnapshotFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: mocks.trafficSnapshotDeleteMany.mock.lastCall![0].where,
      orderBy: { sampledAt: "asc" }, select: { sampledAt: true },
    });
    expect(mocks.completeJob).toHaveBeenCalledWith("job1", expect.any(String), expect.objectContaining({
      prunedSnapshots: 100_000, pruneBacklog: remaining > 0, oldestExpiredAt: remaining ? oldest.toISOString() : null,
    }), 1);
    expect(expired).toBe(remaining);

    stopTrafficSamplingWorkerForTests();
    mocks.claimNextJob.mockResolvedValueOnce({ id: "job2", payload: {}, attempts: 1, maxAttempts: 2 });
    await runTrafficSamplingWorkerOnce("test");
    expect(mocks.trafficSnapshotDeleteMany).toHaveBeenCalledTimes(51);
    expect(mocks.completeJob).toHaveBeenCalledWith("job2", expect.any(String), expect.objectContaining({
      prunedSnapshots: remaining, pruneBacklog: false, oldestExpiredAt: null,
    }), 1);
    expect(mocks.trafficSnapshotFindFirst).toHaveBeenCalledTimes(1);
    expect(expired).toBe(0);
  });

  it.each([null, new Date("2026-01-01T00:00:00Z")])("stops after a slow batch and reports the actual backlog (%s)", async oldest => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      mocks.trafficSnapshotDeleteMany.mockImplementation(async () => {
        clock.mockReturnValue(3_000);
        return { count: 2_000 };
      });
      mocks.trafficSnapshotFindFirst.mockResolvedValueOnce(oldest ? { sampledAt: oldest } : null);
      await runTrafficSamplingWorkerOnce("test");
      expect(mocks.trafficSnapshotDeleteMany).toHaveBeenCalledOnce();
      expect(mocks.trafficSnapshotFindFirst).toHaveBeenCalledOnce();
      expect(mocks.completeJob).toHaveBeenCalledWith("job1", expect.any(String), expect.objectContaining({
        prunedSnapshots: 2_000, pruneBacklog: Boolean(oldest), oldestExpiredAt: oldest?.toISOString() ?? null,
      }), 1);
    } finally {
      clock.mockRestore();
    }
  });

  it("finishes sampling without pruning when the retention policy is unavailable", async () => {
    mocks.settingFindUnique.mockRejectedValue(new Error("DB unavailable"));
    expect(await runTrafficSamplingWorkerOnce("test")).toBe(true);
    expect(mocks.trafficSnapshotDeleteMany).not.toHaveBeenCalled();
    expect(mocks.completeJob).toHaveBeenCalledWith("job1", expect.any(String), expect.objectContaining({
      prunedSnapshots: 0, pruneBacklog: null, oldestExpiredAt: null,
    }), 1);
  });

  it("does not enqueue a duplicate pending/running sample", async () => {
    mocks.jobFindFirst.mockResolvedValue({ id: "active" });
    expect(await enqueueTrafficSampleIfIdle("interval")).toBe(false);
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("samples the local interface while remote counters are consolidated into health sampling", async () => {
    expect(await runTrafficSamplingWorkerOnce("test")).toBe(true);

    expect(mocks.trafficSnapshotCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        skipDuplicates: true,
        data: expect.objectContaining({
          source: "local",
          serverId: null,
          iface: "eth0",
        }),
      }),
    );
    expect(mocks.trafficSnapshotDeleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { sampledAt: { lt: expect.any(Date) } },
      }),
    );
    expect(mocks.trafficSnapshotFindFirst).not.toHaveBeenCalled();
    expect(mocks.pruneCompletedJobsByType).toHaveBeenCalledWith(
      expect.objectContaining({ type: "traffic.sample", keepLatest: 50 }),
    );
    expect(mocks.completeJob).toHaveBeenCalledWith(
      "job1",
      expect.any(String),
      expect.objectContaining({
        localSampled: true,
        prunedSnapshots: 2,
      }), 1,
    );
    // Remote counters belong to the health collector; this job must not report
    // hardcoded remote zeros that read as "all remote samples failed".
    const [, , completedResult] = mocks.completeJob.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(completedResult).not.toHaveProperty("remoteAttempted");
    expect(completedResult).not.toHaveProperty("remoteSampled");
    expect(completedResult).not.toHaveProperty("remoteFailed");
  });

  it("keeps the last committed counters as the rate baseline after a duplicate job sample", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-20T09:00:00Z"));
      await runTrafficSamplingWorkerOnce("test");
      vi.setSystemTime(new Date("2026-10-20T09:00:10Z"));
      mocks.trafficSnapshotCreate.mockResolvedValueOnce({ count: 0 });
      mocks.readFileSync.mockReturnValue(PROC_NET_DEV.replace("2000000", "2010000"));
      await runTrafficSamplingWorkerOnce("test");
      vi.setSystemTime(new Date("2026-10-20T09:00:20Z"));
      mocks.readFileSync.mockReturnValue(PROC_NET_DEV.replace("2000000", "2040000"));
      await runTrafficSamplingWorkerOnce("test");
      expect(mocks.trafficSnapshotCreate).toHaveBeenLastCalledWith(expect.objectContaining({
        data: expect.objectContaining({ rxRateBps: 2000, sampledAt: new Date("2026-10-20T09:00:20Z") }),
      }));
    } finally { vi.useRealTimers(); }
  });

  it("samples a Windows hub's interface too, where there is no /proc", async () => {
    // The page read the hub's counters through the shared reader; this job read
    // /proc/net/dev itself, so a Windows hub had history only while someone watched.
    mocks.isWindows.mockReturnValue(true);
    mocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error("ENOENT: no such file or directory, open '/proc/net/dev'"), { code: "ENOENT" });
    });
    mocks.execFile.mockImplementation((_file: string, _args: readonly string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      callback(null, "Ethernet\t9007199254740993\t3000000\r\n", "");
    });

    expect(await runTrafficSamplingWorkerOnce("test")).toBe(true);

    expect(mocks.trafficSnapshotCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({
        source: "local", serverId: null, iface: "Ethernet", rxBytes: BigInt("9007199254740993"), txBytes: BigInt(3000000),
      }) }),
    );
    expect(mocks.completeJob).toHaveBeenCalledWith("job1", expect.any(String), expect.objectContaining({ localSampled: true }), 1);
  });

  it("fails the durable job when local sampling hard-fails", async () => {
    mocks.readFileSync.mockImplementation(() => {
      throw new Error("proc unreadable");
    });
    // readProcNetDev swallows read errors; force persist failure instead
    mocks.readFileSync.mockReturnValue(PROC_NET_DEV);
    mocks.trafficSnapshotCreate.mockRejectedValueOnce(new Error("db down"));

    expect(await runTrafficSamplingWorkerOnce("test")).toBe(true);
    expect(mocks.failJob).toHaveBeenCalledWith(
      "job1",
      expect.any(String),
      expect.stringContaining("db down"),
      expect.any(Object),
    );
  });
});
