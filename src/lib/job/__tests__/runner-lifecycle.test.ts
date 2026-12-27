// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LeaseLostError } from "../heartbeat-runner";
import { defineJob } from "../runner";

const io = vi.hoisted(() => ({
  claimNextJob: vi.fn(), heartbeatJob: vi.fn(), completeJob: vi.fn(), failJob: vi.fn(),
  failJobTerminal: vi.fn(), lock: vi.fn(),
}));
vi.mock("../service", () => io);
vi.mock("@/lib/db", () => ({
  prisma: { $transaction: (write: (tx: unknown) => unknown) => write({ $queryRaw: io.lock }) },
}));

const queue = { workerId: "test-worker", type: "test.lifecycle", leaseMs: 30_000, intervalMs: 1_000 };
const job = { id: "work", type: queue.type, attempts: 2, maxAttempts: 3 };
const claim = { id: job.id, workerId: queue.workerId, attempts: job.attempts };
const updated = { count: 1 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  io.claimNextJob.mockResolvedValueOnce(job).mockResolvedValue(null);
  io.heartbeatJob.mockResolvedValue(updated);
  io.completeJob.mockResolvedValue(updated);
  io.failJob.mockResolvedValue(updated);
});
afterEach(() => { vi.useRealTimers(); });

it("aborts in-flight work on lease loss even when it returns a result", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  io.heartbeatJob.mockResolvedValueOnce(updated).mockResolvedValue({ count: 0 });
  const worker = defineJob({
    ...queue,
    async run({ signal }) {
      started.resolve(signal);
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { result: "stale" };
    },
  });
  const attempt = worker.runNext();
  const signal = await started.promise;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(signal.reason).toBeInstanceOf(LeaseLostError);
  expect(await attempt).toBe(true);
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.failJob).not.toHaveBeenCalled();
});

it("prevents a worker from swallowing a failed progress renewal", async () => {
  io.heartbeatJob.mockResolvedValueOnce(updated).mockRejectedValueOnce(new Error("disconnected"));
  const worker = defineJob({
    ...queue,
    async run({ reportProgress, signal }) {
      await expect(reportProgress("dispatching")).rejects.toBeInstanceOf(LeaseLostError);
      expect(signal.aborted).toBe(true);
      return { result: "late" };
    },
  });
  expect(await worker.runOnce()).toBeUndefined();
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.failJob).not.toHaveBeenCalled();
});

it("skips the checkpoint and settlement if the transaction cannot lock this attempt", async () => {
  io.lock.mockResolvedValue([]);
  const write = vi.fn();
  const worker = defineJob({
    ...queue,
    async run({ checkpoint }) {
      await checkpoint(write);
      return { result: "saved" };
    },
  });
  await worker.runNext();
  expect(io.lock).toHaveBeenCalledWith(expect.anything(), job.id, queue.workerId, job.attempts, expect.anything());
  expect(write).not.toHaveBeenCalled();
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.failJob).not.toHaveBeenCalled();
});

it("keeps renewing during grace, then aborts without waiting on a stalled handoff", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const handoff = vi.fn(() => new Promise<void>(() => {}));
  const worker = defineJob({
    ...queue, onHandoff: handoff,
    async run({ signal }) {
      started.resolve(signal);
      await finish.promise;
      return { result: "late" };
    },
  });
  const attempt = worker.runNext();
  const signal = await started.promise;
  const drain = worker.drain(12_000);
  expect(await worker.runNext()).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(signal.aborted).toBe(false);
  expect(io.heartbeatJob).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await drain).toBe(false);
  expect(signal.aborted).toBe(true);
  expect(handoff).toHaveBeenCalledExactlyOnceWith(claim);
  finish.resolve();
  await attempt;
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.failJob).not.toHaveBeenCalled();
});

it("does not dispatch a claim returned after the shutdown deadline", async () => {
  const delayed = Promise.withResolvers<typeof job>();
  io.claimNextJob.mockReset().mockReturnValue(delayed.promise);
  const run = vi.fn();
  const worker = defineJob({ ...queue, run });
  const attempt = worker.runNext();
  const drain = worker.drain(50);
  await vi.advanceTimersByTimeAsync(50);
  expect(await drain).toBe(false);
  delayed.resolve(job);
  await attempt;
  expect(run).not.toHaveBeenCalled();
  expect(io.heartbeatJob).not.toHaveBeenCalled();
  expect(io.failJob).not.toHaveBeenCalled();
});

it("does not let a stopped poll resume intake or release its successor's guard", async () => {
  const old = Promise.withResolvers<void>();
  const current = Promise.withResolvers<void>();
  const beforePoll = vi.fn(async () => {}).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const worker = defineJob({ ...queue, delayFirstTick: true, beforePoll, async run() { return { result: true }; } });
  try {
    const first = worker.runNext();
    worker.stop();
    await worker.startWorker();
    const second = worker.runNext();
    old.resolve();
    expect(await first).toBe(false);
    expect(await worker.runNext()).toBe(false);
    expect(beforePoll).toHaveBeenCalledTimes(2);
    expect(io.claimNextJob).not.toHaveBeenCalled();
    current.resolve();
    expect(await second).toBe(true);
  } finally {
    old.resolve();
    current.resolve();
    worker.stop();
  }
});

it("a hung callback past its drain deadline occupies no slot in a restarted worker", async () => {
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  io.claimNextJob.mockResolvedValueOnce({ ...job, id: "new" });
  const worker = defineJob({
    ...queue, delayFirstTick: true,
    async run({ job: row }) {
      if (row.id === job.id) {
        entered.resolve();
        await late.promise;
      }
      return { result: row.id };
    },
  });
  const first = worker.runOnce();
  try {
    await entered.promise;
    const drain = worker.drain(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await drain).toBe(false);
    await worker.startWorker();
    expect(await worker.runOnce()).toBe("new");
    const nextDrain = worker.drain(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await nextDrain).toBe(true);
  } finally {
    late.resolve();
    await first;
    worker.stop();
  }
  expect(io.completeJob).toHaveBeenCalledExactlyOnceWith("new", queue.workerId, "new", job.attempts);
});

it("hands off only the draining generation if another poll has already started", async () => {
  const old = Promise.withResolvers<void>();
  const current = Promise.withResolvers<void>();
  const handoff = vi.fn(async () => {});
  io.claimNextJob.mockResolvedValueOnce({ ...job, id: "new" });
  const worker = defineJob({
    ...queue, concurrency: 2, delayFirstTick: true, onHandoff: handoff,
    async run({ job: row }) {
      await (row.id === job.id ? old : current).promise;
      return { result: row.id };
    },
  });
  const first = worker.runOnce();
  const drain = worker.drain(100);
  await worker.startWorker();
  const second = worker.runOnce();
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(await drain).toBe(false);
    expect(handoff).toHaveBeenCalledExactlyOnceWith(claim);
    current.resolve();
    expect(await second).toBe("new");
  } finally {
    old.resolve();
    current.resolve();
    await Promise.all([first, second]);
    worker.stop();
  }
});

it("propagates an interrupted settlement without a competing failure or post-commit effects", async () => {
  const interrupted = new Error("commit response lost");
  io.completeJob.mockRejectedValueOnce(interrupted);
  const afterComplete = vi.fn();
  const afterSettled = vi.fn();
  const onError = vi.fn();
  const worker = defineJob({
    ...queue, afterSettled, onError,
    async run() { return { result: "done", afterComplete }; },
  });
  await expect(worker.runNext()).rejects.toBe(interrupted);
  expect(onError).not.toHaveBeenCalled();
  expect(io.failJob).not.toHaveBeenCalled();
  expect(afterComplete).not.toHaveBeenCalled();
  expect(afterSettled).not.toHaveBeenCalled();
});

it.each([0, 1])("requires confirmation before a custom settlement callback (count %i)", async count => {
  const afterCommit = vi.fn();
  const settle = vi.fn(async () => ({ count }));
  const worker = defineJob({ ...queue, async run() { return { settle, afterCommit }; } });
  await worker.runNext();
  expect(settle).toHaveBeenCalledOnce();
  expect(afterCommit).toHaveBeenCalledTimes(count);
  expect(io.completeJob).not.toHaveBeenCalled();
  expect(io.failJob).not.toHaveBeenCalled();
});

it("binds retry and completion to their own attempts when the same process reclaims the row", async () => {
  io.claimNextJob.mockResolvedValueOnce({ ...job, attempts: 3 });
  const afterFailure = vi.fn();
  const worker = defineJob({
    ...queue, retryAfterMs: 5_000, afterFailure,
    async run({ claim }) {
      if (claim.attempts === 2) throw new Error("temporary");
      return { result: "done" };
    },
  });
  expect(await worker.runOnce()).toBeUndefined();
  expect(io.failJob).toHaveBeenCalledExactlyOnceWith(job.id, queue.workerId, "temporary", { attempts: 2, retryAfterMs: 5_000 });
  expect(afterFailure).toHaveBeenCalledOnce();
  expect(await worker.runOnce()).toBe("done");
  expect(io.completeJob).toHaveBeenCalledExactlyOnceWith(job.id, queue.workerId, "done", 3);
});
