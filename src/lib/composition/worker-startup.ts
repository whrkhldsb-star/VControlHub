/** Standalone worker and Next.js instrumentation share one process-wide lifecycle. */
import { drainCommandExecutionWorker } from "@/lib/command/execution-worker";
import { config } from "@/lib/config/env";
import { drainJobWork, expireJobWork, resumeJobClaims, stopJobClaims } from "@/lib/job/drain";
import { createLogger } from "@/lib/logging";
import { getWebDrainSignal, registerWebWorkerDrain } from "@/lib/runtime/web-drain";
import { startWorkerRuntimeHeartbeat, stopWorkerRuntimeHeartbeat } from "@/lib/workers/runtime-heartbeat";
import { startAllWorkers, stopAllWorkers } from "./worker-registry";

const logger = createLogger("workers-lifecycle");
// The standalone process exits at ten seconds. Reserve time for SSH and Prisma teardown.
const DRAIN_MS = 8_000;

type Fleet = Awaited<ReturnType<typeof startAllWorkers>>;
type StartupResult = Fleet & { skipped: boolean; reason?: "test" | "disabled" | "already-started" };
type LifecycleState = {
  installed: boolean;
  fleet: Fleet;
  controller?: AbortController;
  starting?: Promise<Fleet>;
  stopping?: Promise<void>;
  shutdownHandlerInstalled: boolean;
};

function getLifecycleState(): LifecycleState {
  const host = globalThis as typeof globalThis & { __vcontrolhubWorkerLifecycle?: LifecycleState };
  return host.__vcontrolhubWorkerLifecycle ??= {
    installed: false, fleet: { started: [], failed: [] }, shutdownHandlerInstalled: false,
  };
}

function requestShutdown() {
  void stopWorkerLifecycle().catch(error => logger.error("Worker shutdown failed", error));
}

function installShutdownHandler(state: LifecycleState) {
  if (state.shutdownHandlerInstalled) return;
  state.shutdownHandlerInstalled = true;
  registerWebWorkerDrain(stopWorkerLifecycle);
  process.once("SIGTERM", requestShutdown);
  process.once("SIGINT", requestShutdown);
}

async function startFleet(signal: AbortSignal) {
  const result = await startAllWorkers({
    logger: (msg, meta) => logger.info(msg, meta),
    // Stagger immediate DB-backed ticks to avoid exhausting Prisma's transaction pool.
    betweenWorkerDelayMs: 200, signal,
  });
  if (signal.aborted) return result;
  if (result.failed.length) {
    const ids = result.failed.map(failure => failure.id).join(", ");
    throw new Error(`Failed to start ${result.failed.length} worker(s): ${ids}`);
  }
  await startWorkerRuntimeHeartbeat(result, signal);
  return result;
}

export async function startWorkerLifecycle(signal?: AbortSignal): Promise<StartupResult> {
  const state = getLifecycleState();
  if (state.installed) return { ...state.fleet, skipped: true, reason: "already-started" };
  const reason = config.worker.startupSkipReason;
  if (reason) {
    logger.info("worker startup skipped", { reason });
    return { started: [], failed: [], skipped: true, reason };
  }
  if ((signal ?? getWebDrainSignal()).aborted) return { started: [], failed: [], skipped: false };

  state.installed = true;
  resumeJobClaims();
  const controller = new AbortController();
  state.controller = controller;
  if (signal) signal.addEventListener("abort", requestShutdown, { once: true });
  else installShutdownHandler(state);

  // The standalone caller awaits startup before closing resources. Release it on
  // cancellation even if a registry lookup is hung. The drain owns the pending start.
  const cancelled = Promise.withResolvers<Fleet>();
  controller.signal.addEventListener("abort", () => {
    signal?.removeEventListener("abort", requestShutdown);
    cancelled.resolve({ started: [], failed: [] });
  }, { once: true });
  state.starting = startFleet(controller.signal);
  try {
    const result = await Promise.race([state.starting, cancelled.promise]);
    if (!controller.signal.aborted) {
      state.fleet = result;
      logger.info("worker lifecycle started", { startedCount: result.started.length });
    }
    return { ...result, skipped: false };
  } catch (error) {
    await stopWorkerLifecycle();
    throw error;
  }
}

async function finishedWithin(work: Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function drainWorkers(starting?: Promise<Fleet>) {
  // Command handoff can write an event after its own timeout. Run every
  // drain concurrently so the fleet shares a single shutdown budget.
  const commands = drainCommandExecutionWorker(DRAIN_MS - 500)
    .catch(error => logger.error("Command drain failed", error));
  const drains = Promise.allSettled([starting, commands, drainJobWork()]);
  if (!await finishedWithin(drains, DRAIN_MS)) {
    logger.warn("Worker drain deadline reached");
    expireJobWork();
  }
  // A stalled database must still leave time for the caller to close SSH and Prisma.
  if (!await finishedWithin(stopWorkerRuntimeHeartbeat(), 1_000)) {
    logger.warn("Worker runtime shutdown write timed out");
  }
}

/** Stop intake synchronously, then let active attempts settle before the caller closes connections. */
export function stopWorkerLifecycle(): Promise<void> {
  const state = getLifecycleState();
  if (state.stopping) return state.stopping;
  if (!state.installed) return Promise.resolve();

  stopJobClaims();
  state.controller?.abort();
  stopAllWorkers();
  state.stopping = drainWorkers(state.starting).finally(() => {
    state.installed = false;
    state.fleet = { started: [], failed: [] };
    delete state.controller;
    delete state.starting;
    delete state.stopping;
  });
  return state.stopping;
}

export function _resetWorkerLifecycleForTests(): void {
  const host = globalThis as typeof globalThis & { __vcontrolhubWorkerLifecycle?: LifecycleState };
  delete host.__vcontrolhubWorkerLifecycle;
  resumeJobClaims();
}
