/**
 * Tests for cost-snapshot-worker — 每日 01:00 聚合 worker
 *
 * 覆盖：
 *   - 启动幂等 (idempotent)
 *   - 一次 tick: enqueue → claim → heartbeat → upsert → complete 完整路径
 *   - 已有 PENDING/RUNNING job → skip enqueue
 *   - buildTodaySnapshot 抛错 → failJob + logger.error
 *   - 重入保护 (state.running)
 */
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { checkBudgetAlerts, syncServerMonthlyCosts } from "../service";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  infoMock,
  warnMock,
  errorMock,
  jobMocks,
  existingJobs,
  failedDays,
  lastSnapshot,
  groupByMock,
  findManyMock,
  upsertDailySnapshotMock,
  jobIds,
} = vi.hoisted(() => ({
  infoMock: vi.fn(),
  warnMock: vi.fn(),
  errorMock: vi.fn(),
  jobIds: { next: 1 },
  jobMocks: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    enqueueJob: vi.fn(),
    claimNextJob: vi.fn(),
    heartbeatJob: vi.fn(),
    completeJob: vi.fn(),
    failJob: vi.fn(),
  },
  existingJobs: vi.fn(),
  failedDays: vi.fn(async (..._query: unknown[]) => []),
  lastSnapshot: vi.fn(),
  groupByMock: vi.fn(),
  findManyMock: vi.fn(),
  upsertDailySnapshotMock: vi.fn(),
}));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: infoMock,
    warn: warnMock,
    error: errorMock,
  }),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: vi.fn(async () => []),
    setting: { upsert: vi.fn(), deleteMany: vi.fn() },
    $transaction: async (work: (tx: unknown) => Promise<void>) => work({
      costEntry: { groupBy: groupByMock }, setting: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      costSnapshot: { findFirst: lastSnapshot },
      job: { findFirst: jobMocks.findFirst, findMany: jobMocks.findMany, update: jobMocks.update },
      $queryRaw: (sql: TemplateStringsArray, ...args: unknown[]) => sql[0]?.includes("WITH days") ? failedDays(sql, ...args) : existingJobs(sql, ...args),
    }),
    job: {
      findFirst: jobMocks.findFirst,
      findMany: jobMocks.findMany,
      update: jobMocks.update,
      updateMany: jobMocks.updateMany,
    },
    costSnapshot: { findFirst: lastSnapshot },
    costEntry: {
      groupBy: groupByMock,
      findMany: findManyMock,
    },
    server: {
      findMany: findManyMock,
    },
  },
}));

vi.mock("@/lib/job/service", () => ({
  enqueueJob: jobMocks.enqueueJob,
  claimNextJob: jobMocks.claimNextJob,
  heartbeatJob: jobMocks.heartbeatJob,
  completeJob: jobMocks.completeJob,
  failJob: jobMocks.failJob,
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  lockForTransaction: vi.fn(async () => undefined),
}));

vi.mock("@/lib/job/lease", () => ({
  computeLeaseMs: () => 5 * 60 * 1000,
}));

vi.mock("@/lib/config/env", () => ({
  config: { app: { hostname: "test-host" } },
}));

// Mock the cost service's upsertDailySnapshot (avoid pulling decimal types
// into the test).
vi.mock("@/lib/cost/service", () => ({
  upsertDailySnapshot: upsertDailySnapshotMock,
  syncServerMonthlyCosts: vi.fn(async () => ({
    month: "2026-01",
    synced: 0,
    skipped: 0,
    entries: [],
  })),
  checkBudgetAlerts: vi.fn(async () => ({
    checked: 0,
    triggered: 0,
    notificationsSent: 0,
    duplicatesSkipped: 0,
    budgets: [],
  })),
}));

const worker = await import("../snapshot-worker");

const TODAY_GROUPS = [
  {
    category: "vps",
    _sum: { amount: { toString: () => "30.00" } },
    _count: { _all: 2 },
  },
  {
    category: "bandwidth",
    _sum: { amount: { toString: () => "5.50" } },
    _count: { _all: 1 },
  },
  {
    category: "other",
    _sum: { amount: { toString: () => "3.00" } },
    _count: { _all: 1 },
  },
  {
    category: "rogue-category",
    _sum: { amount: { toString: () => "1.00" } },
    _count: { _all: 1 },
  },
];

describe("cost-snapshot-worker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    jobIds.next = 1;
    existingJobs.mockResolvedValue([]);
    lastSnapshot.mockResolvedValue(null);
    jobMocks.findFirst.mockResolvedValue(null);
    jobMocks.findMany.mockImplementation(async (args?: { where?: { status?: unknown } }) => {
      if (args?.where?.status === "COMPLETED") {
        const latest = await jobMocks.findFirst(args);
        return latest ? [latest] : [];
      }
      return [];
    });
    jobMocks.updateMany.mockResolvedValue({ count: 1 });
    jobMocks.update.mockResolvedValue({ id: "requeued" });
    jobMocks.enqueueJob.mockImplementation(async (req) => ({
      id: `j-${jobIds.next++}`,
      ...req,
    }));
    jobMocks.claimNextJob.mockResolvedValue({ id: "j-1", attempts: 1, createdAt: new Date(Date.now() - 86400000) });
    jobMocks.heartbeatJob.mockResolvedValue({ count: 1 });
    jobMocks.completeJob.mockResolvedValue({ count: 1 });
    jobMocks.failJob.mockResolvedValue({ count: 1 });
    groupByMock.mockResolvedValue(TODAY_GROUPS);
    findManyMock.mockResolvedValue([]);
    upsertDailySnapshotMock.mockImplementation(async (input) => ({
      id: "snap-1",
      snapshotDate: input.snapshotDate.toISOString().slice(0, 10),
      totalAmount: input.totalAmount,
      byCategory: input.byCategory,
      entryCount: input.entryCount,
      createdAt: new Date().toISOString(),
    }));
  });

  it("startCostSnapshotWorker is idempotent", async () => {
    jobMocks.claimNextJob.mockResolvedValue(null);
    const a = await worker.startCostSnapshotWorker();
    const b = await worker.startCostSnapshotWorker();
    expect(a).toBe(b);
    await vi.waitFor(() => expect(a.running).toBe(false));
    // Don't leave the interval timer running in the test process.
    worker.stopCostSnapshotWorkerForTests();
  });

  it("backfills legacy closed days without notifying but retains alerts for ledger changes", async () => {
    const day = "2025-01-10";
    for (const marker of [day, "ledger-edit"]) {
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ day }]);
      vi.mocked(prisma.setting.upsert).mockResolvedValueOnce({ key: `cost.snapshot.dirty.${day}`, value: marker, updatedAt: new Date(), updatedBy: null });
      await worker.refreshChangedDays();
      expect(checkBudgetAlerts).toHaveBeenCalledTimes(marker === day ? 0 : 1);
    }
    expect(upsertDailySnapshotMock).toHaveBeenCalledTimes(2);
  });

  it("runCostSnapshotWorkerOnce enqueues, claims, snapshots, completes", async () => {
    const result = await worker.runCostSnapshotWorkerOnce("interval");
    expect(result).toBe(true);
    expect(jobMocks.enqueueJob).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cost.snapshot" }), expect.any(Object),
    );
    expect(jobMocks.claimNextJob).toHaveBeenCalledWith(
      expect.objectContaining({ types: ["cost.snapshot"] }),
    );
    expect(upsertDailySnapshotMock).toHaveBeenCalledTimes(1);
    const arg = upsertDailySnapshotMock.mock.calls[0]![0];
    // 5 rows, 1 rogue category bucketed to "other"
    expect(arg.entryCount).toBe(5);
    expect(arg.totalAmount).toBe("39.50"); // 10 + 5.5 + 20 + 3 + 1
    expect(arg.byCategory.vps).toBe("30.00");
    expect(arg.byCategory.bandwidth).toBe("5.50");
    expect(arg.byCategory.storage).toBe("0.00");
    expect(arg.byCategory.other).toBe("4.00");
    expect(jobMocks.completeJob).toHaveBeenCalledWith(
      "j-1",
      expect.stringContaining("cost-snapshot"),
      expect.objectContaining({ snapshotId: "snap-1", entryCount: 5 }),
      1,
    );
    expect(errorMock).not.toHaveBeenCalled();
  });

  it("queues every missing business day and drains all due claims in the same poll", async () => {
    vi.setSystemTime(new Date("2026-07-06T17:00:00Z"));
    lastSnapshot.mockResolvedValue({ snapshotDate: new Date("2026-07-04") });
    existingJobs.mockResolvedValueOnce([{ id: "retry" }]);
    jobMocks.claimNextJob.mockResolvedValue(null)
      .mockResolvedValueOnce({ id: "retry", payload: { targetDay: "2026-07-05" } })
      .mockResolvedValueOnce({ id: "next", payload: { targetDay: "2026-07-06" } });
    await worker.runCostSnapshotWorkerOnce("interval", true);
    expect(jobMocks.enqueueJob.mock.calls.map(([job]) => job.payload.targetDay)).toEqual(["2026-07-06"]);
    expect(jobMocks.completeJob.mock.calls.map(([id]) => id)).toEqual(["retry", "next"]);
  });

  it("returns an open day to the queue under its live claim without settling it", async () => {
    vi.setSystemTime(new Date("2026-07-06T17:00:00Z"));
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "early", attempts: 2, payload: { targetDay: "2026-07-07" } });
    await expect(worker.runCostSnapshotWorkerOnce()).resolves.toBe(true);
    expect(jobMocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: "early", workerId: expect.stringContaining(":cost-snapshot:"), attempts: 2,
        status: "RUNNING", leaseExpiresAt: { gt: expect.any(Date) },
      },
      data: expect.objectContaining({ status: "PENDING", attempts: 0, availableAt: new Date("2026-07-07T16:00:00Z") }),
    });
    expect(jobMocks.completeJob).not.toHaveBeenCalled();
    expect(jobMocks.failJob).not.toHaveBeenCalled();
    expect(syncServerMonthlyCosts).not.toHaveBeenCalled();
  });

  it("takes the daily lock on the same transaction that inserts the job", async () => {
    await worker.runCostSnapshotWorkerOnce();
    const tx = vi.mocked(lockForTransaction).mock.calls[0]![0];
    expect(tx).toBeDefined();
    expect(jobMocks.enqueueJob.mock.calls[0]![1]).toBe(tx);
  });

  it("recovers from the last completed job even when a newer manual snapshot exists", async () => {
    vi.setSystemTime(new Date("2026-07-06T17:00:00Z"));
    jobMocks.findFirst.mockResolvedValueOnce({ payload: { targetDay: "2026-07-04" }, createdAt: new Date("2026-07-04") });
    lastSnapshot.mockResolvedValue({ snapshotDate: new Date("2026-07-07") });
    jobMocks.claimNextJob.mockResolvedValue(null);
    await worker.runCostSnapshotWorkerOnce("interval", true);
    expect(jobMocks.enqueueJob.mock.calls.map(([job]) => job.payload.targetDay)).toEqual(["2026-07-05", "2026-07-06"]);
  });

  it.each([
    { requestedAt: "2026-10-31T14:30:00Z" },
    { targetDay: "2026-10-31", requestedAt: "2026-10-31T16:30:00Z" },
  ])("keeps the requested business day and month on a November retry (%j)", async payload => {
    vi.setSystemTime(new Date("2026-10-31T17:00:00Z"));
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "old", payload });
    await worker.runCostSnapshotWorkerOnce();
    expect(jobMocks.enqueueJob.mock.calls[0]?.[0].payload.targetDay).toBe("2026-10-31");
    expect(syncServerMonthlyCosts).toHaveBeenCalledWith("2026-10");
    expect(upsertDailySnapshotMock.mock.calls[0]?.[0].snapshotDate).toEqual(new Date("2026-10-31"));
    expect(checkBudgetAlerts).toHaveBeenCalledWith(new Date("2026-10-31T04:00:00Z"));
  });

  it("skips enqueue when a PENDING/RUNNING job already exists", async () => {
    existingJobs.mockResolvedValueOnce([{ id: "j-existing" }]);
    // claimNextJob still finds it
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "j-existing", createdAt: new Date(Date.now() - 86400000) });
    const result = await worker.runCostSnapshotWorkerOnce("interval");
    expect(result).toBe(true);
    expect(jobMocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("returns false and does nothing when there is no claimable job", async () => {
    jobMocks.claimNextJob.mockResolvedValueOnce(null);
    const result = await worker.runCostSnapshotWorkerOnce("interval");
    expect(result).toBe(false);
    expect(upsertDailySnapshotMock).not.toHaveBeenCalled();
    expect(jobMocks.completeJob).not.toHaveBeenCalled();
  });

  it("puts a failed day back in the queue only once it has been failed for half an hour", async () => {
    const before = Date.now();
    await worker.runCostSnapshotWorkerOnce("interval");
    const after = Date.now();
    const cutoff = failedDays.mock.calls[0]!.slice(1).find((arg): arg is Date => arg instanceof Date)!;
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 30 * 60_000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - 30 * 60_000);
  });

  it("failJob is called when upsertDailySnapshot throws", async () => {
    upsertDailySnapshotMock.mockRejectedValueOnce(new Error("DB down"));
    const result = await worker.runCostSnapshotWorkerOnce("interval");
    expect(result).toBe(true);
    expect(checkBudgetAlerts).toHaveBeenCalled();
    expect(jobMocks.failJob).toHaveBeenCalledWith(
      "j-1",
      expect.stringContaining("cost-snapshot"),
      expect.stringContaining("DB down"),
      expect.objectContaining({ retryAfterMs: 60 * 60 * 1000 }),
    );
    expect(errorMock).toHaveBeenCalledWith(
      "Cost snapshot failed",
      expect.objectContaining({ error: expect.stringContaining("DB down") }),
    );
  });

  it.each(["snapshot", "budget"])("refreshes the ledger and preserves successful side effects after a %s failure", async failed => {
    const job = { id: "checkpoint", attempts: 1, payload: { targetDay: "2026-07-30" } };
    jobMocks.claimNextJob.mockResolvedValueOnce(job);
    if (failed === "snapshot") upsertDailySnapshotMock.mockRejectedValueOnce(new Error("snapshot down"));
    else vi.mocked(checkBudgetAlerts).mockRejectedValueOnce(new Error("budget down"));
    await worker.runCostSnapshotWorkerOnce();
    const checkpoint = jobMocks.updateMany.mock.calls[0]?.[0];
    expect(checkpoint.where).toMatchObject({ attempts: 1, id: job.id, status: "RUNNING" });
    jobMocks.claimNextJob.mockResolvedValueOnce({ ...job, attempts: 2, result: checkpoint.data.result });
    await worker.runCostSnapshotWorkerOnce();
    expect(jobMocks.completeJob).toHaveBeenCalledTimes(1);
    expect(upsertDailySnapshotMock).toHaveBeenCalledTimes(2);
    expect(checkBudgetAlerts).toHaveBeenCalledTimes(failed === "budget" ? 2 : 1);
    expect(syncServerMonthlyCosts).toHaveBeenCalledTimes(1);
  });

  it("state.running blocks a concurrent tick (re-entrancy guard)", async () => {
    // Slow down the upsert so the second tick starts while the first is mid-flight.
    upsertDailySnapshotMock.mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 25));
      return { id: "snap-1", ...input };
    });
    const first = worker.runCostSnapshotWorkerOnce("first");
    const second = await worker.runCostSnapshotWorkerOnce("second");
    expect(second).toBe(false); // blocked by state.running
    expect(warnMock).toHaveBeenCalledWith(
      expect.stringContaining("Skipping cost snapshot tick"),
      expect.objectContaining({ reason: "second" }),
    );
    await first;
  });
});
