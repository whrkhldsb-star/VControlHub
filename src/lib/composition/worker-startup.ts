/**
 * Worker startup orchestrator — single entry point called from
 * `src/worker.ts` (production) or instrumentation (development) to start
 * every durable-job worker.
 *
 * The previous design had workers split between
 * `src/server.ts` (started all 8) and `src/instrumentation.ts`
 * (started only command workers, behind an env var). That meant a
 * future `next start` deployment (without the custom server) would
 * silently lose every non-command worker (download.execute,
 * scheduled-task.tick, etc.).
 *
 * This orchestrator centralizes startup behind one function call:
 *
 *     import { startWorkerLifecycle } from "@/lib/composition/worker-startup";
 *     await startWorkerLifecycle();
 *
 * Behavior:
 *   - Skips startup in test mode (VITEST === "true" OR NODE_ENV === "test").
 *   - Honors the kill switch (VCONTROLHUB_WORKERS_DISABLED === "true").
 *   - Registers a SIGTERM/SIGINT handler for graceful shutdown, but
 *     only once per process (idempotent for hot-reload safety).
 *   - Logs start success/failure via `@/lib/logging` so the journal
 *     matches the rest of the service.
 *
 * Note: the function is intentionally idempotent at the registry
 * level — calling it twice will short-circuit and not double-start
 * any worker.
 */
import { startAllWorkers, stopAllWorkers } from "./worker-registry";
import type { WorkerId } from "@/lib/workers/definitions";
import { createLogger } from "@/lib/logging";
import { config } from "@/lib/config/env";

const logger = createLogger("workers-lifecycle");

type LifecycleState = {
  installed: boolean;
  started: boolean;
  startedAt: string | null;
  startedWorkerIds: WorkerId[];
  failedWorkers: Array<{ id: WorkerId; error: string }>;
  shutdownHandlerInstalled: boolean;
};

type LifecycleGlobal = typeof globalThis & {
  __vcontrolhubWorkerLifecycle?: LifecycleState;
};

let startupController: AbortController | undefined;
let stopLifecyclePromise: Promise<void> | null = null;

function getLifecycleState(): LifecycleState {
  const g = globalThis as LifecycleGlobal;
  if (!g.__vcontrolhubWorkerLifecycle) {
    g.__vcontrolhubWorkerLifecycle = {
      installed: false,
      started: false,
      startedAt: null,
      startedWorkerIds: [],
      failedWorkers: [],
      shutdownHandlerInstalled: false,
    };
  }
  return g.__vcontrolhubWorkerLifecycle;
}

/**
 * Should worker startup be skipped for this process?
 *
 * - VITEST=true — vitest's happy-dom/jsdom sets this. Workers would
 *   interfere with the test process and they don't have a real
 *   postgres connection anyway.
 * - NODE_ENV=test — alternate convention used by some test runners.
 * - VCONTROLHUB_WORKERS_DISABLED=true — manual kill switch for
 *   emergency "stop all background work" without code changes.
 */
function shouldSkipStartup(): boolean {
  if (config.test.isVitest) return true;
  if (config.isTest) return true;
  if (config.worker.disabled) return true;
  return false;
}

function installShutdownHandler(): void {
  const state = getLifecycleState();
  if (state.shutdownHandlerInstalled) return;
  state.shutdownHandlerInstalled = true;

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("worker lifecycle shutdown signal received", { signal });
    try {
      await stopWorkerLifecycle();
    } catch (error) {
      logger.error("worker shutdown error", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Do NOT call process.exit — the Next.js process owns lifecycle
    // decisions. We just clear the timers so a future SIGKILL has
    // nothing to wait for.
  };

  process.once("SIGTERM", (signal) => void shutdown(signal));
  process.once("SIGINT", (signal) => void shutdown(signal));
}

/**
 * Start every worker. Idempotent — second call returns the same
 * snapshot without re-starting. Returns the lifecycle state for
 * the caller's logging / health-check consumption.
 */
export async function startWorkerLifecycle(signal?: AbortSignal): Promise<{
  started: WorkerId[];
  failed: Array<{ id: WorkerId; error: string }>;
  skipped: boolean;
  reason?: "test" | "disabled" | "already-started";
}> {
  const state = getLifecycleState();
  if (state.installed) {
    return {
      started: state.startedWorkerIds,
      failed: state.failedWorkers,
      skipped: true,
      reason: "already-started",
    };
  }
  state.installed = true;

  if (shouldSkipStartup()) {
    const reason: "test" | "disabled" = config.worker.disabled ? "disabled" : "test";
    logger.info("worker startup skipped", { reason });
    return { started: [], failed: [], skipped: true, reason };
  }

  if (!signal) installShutdownHandler();
  startupController = new AbortController();
  const active = signal ? AbortSignal.any([signal, startupController.signal]) : startupController.signal;

  const result = await startAllWorkers({
    logger: (msg, meta) => logger.info(msg, meta),
    // Most workers run an immediate DB-backed tick. A short stagger prevents
    // all initial ticks from competing for Prisma transactions during boot.
    betweenWorkerDelayMs: 200, signal: active,
  });
  if (active.aborted) return { ...result, skipped: false };
  if (result.failed.length > 0) {
    stopAllWorkers();
    state.installed = false;
    throw new Error(
      `Failed to start ${result.failed.length} worker(s): ${result.failed
        .map((failure) => failure.id)
        .join(", ")}`,
    );
  }

  const { startWorkerRuntimeHeartbeat, stopWorkerRuntimeHeartbeat } = await import(
    "@/lib/workers/runtime-heartbeat"
  );
  try {
    if (active.aborted) return { ...result, skipped: false };
    await startWorkerRuntimeHeartbeat(result);
    if (active.aborted) {
      await stopWorkerRuntimeHeartbeat();
      return { ...result, skipped: false };
    }
  } catch (error) {
    stopAllWorkers();
    await stopWorkerRuntimeHeartbeat().catch(() => undefined);
    state.installed = false;
    throw error;
  }

  state.started = true;
  state.startedAt = new Date().toISOString();
  state.startedWorkerIds = result.started;
  state.failedWorkers = result.failed;

  logger.info("worker lifecycle started", {
    startedCount: result.started.length,
    failedCount: result.failed.length,
  });
  if (result.failed.length > 0) {
    logger.warn("some workers failed to start", { failed: result.failed });
  }

  return { ...result, skipped: false };
}

/**
 * Manually trigger a shutdown (e.g. from a test). In production
 * SIGTERM/SIGINT drives this automatically.
 *
 * Clears the install gate so a subsequent `startWorkerLifecycle()` can
 * re-run `startAllWorkers` (tests / in-process restart). The process-level
 * SIGTERM/SIGINT handler remains installed once per process.
 */
export function stopWorkerLifecycle(): Promise<void> {
  startupController?.abort();
  if (stopLifecyclePromise) return stopLifecyclePromise;
  const state = getLifecycleState();
  if (!state.installed && !state.started) return Promise.resolve();

  stopLifecyclePromise = (async () => {
    stopAllWorkers();
    const { drainCommandExecutionWorker } = await import("@/lib/command/execution-worker");
    await drainCommandExecutionWorker();
    const { stopWorkerRuntimeHeartbeat } = await import("@/lib/workers/runtime-heartbeat");
    await stopWorkerRuntimeHeartbeat();
    state.installed = false;
    state.started = false;
    state.startedAt = null;
    state.startedWorkerIds = [];
    state.failedWorkers = [];
  })().finally(() => {
    stopLifecyclePromise = null;
  });
  return stopLifecyclePromise;
}

/**
 * Test-only: reset all lifecycle state. Production code never calls this.
 */
export function _resetWorkerLifecycleForTests(): void {
  const g = globalThis as LifecycleGlobal;
  delete g.__vcontrolhubWorkerLifecycle;
  stopLifecyclePromise = null;
}
