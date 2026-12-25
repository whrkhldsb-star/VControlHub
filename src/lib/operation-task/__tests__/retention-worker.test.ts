import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for operation-task-retention-worker — 跨来源保留策略 worker
 *
 * 覆盖：
 *   - 启动幂等 (idempotent)
 *   - 一次 tick: enqueue → claim → heartbeat → prune → complete 完整路径
 *   - 已有 PENDING/RUNNING job → skip enqueue
 *   - prune 抛错 → failJob + logger.error
 *   - 重入保护 (state.running)
 */

const { pruneHistoryMock, infoMock, warnMock, errorMock, jobMocks, jobIds } =
  vi.hoisted(() => ({
    pruneHistoryMock: vi.fn(),
    infoMock: vi.fn(),
    warnMock: vi.fn(),
    errorMock: vi.fn(),
    jobIds: { next: 1 },
    jobMocks: {
      findFirst: vi.fn(),
      enqueueJob: vi.fn(),
      claimNextJob: vi.fn(),
      heartbeatJob: vi.fn(),
      completeJob: vi.fn(),
      failJob: vi.fn(),
      pruneCompletedJobsByType: vi.fn(async () => ({ count: 0 })),
    },
  }));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    info: infoMock,
    warn: warnMock,
    error: errorMock,
    debug: vi.fn(),
  }),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    job: { findFirst: jobMocks.findFirst },
  },
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => vi.fn(async () => undefined)),
}));

vi.mock("@/lib/job/service", () => ({
  enqueueJob: jobMocks.enqueueJob,
  claimNextJob: jobMocks.claimNextJob,
  heartbeatJob: jobMocks.heartbeatJob,
  completeJob: jobMocks.completeJob,
  failJob: jobMocks.failJob,
  pruneCompletedJobsByType: jobMocks.pruneCompletedJobsByType,
}));

vi.mock("../retention", () => ({
  OPERATION_TASK_RETENTION_JOB_TYPE: "operation-task.retention",
  pruneOperationTaskHistory: pruneHistoryMock,
}));

const {
  runOperationTaskRetentionJobWorkerOnce,
  startOperationTaskRetentionWorker,
  stopOperationTaskRetentionWorkerForTests,
} = await import("../retention-worker");

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("operation task retention worker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    jobIds.next = 1;
    pruneHistoryMock.mockResolvedValue({
      olderThan: "2026-03-17T00:00:00.000Z",
      keepLatest: 100,
      totalDeleted: 7,
      perSource: {
        command: { scanned: 100, deleted: 3 },
        download: { scanned: 50, deleted: 2 },
        sync: { scanned: 10, deleted: 1 },
        backup: { scanned: 5, deleted: 1 },
        deployment: { scanned: 0, deleted: 0 },
      },
      failedSources: [],
      durationMs: 42,
    });
    jobMocks.findFirst.mockResolvedValue(null);
    jobMocks.enqueueJob.mockResolvedValue({ id: "enqueued-job" });
    jobMocks.claimNextJob.mockImplementation(async () => {
      const id = `job-${jobIds.next++}`;
      return {
        id, attempts: 1,
        type: "operation-task.retention",
        payload: {},
        status: "RUNNING",
      };
    });
    jobMocks.heartbeatJob.mockResolvedValue({ count: 1 });
    jobMocks.completeJob.mockResolvedValue({ count: 1 });
    jobMocks.failJob.mockResolvedValue({ count: 1 });
    stopOperationTaskRetentionWorkerForTests();
  });

  afterEach(() => {
    stopOperationTaskRetentionWorkerForTests();
    vi.useRealTimers();
  });

  it("一次 tick: enqueue → claim → heartbeat → prune → complete 完整路径", async () => {
    const ran = await runOperationTaskRetentionJobWorkerOnce("test");

    expect(ran).toBe(true);
    expect(jobMocks.enqueueJob).toHaveBeenCalledWith(
      expect.objectContaining({ type: "operation-task.retention" }),
    );
    expect(jobMocks.claimNextJob).toHaveBeenCalledWith(
      expect.objectContaining({ types: ["operation-task.retention"] }),
    );
    expect(jobMocks.heartbeatJob).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining("operation-task-retention:"),
      expect.objectContaining({
        leaseMs: expect.any(Number),
        progress: encodeStructuredMessage({ code: "backend.stored.progress.taskRetention" }),
      }),
    );
    expect(pruneHistoryMock).toHaveBeenCalledTimes(1);
    expect(jobMocks.completeJob).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining("operation-task-retention:"),
      expect.objectContaining({
        totalDeleted: 7,
        perSource: expect.any(Object),
      }), 1,
    );
    // Its own completed runs are trimmed as well: nothing else prunes them.
    expect(jobMocks.pruneCompletedJobsByType).toHaveBeenCalledWith({ type: "operation-task.retention", keepLatest: 25 });
  });

  it("skips further pruning when a successor owns the completion", async () => {
    jobMocks.completeJob.mockResolvedValueOnce({ count: 0 });
    expect(await runOperationTaskRetentionJobWorkerOnce("test")).toBe(true);
    expect(jobMocks.pruneCompletedJobsByType).not.toHaveBeenCalled();
  });

  it("holds the advisory lock until insertion resolves", async () => {
    const release = vi.fn(async () => undefined);
    const { acquireAdvisoryLock } = await import("@/lib/concurrency/advisory-lock");
    vi.mocked(acquireAdvisoryLock).mockResolvedValueOnce(release);
    let finish!: () => void;
    jobMocks.enqueueJob.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ id: "inserted" }); }));
    const run = runOperationTaskRetentionJobWorkerOnce("queued");
    await vi.waitFor(() => expect(jobMocks.enqueueJob).toHaveBeenCalledTimes(1));
    expect(release).not.toHaveBeenCalled();
    finish();
    await run;
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("prune 抛错 → failJob 走 retry, errorMock 触发, complete 不调", async () => {
    pruneHistoryMock.mockRejectedValueOnce(new Error("prune boom"));

    const ran = await runOperationTaskRetentionJobWorkerOnce("test");

    expect(ran).toBe(true);
    expect(jobMocks.failJob).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining("operation-task-retention:"),
      "prune boom",
      expect.objectContaining({ retryAfterMs: expect.any(Number) }),
    );
    expect(errorMock).toHaveBeenCalledWith(
      "Operation task retention failed",
      expect.objectContaining({ jobId: "job-1", error: "prune boom" }),
    );
    expect(jobMocks.completeJob).not.toHaveBeenCalled();
  });

  it("新建任务首次和重试领取都为空 → 返 false、记录警告且不调 prune", async () => {
    jobMocks.claimNextJob.mockResolvedValue(null);

    const ran = runOperationTaskRetentionJobWorkerOnce("test");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_500);

    await expect(ran).resolves.toBe(false);
    expect(jobMocks.claimNextJob).toHaveBeenCalledTimes(2);
    expect(warnMock).toHaveBeenCalledWith(
      "Retention job enqueued but not claimed in the same tick; it will be picked up by the next tick",
      expect.objectContaining({ reason: "test", enqueuedJobId: "enqueued-job" }),
    );
    expect(pruneHistoryMock).not.toHaveBeenCalled();
  });

  it("某个来源裁剪失败时标记 job 失败, 不再报告成功", async () => {
    jobMocks.claimNextJob.mockResolvedValueOnce({
      id: "job-err",
      type: "operation-task.retention",
      payload: {},
      status: "RUNNING",
    });
    // safeRun 吞掉每个来源的异常, 所以 pruneOperationTaskHistory 本身永不 throw。
    pruneHistoryMock.mockResolvedValueOnce({
      olderThan: "2026-03-17T00:00:00.000Z",
      keepLatest: 100,
      totalDeleted: 0,
      perSource: {
        command: { scanned: 0, deleted: 0, error: "connection reset" },
        download: { scanned: 10, deleted: 0 },
      },
      failedSources: ["command"],
      durationMs: 5,
    });

    await runOperationTaskRetentionJobWorkerOnce("failing-source");

    expect(jobMocks.completeJob).not.toHaveBeenCalled();
    expect(jobMocks.failJob).toHaveBeenCalledWith(
      "job-err",
      expect.stringContaining("operation-task-retention:"),
      encodeStructuredMessage({ code: "backend.stored.pruneFailed", params: { sources: "command" } }),
      expect.objectContaining({ retryAfterMs: expect.any(Number) }),
    );
  });

  it("新建任务首次领取为空时，短暂重试后仍在同一 tick 执行", async () => {
    jobMocks.claimNextJob
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "retried-job", attempts: 2,
        type: "operation-task.retention",
        payload: {},
        status: "RUNNING",
      });

    const ran = runOperationTaskRetentionJobWorkerOnce("test");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_500);

    await expect(ran).resolves.toBe(true);
    expect(jobMocks.claimNextJob).toHaveBeenCalledTimes(2);
    expect(pruneHistoryMock).toHaveBeenCalledTimes(1);
    expect(jobMocks.completeJob).toHaveBeenCalledWith(
      "retried-job",
      expect.stringContaining("operation-task-retention:"),
      expect.objectContaining({ totalDeleted: 7 }), 2,
    );
  });

  it("已有 PENDING/RUNNING job → skip enqueue (不再叠加新 job)", async () => {
    // 注意: skip enqueue 意味着不创建新 job, 但 claimNextJob 仍可能拿到 (同 tick
    // 并发的旧 job)。本断言只验证 enqueueJob 没被调。
    jobMocks.findFirst.mockResolvedValueOnce({ id: "existing" });

    await runOperationTaskRetentionJobWorkerOnce("test");

    expect(jobMocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("startOperationTaskRetentionWorker 幂等: 多次调 start 只触发一次 startup tick", async () => {
    await startOperationTaskRetentionWorker();
    await startOperationTaskRetentionWorker();
    await flushPromises();

    // startup tick 一次 (第 1 个 start 触发), 第 2 个 start 短路
    expect(infoMock).toHaveBeenCalledWith(
      "operation-task retention durable job worker started",
      expect.objectContaining({ workerId: expect.any(String) }),
    );
    expect(jobMocks.enqueueJob).toHaveBeenCalledTimes(1);
  });

  it("重入保护: 上一 tick 还在跑时第二次 tick 跳过 (warn + 立即返 false)", async () => {
    let release!: () => void;
    pruneHistoryMock.mockReturnValueOnce(
      new Promise<unknown>((resolve) => {
        release = () => resolve({ totalDeleted: 0, perSource: {}, failedSources: [] });
      }),
    );

    // 第一次 tick 还没 await 完时第二次 tick
    const first = runOperationTaskRetentionJobWorkerOnce("first");
    const second = await runOperationTaskRetentionJobWorkerOnce("second");

    expect(second).toBe(false);
    expect(warnMock).toHaveBeenCalledWith(
      "Skipping operation-task retention tick because a previous tick is still running",
      expect.objectContaining({ reason: "second" }),
    );

    release();
    await first;
  });

  it("stopOperationTaskRetentionWorkerForTests 重置状态 (允许下次 start 重新启动)", async () => {
    await startOperationTaskRetentionWorker();
    stopOperationTaskRetentionWorkerForTests();
    vi.clearAllMocks();

    // 重新 start, 应当能再起一次 (infoMock 应再次被调)
    await startOperationTaskRetentionWorker();
    await flushPromises();

    expect(infoMock).toHaveBeenCalledWith(
      "operation-task retention durable job worker started",
      expect.any(Object),
    );
  });
});
