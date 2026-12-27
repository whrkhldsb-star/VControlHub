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
  collectAllHealth: vi.fn(),
  snapshotHealthOverview: vi.fn(),
  pruneMetricSnapshots: vi.fn(),
  rollupRecentServerUptime: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { setting: { findUnique: mocks.settingFindUnique }, job: { findFirst: mocks.jobFindFirst } },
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
vi.mock("../service-collect", () => ({
  collectAllHealth: mocks.collectAllHealth,
}));
vi.mock("@/lib/playbook/trigger-service", () => ({
  dispatchMetricPlaybooksForHealthOverview: async () => ({ evaluated: 0, dispatched: 0 }),
}));
vi.mock("../service-metrics", () => ({
  snapshotHealthOverview: mocks.snapshotHealthOverview,
  pruneMetricSnapshots: mocks.pruneMetricSnapshots,
}));
vi.mock("@/lib/uptime/rollup", () => ({
  rollupRecentServerUptime: mocks.rollupRecentServerUptime,
}));

import {
  enqueueHealthSampleIfIdle,
  runHealthSamplingWorkerOnce,
  stopHealthSamplingWorkerForTests,
} from "../sampling-worker";

describe("fleet health background sampling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.heartbeatJob.mockResolvedValue({ count: 1 });
    mocks.settingFindUnique.mockResolvedValue(null);
    stopHealthSamplingWorkerForTests();
    mocks.jobFindFirst.mockResolvedValue(null);
    mocks.enqueueJob.mockResolvedValue({ id: "queued" });
    mocks.claimNextJob.mockResolvedValue({
      id: "job1",
      payload: {},
      attempts: 1,
      maxAttempts: 3,
    });
    mocks.collectAllHealth.mockResolvedValue({
      total: 2,
      online: 1,
      warning: 0,
      critical: 0,
      offline: 1,
      servers: [
        {
          serverId: "s1",
          enabled: true,
          status: "healthy",
          cpu: 10,
          mem: 20,
          diskMax: 30,
        },
        { serverId: "s2", enabled: true, status: "offline" },
      ],
    });
    mocks.snapshotHealthOverview.mockResolvedValue({ count: 2 });
    mocks.pruneMetricSnapshots.mockResolvedValue({ count: 4, oldestExpiredAt: null });
    mocks.rollupRecentServerUptime.mockResolvedValue({ upserted: 3 });
    mocks.pruneCompletedJobsByType.mockResolvedValue({ count: 0 });
    mocks.completeJob.mockResolvedValue({ count: 1 });
    mocks.failJob.mockResolvedValue({ count: 1 });
  });

  it("finishes sampling without pruning when the retention policy is unavailable", async () => {
    mocks.settingFindUnique.mockRejectedValue(new Error("DB unavailable"));
    expect(await runHealthSamplingWorkerOnce("test")).toBe(true);
    expect(mocks.pruneMetricSnapshots).not.toHaveBeenCalled();
    expect(mocks.completeJob).toHaveBeenCalledWith("job1", expect.any(String), expect.objectContaining({
      pruned: 0, pruneBacklog: null, oldestExpiredAt: null,
    }), 1);
  });

  it("records the oldest expired metric left for the next sampling job", async () => {
    const oldestExpiredAt = "2026-10-01T00:00:00.000Z";
    mocks.pruneMetricSnapshots.mockResolvedValueOnce({ count: 20_000, oldestExpiredAt });
    await runHealthSamplingWorkerOnce("test");
    expect(mocks.completeJob).toHaveBeenCalledWith("job1", expect.any(String), expect.objectContaining({
      pruned: 20_000, pruneBacklog: true, oldestExpiredAt,
    }), 1);
  });

  it("does not enqueue a duplicate pending/running sample", async () => {
    mocks.jobFindFirst.mockResolvedValue({ id: "active" });
    expect(await enqueueHealthSampleIfIdle("interval")).toBe(false);
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("closes yesterday's coverage before pruning the first samples of that day", async () => {
    mocks.settingFindUnique.mockResolvedValue({ value: "1" });
    await runHealthSamplingWorkerOnce("test");
    expect(mocks.rollupRecentServerUptime).toHaveBeenCalledBefore(mocks.pruneMetricSnapshots);
  });

  it("preserves the raw samples for a retry when uptime rollup fails", async () => {
    mocks.rollupRecentServerUptime.mockRejectedValueOnce(new Error("rollup interrupted"));
    await runHealthSamplingWorkerOnce("test");
    expect(mocks.pruneMetricSnapshots).not.toHaveBeenCalled();
    expect(mocks.failJob).toHaveBeenCalled();
  });

  it("collects, batches snapshots, rolls up uptime, prunes retention and completes the durable job", async () => {
    expect(await runHealthSamplingWorkerOnce("test")).toBe(true);
    expect(mocks.collectAllHealth).toHaveBeenCalledWith(undefined, expect.objectContaining({
      persistTraffic: true, includeMonthlyTraffic: false,
    }));
    // Each sample row records the cadence it was taken at (default 5 minutes).
    expect(mocks.snapshotHealthOverview).toHaveBeenCalledWith(
      expect.objectContaining({ total: 2 }),
      { intervalSeconds: 300, claim: expect.objectContaining({ jobId: "job1", attempts: 1 }) },
    );
    expect(mocks.pruneMetricSnapshots).toHaveBeenCalledWith(expect.any(Date), expect.objectContaining({ jobId: "job1" }));
    expect(mocks.rollupRecentServerUptime).toHaveBeenCalledTimes(1);
    expect(mocks.pruneCompletedJobsByType).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "health.sample",
        keepLatest: 50,
      }),
    );
    expect(mocks.pruneCompletedJobsByType.mock.calls[0]?.[0]).not.toHaveProperty("olderThan");
    expect(mocks.completeJob).toHaveBeenCalledWith(
      "job1",
      expect.any(String),
      expect.objectContaining({
        sampled: 2,
        offline: 1,
        pruned: 4,
        pruneBacklog: false,
        oldestExpiredAt: null,
        uptimeUpserted: 3,
      }), 1,
    );
  });

  it("fails the durable job instead of reporting false success", async () => {
    mocks.collectAllHealth.mockRejectedValue(
      new Error("collector unavailable"),
    );
    expect(await runHealthSamplingWorkerOnce()).toBe(true);
    expect(mocks.failJob).toHaveBeenCalledWith(
      "job1",
      expect.any(String),
      "collector unavailable",
      expect.any(Object),
    );
    expect(mocks.completeJob).not.toHaveBeenCalled();
  });
});
