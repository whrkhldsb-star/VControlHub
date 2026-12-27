// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { failedJobPollTypes } from "@/lib/workers/poll-health";
import { drainJobWork } from "../drain";
import { poll } from "../poll";

const error = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ error }) }));

const options = { workerId: "test", type: "test.backoff", intervalMs: 1_000 };
const unavailable = new Error("database unavailable");

beforeEach(() => {
  vi.useFakeTimers();
  error.mockClear();
});
afterEach(() => vi.useRealTimers());

it("backs off failed automatic polls only, and resumes normal cadence after an idle success", async () => {
  const onTick = vi.fn(async () => {});
  const scheduled = vi.fn().mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(unavailable).mockResolvedValue(undefined);
  const worker = poll({ ...options, onTick }, async ({ reason }) => reason === "manual" ? "manual" : scheduled());
  try {
    await worker.startWorker();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(scheduled).toHaveBeenCalledTimes(2);
    expect(failedJobPollTypes()).not.toContain(options.type);
    expect(await worker.runOnce()).toBe("manual");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(scheduled).toHaveBeenCalledTimes(3);
    expect(failedJobPollTypes()).toContain(options.type);
    vi.setSystemTime(Date.now() - 30_000);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(scheduled).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(scheduled).toHaveBeenCalledTimes(5);
    expect(failedJobPollTypes()).not.toContain(options.type);
    expect(onTick).toHaveBeenCalledTimes(9);
    expect(error).toHaveBeenCalledTimes(3);
  } finally { worker.stop(); }
});

it("reports recovery at admission even when work continues and another timer shares the type", async () => {
  const held = Promise.withResolvers<void>();
  const claim = { id: "slow", attempts: 1, workerId: options.workerId };
  const healthy = poll({ ...options, globalKey: "__test_shared_job_type" }, async () => {});
  let unavailableNow = true;
  const worker = poll(options, async ({ track }) => {
    if (unavailableNow) throw unavailable;
    await track(claim, held.promise);
  });
  try {
    await worker.startWorker();
    await healthy.startWorker();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(failedJobPollTypes()).toContain(options.type);
    unavailableNow = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(failedJobPollTypes()).not.toContain(options.type);
  } finally {
    held.resolve();
    healthy.stop();
    worker.stop();
    await drainJobWork();
  }
});

it.each([
  { intervalMs: 10_000, at: [0, 10, 30, 70, 130, 190] },
  { intervalMs: 90_000, at: [0, 90, 180, 270, 360, 450] },
])("caps retries at a minute or the original interval ($intervalMs ms)", async ({ intervalMs, at }) => {
  const start = Date.now();
  const calls: number[] = [];
  const worker = poll(options, async () => {
    calls.push((Date.now() - start) / 1_000);
    throw unavailable;
  });
  try {
    await worker.startWorker({ intervalMs });
    await vi.advanceTimersByTimeAsync(at.at(-1)! * 1_000);
    expect(calls).toEqual(at);
  } finally { worker.stop(); }
});

it("ignores late successes from an older overlapping poll and resets the schedule on restart", async () => {
  const old = Promise.withResolvers<void>();
  const failing = vi.fn(async () => { throw unavailable; });
  const worker = poll({ ...options, concurrency: 2 }, async ({ claimed, reason }) => {
    if (reason === "startup") {
      claimed();
      return old.promise;
    }
    await failing();
  });
  try {
    await worker.startWorker();
    await vi.advanceTimersByTimeAsync(2_000);
    old.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(failing).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(failing).toHaveBeenCalledTimes(3);
    worker.stop();
    expect(failedJobPollTypes()).not.toContain(options.type);
    await worker.startWorker();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(failing).toHaveBeenCalledTimes(4);
  } finally {
    old.resolve();
    worker.stop();
  }
});

it("releases independent timer work even if the callback throws synchronously", async () => {
  const queued = vi.fn(async () => {});
  const worker = poll({ ...options, onTick() { throw unavailable; } }, queued);
  try {
    await worker.startWorker();
    expect(queued).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
    await drainJobWork();
  } finally { worker.stop(); }
});
