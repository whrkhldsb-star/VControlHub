import { createLogger } from "@/lib/logging";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";
import { beginJobWork, jobClaimsAllowed } from "./drain";
import type { Claim } from "./claim-context";

const logger = createLogger("job-poll");

export type PollOptions = {
  type: string;
  workerId: string;
  /** A resolver reads a runtime setting at start; it is awaited before the worker counts as started. */
  intervalMs: number | (() => number | Promise<number>);
  delayFirstTick?: boolean;
  globalKey?: string;
  concurrency?: number | (() => number);
  /** Admit a batch up to the free slots, with serialized claims across ticks. */
  fillSlots?: boolean;
  onHandoff?: (claim: Claim) => Promise<unknown>;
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
  capacity: number;
  canClaim: () => boolean;
  claimed: () => void;
  track: <T>(claim: Claim, attempt: Promise<T>) => Promise<T>;
};

export function poll<T>(options: PollOptions, tick: (context: PollContext) => Promise<T | undefined>) {
  const pending = new Set<Promise<void>>();
  let stopping = false;
  let shutdown = new AbortController();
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

  async function runOnce(reason = "manual", drain = false, limit?: number) {
    if (stopping || !jobClaimsAllowed()) return;
    const state = worker.getState() as ReturnType<typeof worker.getState> & { activeClaims?: Set<Claim> };
    if (state.running) {
      options.onBusy?.(reason);
      return;
    }
    // Share occupied slots across timer ticks and dev module reloads.
    const active = state.activeClaims ??= new Set<Claim>();
    const configured = typeof options.concurrency === "function" ? options.concurrency() : options.concurrency;
    const requested = limit ?? configured ?? 1;
    const concurrency = Number.isFinite(requested) ? Math.max(1, Math.trunc(requested)) : 1;
    const capacity = concurrency - active.size;
    if (capacity <= 0) return;
    state.running = true;
    const work = beginJobWork();
    const deadline = AbortSignal.any([work.deadline, shutdown.signal]);
    const finished = Promise.withResolvers<void>();
    pending.add(finished.promise);
    let ownsGuard = true;
    try {
      return await tick({
        deadline, reason, drain, capacity,
        canClaim: () => !stopping && jobClaimsAllowed() && !deadline.aborted,
        claimed() {
          if (concurrency === 1 || drain || deadline.aborted) return;
          ownsGuard = false;
          state.running = false;
        },
        track(claim, attempt) {
          active.add(claim);
          return attempt.finally(() => active.delete(claim));
        },
      });
    } finally {
      if (ownsGuard && !deadline.aborted) state.running = false;
      pending.delete(finished.promise);
      finished.resolve();
      work.finish();
    }
  }

  function startWorker(overrides?: { intervalMs?: number }) {
    stopping = false;
    if (shutdown.signal.aborted) shutdown = new AbortController();
    return worker.start(overrides);
  }

  async function drain(timeoutMs: number) {
    stopping = true;
    worker.stopForTests();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = await Promise.race([
        Promise.all(pending).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
      if (!drained) {
        shutdown.abort();
        // A stalled handoff write cannot extend the caller's shutdown deadline.
        const state = worker.getState() as { activeClaims?: Set<Claim> };
        for (const claim of state.activeClaims ?? []) {
          void Promise.resolve().then(() => options.onHandoff?.(claim)).catch(reportError);
        }
      }
      return drained;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    runOnce, drain, startWorker,
    start() {
      void startWorker();
      return worker.getState().timer!;
    },
    stop: worker.stopForTests,
  };
}
