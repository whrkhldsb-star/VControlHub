/**
 * The daily cost run: one job per closed business day writes the servers' monthly fees and checks the budgets; a
 * ledger change on a closed day has that day's budgets checked again.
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
    setting: { findMany: vi.fn(async () => []), deleteMany: vi.fn(async () => ({ count: 1 })) },
    $transaction: async (work: (tx: unknown) => Promise<void>) => work({
      job: { findFirst: jobMocks.findFirst, findMany: jobMocks.findMany, update: jobMocks.update },
      $queryRaw: (sql: TemplateStringsArray, ...args: unknown[]) => sql[0]?.includes("WITH days") ? failedDays(sql, ...args) : existingJobs(sql, ...args),
    }),
    job: {
      findFirst: jobMocks.findFirst,
      findMany: jobMocks.findMany,
      update: jobMocks.update,
      updateMany: jobMocks.updateMany,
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

vi.mock("@/lib/cost/service", () => ({
  syncServerMonthlyCosts: vi.fn(async (month: string) => ({ month, synced: 2, skipped: 1, skippedDetails: [] })),
  checkBudgetAlerts: vi.fn(async () => ({
    checked: 3,
    triggered: 1,
    notificationsSent: 2,
    duplicatesSkipped: 0,
    budgets: [],
  })),
}));

const worker = await import("../snapshot-worker");

describe("cost daily run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    jobIds.next = 1;
    existingJobs.mockResolvedValue([]);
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

  it("checks a closed day's budgets again after its ledger changed, and clears only the marker it read", async () => {
    vi.setSystemTime(new Date("2026-07-06T17:00:00Z"));
    const key = "cost.snapshot.dirty.2026-07-05";
    vi.mocked(prisma.setting.findMany).mockResolvedValueOnce([{ key, value: "ledger-edit" }] as never);
    await worker.refreshChangedDays();
    expect(vi.mocked(prisma.setting.findMany).mock.calls[0]![0]).toMatchObject({
      where: { key: { startsWith: "cost.snapshot.dirty.", lt: "cost.snapshot.dirty.2026-07-07" } },
    });
    expect(checkBudgetAlerts).toHaveBeenCalledExactlyOnceWith(new Date("2026-07-05T04:00:00Z"));
    expect(prisma.setting.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { key, value: "ledger-edit" } });
  });

  it("enqueues, claims, writes the month's fees, checks the budgets and completes", async () => {
    vi.setSystemTime(new Date("2026-07-06T17:00:00Z"));
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "j-1", attempts: 1, payload: { targetDay: "2026-07-06" } });
    const result = await worker.runCostSnapshotWorkerOnce("interval");
    expect(result).toBe(true);
    expect(jobMocks.enqueueJob).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cost.snapshot", title: "Sync server monthly fees and check budgets" }), expect.any(Object),
    );
    expect(jobMocks.claimNextJob).toHaveBeenCalledWith(
      expect.objectContaining({ types: ["cost.snapshot"] }),
    );
    expect(syncServerMonthlyCosts).toHaveBeenCalledExactlyOnceWith("2026-07");
    expect(checkBudgetAlerts).toHaveBeenCalledExactlyOnceWith(new Date("2026-07-06T04:00:00Z"));
    expect(jobMocks.completeJob).toHaveBeenCalledWith(
      "j-1",
      expect.stringContaining("cost-snapshot"),
      {
        day: "2026-07-06",
        monthlySync: { month: "2026-07", synced: 2, skipped: 1 },
        budgetAlerts: { checked: 3, triggered: 1, notificationsSent: 2 },
        reason: "interval",
      },
      1,
    );
    expect(errorMock).not.toHaveBeenCalled();
  });

  it("queues every missing business day and drains all due claims in the same poll", async () => {
    vi.setSystemTime(new Date("2026-07-06T17:00:00Z"));
    jobMocks.findFirst.mockResolvedValueOnce({ payload: { targetDay: "2026-07-04" }, createdAt: new Date("2026-07-04") });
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

  it("queues each closed day after the last completed one", async () => {
    vi.setSystemTime(new Date("2026-07-06T17:00:00Z"));
    jobMocks.findFirst.mockResolvedValueOnce({ payload: { targetDay: "2026-07-04" }, createdAt: new Date("2026-07-04") });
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
    expect(syncServerMonthlyCosts).not.toHaveBeenCalled();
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

  it("fails the job and keeps the written fees for its retry when the budget check throws", async () => {
    const job = { id: "checkpoint", attempts: 1, payload: { targetDay: "2026-07-30" } };
    jobMocks.claimNextJob.mockResolvedValueOnce(job);
    vi.mocked(checkBudgetAlerts).mockRejectedValueOnce(new Error("budget down"));
    await worker.runCostSnapshotWorkerOnce();
    expect(jobMocks.failJob).toHaveBeenCalledWith(
      job.id,
      expect.stringContaining("cost-snapshot"),
      expect.stringContaining("budget down"),
      expect.objectContaining({ retryAfterMs: 60 * 60 * 1000 }),
    );
    expect(errorMock).toHaveBeenCalledWith(
      "Cost snapshot failed",
      expect.objectContaining({ error: expect.stringContaining("budget down") }),
    );
    const checkpoint = jobMocks.updateMany.mock.calls[0]?.[0];
    expect(checkpoint.where).toMatchObject({ attempts: 1, id: job.id, status: "RUNNING" });
    jobMocks.claimNextJob.mockResolvedValueOnce({ ...job, attempts: 2, result: checkpoint.data.result });
    await worker.runCostSnapshotWorkerOnce();
    expect(jobMocks.completeJob).toHaveBeenCalledTimes(1);
    expect(checkBudgetAlerts).toHaveBeenCalledTimes(2);
    expect(syncServerMonthlyCosts).toHaveBeenCalledTimes(1);
  });

  it("state.running blocks a concurrent tick (re-entrancy guard)", async () => {
    let finishSync!: () => void;
    vi.mocked(syncServerMonthlyCosts).mockImplementationOnce(async month => {
      await new Promise<void>((resolve) => { finishSync = resolve; });
      return { month: month ?? "2026-01", synced: 0, skipped: 0, skippedDetails: [] };
    });
    const first = worker.runCostSnapshotWorkerOnce("first");
    await vi.waitFor(() => expect(syncServerMonthlyCosts).toHaveBeenCalled());
    const second = await worker.runCostSnapshotWorkerOnce("second");
    expect(second).toBe(false); // blocked by state.running
    expect(warnMock).toHaveBeenCalledWith(
      expect.stringContaining("Skipping cost snapshot tick"),
      expect.objectContaining({ reason: "second" }),
    );
    finishSync();
    await first;
  });
});
