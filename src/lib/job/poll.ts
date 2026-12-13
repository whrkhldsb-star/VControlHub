import { createLogger } from "@/lib/logging";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";
import { beginJobWork, jobClaimsAllowed } from "./drain";

const logger = createLogger("job-poll");

export type PollOptions = {
  type: string;
  workerId: string;
  /** A resolver reads a runtime setting at start; it is awaited before the worker counts as started. */
  intervalMs: number | (() => Promise<number>);
  delayFirstTick?: boolean;
  globalKey?: string;
  concurrency?: number;
  drainOnTick?: boolean;
  onStarted?: (intervalMs: number) => void;
  onBusy?: (reason: string) => void;
  /** Independent timer work, including when all execution slots are occupied. */
  onTick?: () => Promise<void>;
};

type PollContext = {
  deadline: AbortSignal;
  reason: string;
  drain: boolean;
  claimed: () => void;
};

export function poll<T>(options: PollOptions, tick: (context: PollContext) => Promise<T | undefined>) {
  const concurrency = options.concurrency ?? 1;
  let active = 0;
  const worker = createSingletonIntervalWorker({
    globalKey: options.globalKey ?? `__vcontrolhubJob:${options.workerId}:${options.type}`,
    resolveIntervalMs: typeof options.intervalMs === "number" ? () => options.intervalMs as number : options.intervalMs,
    delayFirstTick: options.delayFirstTick,
    onStarted: (_, intervalMs) => options.onStarted?.(intervalMs),
    tick(_, reason) {
      if (!jobClaimsAllowed()) return;
      if (options.onTick) {
        const work = beginJobWork();
        void options.onTick().catch(reportError).finally(work.finish);
      }
      void runOnce(reason, options.drainOnTick).catch(reportError);
    },
  });

  function reportError(error: unknown) {
    logger.error("Job poll failed", error, { type: options.type });
  }

  async function runOnce(reason = "manual", drain = false) {
    if (!jobClaimsAllowed()) return;
    const state = worker.getState();
    if (state.running) {
      options.onBusy?.(reason);
      return;
    }
    if (active >= concurrency) return;
    state.running = true;
    active++;
    // Concurrent consumers serialize only claim acquisition. An earlier attempt
    // must never release the guard of a later, still pending claim.
    let ownsGuard = true;
    const claimed = () => {
      if (concurrency === 1 || drain) return;
      ownsGuard = false;
      state.running = false;
    };
    const work = beginJobWork();
    try {
      return await tick({ deadline: work.deadline, reason, drain, claimed });
    } finally {
      active--;
      if (ownsGuard && !work.deadline.aborted) state.running = false;
      work.finish();
    }
  }

  return {
    runOnce,
    start() {
      // A numeric interval installs the timer synchronously, including on repeat starts.
      void worker.start();
      return worker.getState().timer!;
    },
    startWorker: worker.start,
    stop: worker.stopForTests,
  };
}
