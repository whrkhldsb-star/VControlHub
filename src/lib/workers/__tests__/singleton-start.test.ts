import { afterEach, expect, it, vi } from "vitest";
import { createSingletonIntervalWorker } from "../singleton-interval-worker";

afterEach(() => vi.useRealTimers());

it.each(["tick", "onStarted"] as const)("rolls back a failed %s and admits a fresh start", async hook => {
  vi.useFakeTimers();
  const tick = vi.fn();
  const onStarted = vi.fn();
  const callbacks = { tick, onStarted };
  callbacks[hook].mockImplementationOnce(() => { throw new Error("startup interrupted"); });
  const worker = createSingletonIntervalWorker({
    globalKey: "__test_start_rollback", resolveIntervalMs: async () => 100, ...callbacks,
  });
  try {
    await expect(worker.start()).rejects.toThrow("startup interrupted");
    expect(worker.getState()).toMatchObject({ started: false, running: false, timer: null });
    expect(vi.getTimerCount()).toBe(0);
    expect((await worker.start()).alreadyStarted).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(tick).toHaveBeenCalledTimes(3);
  } finally { worker.stopForTests(); }
});

it("honors a synchronous stop in the first tick", async () => {
  vi.useFakeTimers();
  const onStarted = vi.fn();
  const worker = createSingletonIntervalWorker({
    globalKey: "__test_stop_in_start", resolveIntervalMs: () => 100, onStarted,
    tick: () => worker.stopForTests(),
  });
  try {
    await worker.start();
    expect(worker.getState()).toMatchObject({ started: false, timer: null });
    expect(onStarted).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { worker.stopForTests(); }
});

it("coalesces concurrent interval lookups and invalidates a pending start on stop", async () => {
  vi.useFakeTimers();
  let finish!: (ms: number) => void;
  const tick = vi.fn();
  const lookup = vi.fn(() => new Promise<number>(resolve => { finish = resolve; }));
  const worker = createSingletonIntervalWorker({ globalKey: "__test_coalesced_boot", tick, resolveIntervalMs: lookup });
  try {
    const first = worker.start();
    const second = worker.start();
    finish(100);
    expect((await Promise.all([first, second])).map(item => item.alreadyStarted)).toEqual([false, true]);
    expect(lookup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(tick.mock.calls.map(call => call[1])).toEqual(["startup", "interval"]);
    worker.stopForTests();
    const pending = worker.start();
    worker.stopForTests();
    finish(100);
    await pending;
    await vi.advanceTimersByTimeAsync(200);
    expect(worker.getState().started).toBe(false);
    expect(tick).toHaveBeenCalledTimes(2);
  } finally { worker.stopForTests(); }
});
