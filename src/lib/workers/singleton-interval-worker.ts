/**
 * One background worker that ticks on an interval, once per process. Its state lives on `globalThis` under the
 * worker's key, so a Next.js dev-mode module reload does not start a second interval. With a plain number the whole
 * start runs synchronously, so two racing starts cannot install two intervals; an async interval is awaited before
 * `started` latches, so a settings or database failure cannot leave the worker started without a timer.
 * `onStarted` fires only for the call that actually started it.
 */

export type SingletonIntervalWorkerState = {
  starting?: Promise<SingletonIntervalWorkerStartResult>;
  /** A stopped tick must stay closed even if the singleton starts again. */
  intake?: AbortController;
  started: boolean;
  running: boolean;
  timer: NodeJS.Timeout | null;
};

export type SingletonIntervalWorkerTickReason = "startup" | "interval";

export type SingletonIntervalWorkerTick = (
  state: SingletonIntervalWorkerState,
  reason: SingletonIntervalWorkerTickReason,
  intervalMs: number,
) => void;

export type SingletonIntervalWorkerStartResult = {
  state: SingletonIntervalWorkerState;
  /** True when a previous start had already started this worker (no-op call). */
  alreadyStarted: boolean;
};

export type SingletonIntervalWorker = {
  getState(): SingletonIntervalWorkerState;
  start(options?: { intervalMs?: number }): Promise<SingletonIntervalWorkerStartResult>;
  stopForTests(): void;
};

type SingletonWorkerGlobal = typeof globalThis & {
  [globalKey: string]: SingletonIntervalWorkerState | undefined;
};

/**
 * Get (lazily creating) the per-worker singleton state stored under
 * `globalKey` on globalThis. The key must be worker-unique and stable
 * (e.g. `__vcontrolhubTicketSlaWorker`).
 */
export function getSingletonIntervalWorkerState(globalKey: string): SingletonIntervalWorkerState {
  const globalState = globalThis as SingletonWorkerGlobal;
  globalState[globalKey] ??= { started: false, running: false, timer: null };
  return globalState[globalKey]!;
}

/**
 * Clear the singleton worker's timer and reset its state. The test-side
 * counterpart of `start()`; safe to call before `start()` or multiple times.
 */
export function stopSingletonIntervalWorkerForTests(globalKey: string): SingletonIntervalWorkerState {
  const state = getSingletonIntervalWorkerState(globalKey);
  state.intake?.abort();
  delete state.intake;
  if (state.timer) {
    clearInterval(state.timer);
  }
  delete state.starting;
  state.started = false;
  state.running = false;
  state.timer = null;
  return state;
}

/**
 * Build the start/stop/getState trio for one background worker.
 *
 * - `resolveIntervalMs` returns the tick interval in ms; it is only consulted
 *   when `start()` is not given an explicit `intervalMs`.
 * - `tick` receives the singleton state (for re-entrancy guards) and the
 *   reason ("startup" | "interval"). A synchronous startup error rolls back the timer.
 * - `onStarted` runs only on the call that transitions the worker to started
 *   (never on idempotent re-entry), with the effective interval.
 */
export function createSingletonIntervalWorker(config: {
  globalKey: string;
  resolveIntervalMs: () => number | Promise<number>;
  /** Wait one full interval before the first poll. */
  delayFirstTick?: boolean;
  tick: SingletonIntervalWorkerTick;
  onStarted?: (state: SingletonIntervalWorkerState, intervalMs: number) => void;
}): SingletonIntervalWorker {
  const getState = () => getSingletonIntervalWorkerState(config.globalKey);
  return {
    getState,
    start(options) {
      const state = getState();
      if (state.started) return Promise.resolve({ state, alreadyStarted: true });

      if (state.starting) return state.starting.then(() => ({ state, alreadyStarted: true }));

      const begin = (intervalMs: number) => {
        const timer = setInterval(() => {
          if (state.timer === timer) config.tick(state, "interval", intervalMs);
        }, intervalMs);
        state.timer = timer;
        state.started = true;
        try {
          timer.unref?.();
          if (!config.delayFirstTick) config.tick(state, "startup", intervalMs);
          // A startup callback can synchronously stop or replace this timer.
          if (state.timer === timer) config.onStarted?.(state, intervalMs);
          return state;
        } catch (error) {
          if (state.timer === timer) stopSingletonIntervalWorkerForTests(config.globalKey);
          throw error;
        }
      };

      const resolved: number | Promise<number> = options?.intervalMs ?? config.resolveIntervalMs();
      if (typeof resolved === "number") {
        return Promise.resolve({ state: begin(resolved), alreadyStarted: false });
      }
      const starting = resolved.then(intervalMs => {
        if (state.starting !== starting) return { state, alreadyStarted: true };
        return { state: begin(intervalMs), alreadyStarted: false };
      }).finally(() => {
        if (state.starting === starting) delete state.starting;
      });
      state.starting = starting;
      return starting;
    },
    stopForTests() {
      stopSingletonIntervalWorkerForTests(config.globalKey);
    },
  };
}
