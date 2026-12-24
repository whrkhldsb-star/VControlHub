import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineJob } from "@/lib/job/runner";
import { jobClaimsAllowed } from "@/lib/job/drain";
import { runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { startSyncScheduleWorker, stopSyncScheduleWorkerForTests } from "@/lib/sync/sync-schedule-worker";
import { startCommandMaintenanceWorker, stopCommandMaintenanceWorkerForTests } from "@/lib/command/worker";
import { startJobMaintenanceWorker, stopJobMaintenanceWorkerForTests } from "../maintenance-worker";

/**
 * The startup orchestrator decides whether to start
 * workers in the current process and registers a SIGTERM/SIGINT
 * handler for graceful shutdown. These tests cover:
 *   - skip when VITEST=true / NODE_ENV=test / VCONTROLHUB_WORKERS_DISABLED=true
 *   - register the complete worker fleet in prod
 *   - idempotent: second call is a no-op
 *   - SIGTERM triggers stopAllWorkers
 *   - failed workers are surfaced in the return value
 */
const {
  startAllWorkersMock,
  stopAllWorkersMock,
  drainCommands,
  startRuntimeHeartbeatMock,
  stopRuntimeHeartbeatMock,
  mockCreateLogger,
} = vi.hoisted(() => ({
  startAllWorkersMock: vi.fn(),
  stopAllWorkersMock: vi.fn(),
  drainCommands: vi.fn(async () => {}),
  startRuntimeHeartbeatMock: vi.fn(),
  stopRuntimeHeartbeatMock: vi.fn(),
  mockCreateLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  })),
}));

vi.mock("../worker-registry", () => ({
  startAllWorkers: startAllWorkersMock,
  stopAllWorkers: stopAllWorkersMock,
}));
vi.mock("@/lib/command/execution-worker", () => ({ drainCommandExecutionWorker: drainCommands }));
const queue = vi.hoisted(() => ({
  claimNextJob: vi.fn(), heartbeatJob: vi.fn(), completeJob: vi.fn(), failJob: vi.fn(),
}));
vi.mock("@/lib/job/service", () => queue);
const sync = vi.hoisted(() => ({
  scan: vi.fn(), cleanup: vi.fn(), lock: vi.fn(), execute: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: { syncJob: { findMany: sync.scan } } }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: sync.lock }));
vi.mock("@/lib/sync/service-runtime", () => ({
  reclaimStaleRunningSyncJobs: sync.cleanup, executeSyncJob: sync.execute,
}));
const maintenance = vi.hoisted(() => ({
  approved: vi.fn(), stale: vi.fn(), outcomes: vi.fn(), orphans: vi.fn(), reveals: vi.fn(),
}));
vi.mock("@/lib/settings/runtime", () => ({ getRuntimeSettingNumber: async () => 60_000 }));
vi.mock("@/lib/command/service", () => ({
  recoverQueuedApprovedCommandRequests: maintenance.approved,
  recoverStaleRunningCommandRequests: maintenance.stale,
}));
vi.mock("@/lib/command/outcome-hooks", () => ({ recoverCommandOutcomes: maintenance.outcomes }));
vi.mock("@/lib/job/orphan-pending", () => ({ cancelOrphanPendingJobs: maintenance.orphans }));
vi.mock("@/lib/quick-service/install-reveal", () => ({ pruneInstallReveals: maintenance.reveals }));

vi.mock("@/lib/logging", () => ({
  createLogger: mockCreateLogger,
}));

vi.mock("@/lib/workers/runtime-heartbeat", () => ({
  startWorkerRuntimeHeartbeat: startRuntimeHeartbeatMock,
  stopWorkerRuntimeHeartbeat: stopRuntimeHeartbeatMock,
}));

import {
  _resetWorkerLifecycleForTests,
  startWorkerLifecycle,
  stopWorkerLifecycle,
} from "../worker-startup";

// `process.env.NODE_ENV` is typed readonly; runtime mutation is fine
// for tests. Helper casts avoid `ts-expect-error` noise without
// disabling the linter for the file.
function setEnv(key: string, value: string | undefined): void {
  const env = process.env as unknown as Record<string, string | undefined>;
  if (value === undefined) delete env[key];
  else env[key] = value;
}

const ALL_STARTED = [
  "alert-evaluation",
  "backup",
  "command-execution",
  "command-maintenance",
  "download-execution",
  "quick-service",
  "scheduled-task",
  "sftp-sync",
] as const;

beforeEach(() => {
  _resetWorkerLifecycleForTests();
  for (const mock of Object.values(maintenance)) mock.mockReset();
  for (const mock of Object.values(sync)) mock.mockReset();
  startAllWorkersMock.mockReset();
  stopAllWorkersMock.mockReset();
  drainCommands.mockReset();
  queue.claimNextJob.mockReset().mockResolvedValue({ id: "held", attempts: 2 });
  queue.heartbeatJob.mockReset().mockResolvedValue({ count: 1 });
  queue.completeJob.mockReset().mockResolvedValue({ count: 1 });
  queue.failJob.mockReset();
  startRuntimeHeartbeatMock.mockReset().mockResolvedValue(undefined);
  stopRuntimeHeartbeatMock.mockReset().mockResolvedValue(undefined);
  startAllWorkersMock.mockResolvedValue({
    started: ALL_STARTED,
    failed: [],
  });
  mockCreateLogger.mockClear();
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
  // Default to a "production-like" environment for the test; individual
  // tests override to exercise the skip branches.
  setEnv("VITEST", undefined);
  setEnv("NODE_ENV", "production");
  setEnv("VCONTROLHUB_WORKERS_DISABLED", undefined);
});

afterEach(() => {
  vi.useRealTimers();
  _resetWorkerLifecycleForTests();
  setEnv("VITEST", undefined);
  setEnv("NODE_ENV", undefined);
  setEnv("VCONTROLHUB_WORKERS_DISABLED", undefined);
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
});

describe("startWorkerLifecycle", () => {
  it("skips startup when VITEST=true", async () => {
    setEnv("VITEST", "true");
    const result = await startWorkerLifecycle();
    expect(result).toMatchObject({ skipped: true, reason: "test" });
    expect(startAllWorkersMock).not.toHaveBeenCalled();
  });

  it("skips startup when NODE_ENV=test", async () => {
    setEnv("NODE_ENV", "test");
    const result = await startWorkerLifecycle();
    expect(result).toMatchObject({ skipped: true, reason: "test" });
    expect(startAllWorkersMock).not.toHaveBeenCalled();
  });

  it("skips startup when VCONTROLHUB_WORKERS_DISABLED=true", async () => {
    setEnv("VCONTROLHUB_WORKERS_DISABLED", "true");
    const result = await startWorkerLifecycle();
    expect(result).toMatchObject({ skipped: true, reason: "disabled" });
    expect(startAllWorkersMock).not.toHaveBeenCalled();
  });

  it("starts every worker when not in test/disabled mode", async () => {
    const result = await startWorkerLifecycle();
    expect(result.skipped).toBe(false);
    expect(startAllWorkersMock).toHaveBeenCalledTimes(1);
    expect(startRuntimeHeartbeatMock).toHaveBeenCalledTimes(1);
    expect(result.failed).toEqual([]);
  });

  it("is idempotent — second call returns already-started without re-running", async () => {
    const first = await startWorkerLifecycle();
    const second = await startWorkerLifecycle();
    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(true);
    expect(second.reason).toBe("already-started");
    expect(startAllWorkersMock).toHaveBeenCalledTimes(1);
  });

  it("fails fast and rolls back when any worker cannot start", async () => {
    startAllWorkersMock.mockResolvedValueOnce({
      started: ["alert-evaluation"],
      failed: [{ id: "backup", error: "disk full" }],
    });

    await expect(startWorkerLifecycle()).rejects.toThrow("backup");
    expect(stopAllWorkersMock).toHaveBeenCalledTimes(1);
    expect(startRuntimeHeartbeatMock).not.toHaveBeenCalled();
  });

  it("fails startup when runtime monitoring cannot be registered", async () => {
    startRuntimeHeartbeatMock.mockRejectedValueOnce(new Error("database unavailable"));

    await expect(startWorkerLifecycle()).rejects.toThrow("database unavailable");
    expect(stopAllWorkersMock).toHaveBeenCalledTimes(1);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledTimes(1);
  });
});

describe("stopWorkerLifecycle", () => {
  // A job keeps its state under its type, and one that missed the deadline stays marked as running: a type per test.
  let jobs = 0;
  const options = { type: "", workerId: "test-worker", intervalMs: 1_000, leaseMs: 30_000 };
  beforeEach(() => { options.type = `test.drain.${jobs += 1}`; });

  it.each(["scan", "cleanup"])("drains an outstanding sync %s before closing the runtime", async held => {
    vi.useFakeTimers();
    const scan = Promise.withResolvers<unknown[]>();
    const cleanup = Promise.withResolvers<string[]>();
    sync.scan.mockReturnValueOnce(scan.promise);
    sync.cleanup.mockReturnValueOnce(cleanup.promise);
    stopAllWorkersMock.mockImplementationOnce(stopSyncScheduleWorkerForTests);
    await startWorkerLifecycle();
    await startSyncScheduleWorker();
    const stopping = stopWorkerLifecycle();
    const due = { id: "due", status: "IDLE", schedule: "every:15m", lastSyncAt: null };
    if (held === "scan") cleanup.resolve([]);
    else scan.resolve([due]);
    await vi.advanceTimersByTimeAsync(1_000);
    try {
      expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    } finally {
      scan.resolve([due]);
      cleanup.resolve([]);
      await stopping;
    }
    expect(sync.lock).not.toHaveBeenCalled();
    expect(sync.execute).not.toHaveBeenCalled();
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["command", "job"])("drains %s maintenance without starting another step", async held => {
    vi.useFakeTimers();
    const commands = Promise.withResolvers<{ recovered: number }>();
    const orphans = Promise.withResolvers<void>();
    maintenance.approved.mockResolvedValueOnce({ enqueued: 0 });
    maintenance.stale.mockReturnValueOnce(commands.promise);
    maintenance.orphans.mockReturnValueOnce(orphans.promise);
    stopAllWorkersMock.mockImplementationOnce(() => {
      stopCommandMaintenanceWorkerForTests();
      stopJobMaintenanceWorkerForTests();
    });
    await startWorkerLifecycle();
    await Promise.all([startCommandMaintenanceWorker(), startJobMaintenanceWorker()]);
    expect(maintenance.stale).toHaveBeenCalledOnce();
    expect(maintenance.orphans).toHaveBeenCalledOnce();
    const stopping = stopWorkerLifecycle();
    try {
      if (held === "command") orphans.resolve();
      else commands.resolve({ recovered: 0 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    } finally {
      orphans.resolve();
      commands.resolve({ recovered: 0 });
      await stopping;
    }
    expect(maintenance.reveals).not.toHaveBeenCalled();
    expect(maintenance.outcomes).not.toHaveBeenCalled();
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
  });

  it("bounds a hung reconciliation at eight seconds and keeps its old tick closed after restart", async () => {
    vi.useFakeTimers();
    const old = Promise.withResolvers<{ enqueued: number }>();
    const next = Promise.withResolvers<{ enqueued: number }>();
    maintenance.approved.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    maintenance.stale.mockResolvedValue({ recovered: 0 });
    stopAllWorkersMock.mockImplementation(stopCommandMaintenanceWorkerForTests);
    await startWorkerLifecycle();
    await startCommandMaintenanceWorker();
    const stopping = stopWorkerLifecycle();
    await vi.advanceTimersByTimeAsync(7_999);
    try {
      expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      await startWorkerLifecycle();
      const state = await startCommandMaintenanceWorker();
      old.resolve({ enqueued: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(maintenance.stale).not.toHaveBeenCalled();
      expect(state.running).toBe(true);
      next.resolve({ enqueued: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(maintenance.stale).toHaveBeenCalledOnce();
    } finally {
      old.resolve({ enqueued: 0 });
      next.resolve({ enqueued: 0 });
      await stopWorkerLifecycle();
    }
  });

  it("closes intake immediately, renews through the drain and waits for confirmed cleanup", async () => {
    vi.useFakeTimers();
    const running = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const worker = defineJob({
      ...options,
      async run() {
        await running.promise;
        return { result: { ok: true }, afterComplete: () => cleanup.promise };
      },
    });
    await startWorkerLifecycle();
    const work = worker.runOnce();
    await vi.advanceTimersByTimeAsync(9_500);
    const stopping = stopWorkerLifecycle();
    expect(jobClaimsAllowed()).toBe(false);
    const other = defineJob({ ...options, type: "test.other", run: vi.fn() });
    await other.runOnce();
    expect(queue.claimNextJob).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(queue.heartbeatJob).toHaveBeenCalledTimes(2);
    running.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.completeJob).toHaveBeenCalledWith("held", "test-worker", { ok: true }, 2);
    expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    cleanup.resolve();
    await Promise.all([work, stopping]);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await startWorkerLifecycle();
    expect(jobClaimsAllowed()).toBe(true);
  });

  it("includes a claim still waiting on the database when polling stops", async () => {
    const claim = Promise.withResolvers<{ id: string; attempts: number }>();
    queue.claimNextJob.mockReturnValueOnce(claim.promise);
    const worker = defineJob({ ...options, run: async () => ({ result: { saved: true } }) });
    await startWorkerLifecycle();
    const tick = worker.runOnce();
    const stopping = stopWorkerLifecycle();
    expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    claim.resolve({ id: "already-claimed", attempts: 3 });
    await Promise.all([tick, stopping]);
    expect(queue.completeJob).toHaveBeenCalledBefore(stopRuntimeHeartbeatMock);
  });

  it("drains work using the shared heartbeat even outside a migrated worker", async () => {
    const running = Promise.withResolvers<void>();
    await startWorkerLifecycle();
    const task = runWithLeaseHeartbeat({
      jobId: "other", leaseMs: 30_000, heartbeat: queue.heartbeatJob, run: () => running.promise,
    });
    const stopping = stopWorkerLifecycle();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    running.resolve();
    await Promise.all([task, stopping]);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
  });

  it("shares one deadline with a hung command drain and fences a late result", async () => {
    vi.useFakeTimers();
    const running = Promise.withResolvers<void>();
    let signal!: AbortSignal;
    const worker = defineJob({
      ...options,
      async run(context) {
        signal = context.signal;
        await running.promise;
        return { result: { late: true } };
      },
    });
    drainCommands.mockReturnValueOnce(new Promise(() => {}));
    await startWorkerLifecycle();
    const task = worker.runOnce();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = stopWorkerLifecycle();
    await vi.advanceTimersByTimeAsync(7_999);
    expect(signal.aborted).toBe(false);
    expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(signal.aborted).toBe(true);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
    running.resolve();
    await task;
    expect(queue.completeJob).not.toHaveBeenCalled();
    expect(queue.failJob).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops a partial fleet synchronously on external abort during staggered startup", async () => {
    const registration = Promise.withResolvers<{ started: string[]; failed: [] }>();
    startAllWorkersMock.mockReturnValueOnce(registration.promise);
    const shutdown = new AbortController();
    const starting = startWorkerLifecycle(shutdown.signal);
    shutdown.abort();
    expect(stopAllWorkersMock).toHaveBeenCalledOnce();
    expect(startAllWorkersMock.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(jobClaimsAllowed()).toBe(false);
    await starting;
    const stopped = stopWorkerLifecycle();
    expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    registration.resolve({ started: ["backup"], failed: [] });
    await stopped;
    expect(startRuntimeHeartbeatMock).not.toHaveBeenCalled();
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
  });

  it("waits for late runtime registration and rolls it back exactly once", async () => {
    const registration = Promise.withResolvers<void>();
    startRuntimeHeartbeatMock.mockReturnValueOnce(registration.promise);
    const starting = startWorkerLifecycle();
    await vi.waitFor(() => expect(startRuntimeHeartbeatMock).toHaveBeenCalledOnce());
    const stopping = stopWorkerLifecycle();
    expect(stopRuntimeHeartbeatMock).not.toHaveBeenCalled();
    registration.resolve();
    await Promise.all([starting, stopping]);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
    expect((await startWorkerLifecycle()).skipped).toBe(false);
  });

  it("stops workers and records the stopped runtime", async () => {
    await startWorkerLifecycle();
    await stopWorkerLifecycle();
    expect(stopAllWorkersMock).toHaveBeenCalledTimes(1);
    expect(drainCommands).toHaveBeenCalledOnce();
    expect(drainCommands).toHaveBeenCalledAfter(stopAllWorkersMock);
    expect(drainCommands).toHaveBeenCalledBefore(stopRuntimeHeartbeatMock);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledTimes(1);
  });

  it("returns control to connection teardown when the stopped-runtime write hangs", async () => {
    vi.useFakeTimers();
    await startWorkerLifecycle();
    stopRuntimeHeartbeatMock.mockReturnValueOnce(new Promise(() => {}));
    const stopping = stopWorkerLifecycle();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces concurrent shutdown callers into one stop operation", async () => {
    let releaseHeartbeat!: () => void;
    stopRuntimeHeartbeatMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseHeartbeat = resolve;
    }));
    await startWorkerLifecycle();

    const first = stopWorkerLifecycle();
    const second = stopWorkerLifecycle();
    expect(second).toBe(first);
    expect(stopAllWorkersMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(stopRuntimeHeartbeatMock).toHaveBeenCalledTimes(1));
    releaseHeartbeat();
    await Promise.all([first, second]);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledTimes(1);
  });

  it("does nothing after the lifecycle has already stopped", async () => {
    await startWorkerLifecycle();
    await stopWorkerLifecycle();
    await stopWorkerLifecycle();
    expect(stopAllWorkersMock).toHaveBeenCalledTimes(1);
    expect(stopRuntimeHeartbeatMock).toHaveBeenCalledTimes(1);
  });
});

describe("SIGTERM handler", () => {
  it("invokes stopAllWorkers when SIGTERM is received", async () => {
    await startWorkerLifecycle();
    expect(stopAllWorkersMock).not.toHaveBeenCalled();
    process.emit("SIGTERM");
    // Yield to let the once-handler fire.
    await vi.waitFor(() => expect(stopRuntimeHeartbeatMock).toHaveBeenCalledTimes(1));
    expect(stopAllWorkersMock).toHaveBeenCalledTimes(1);
  });

  it("registers handler only once across consecutive start calls", async () => {
    await startWorkerLifecycle();
    // Without a reset, a second call should be a no-op for handler
    // installation (state.installed === true) and thus stopAllWorkers
    // fires exactly once on SIGTERM.
    await startWorkerLifecycle();
    process.emit("SIGTERM");
    await Promise.resolve();
    expect(stopAllWorkersMock).toHaveBeenCalledTimes(1);
  });
});
