import { createLogger } from "@/lib/logging";
import { createPollSchedule } from "@/lib/workers/poll-health";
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

function createPollCycle() {
  return { pending: new Set<Promise<void>>(), shutdown: new AbortController(), stopping: false };
}

export function poll<T>(options: PollOptions, tick: (context: PollContext) => Promise<T | undefined>) {
  let cycle = createPollCycle();
  let schedule: ReturnType<typeof createPollSchedule> | undefined;
  const worker = createSingletonIntervalWorker({
    globalKey: options.globalKey ?? `__vcontrolhubJob:${options.workerId}:${options.type}`,
    resolveIntervalMs: typeof options.intervalMs === "number" ? () => options.intervalMs as number : options.intervalMs,
    delayFirstTick: options.delayFirstTick,
    onStarted: (_, intervalMs) => options.onStarted?.(intervalMs),
    tick(state, reason, intervalMs) {
      if (!jobClaimsAllowed()) return;
      const { signal } = state.intake ??= new AbortController();
      if (signal !== schedule?.signal) schedule = createPollSchedule(options.type, intervalMs, signal);
      if (options.onTick) void runIndependentTick(options.onTick);
      if (!signal.aborted && schedule.ready()) void runOnce(reason, options.drainOnTick, undefined, schedule).catch(reportError);
    },
  });

  function reportError(error: unknown) {
    logger.error("Job poll failed", error, { type: options.type });
  }

  async function runIndependentTick(callback: () => Promise<void>) {
    const work = beginJobWork();
    try { await callback(); }
    catch (error) { reportError(error); }
    finally { work.finish(); }
  }

  async function runOnce(reason = "manual", drain = false, limit?: number, scheduled?: typeof schedule) {
    if (cycle.stopping || !jobClaimsAllowed()) return;
    const { pending, shutdown } = cycle;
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
    const report = scheduled?.begin();
    state.running = true;
    // Closing intake is immediate. Already claimed work keeps its lease through the grace period.
    const intake = state.intake ??= new AbortController();
    const work = beginJobWork();
    const deadline = AbortSignal.any([work.deadline, shutdown.signal]);
    const finished = Promise.withResolvers<void>();
    pending.add(finished.promise);
    let ownsGuard = true;
    function finish() {
      if (!pending.delete(finished.promise)) return;
      if (ownsGuard && !intake.signal.aborted) state.running = false;
      finished.resolve();
      work.finish();
    }
    deadline.addEventListener("abort", finish, { once: true });
    try {
      const result = await tick({
        deadline, reason, drain, capacity,
        canClaim: () => !intake.signal.aborted && jobClaimsAllowed() && !deadline.aborted,
        claimed() {
          if (concurrency === 1 || drain || intake.signal.aborted || deadline.aborted) return;
          ownsGuard = false;
          state.running = false;
        },
        track(claim, attempt) {
          if (deadline.aborted) return attempt;
          // A successful claim can start a job lasting hours. Report recovery at admission.
          report?.("success");
          active.add(claim);
          function expire() {
            active.delete(claim);
            if (shutdown.signal.aborted && options.onHandoff) {
              // A stalled handoff write cannot extend the caller's shutdown deadline.
              void Promise.resolve().then(() => options.onHandoff?.(claim)).catch(reportError);
            }
          }
          deadline.addEventListener("abort", expire, { once: true });
          return attempt.finally(() => {
            deadline.removeEventListener("abort", expire);
            active.delete(claim);
          });
        },
      });
      report?.("success");
      return result;
    } catch (error) {
      report?.("failure");
      throw error;
    } finally {
      deadline.removeEventListener("abort", finish);
      finish();
    }
  }

  function startWorker(overrides?: { intervalMs?: number }) {
    if (cycle.stopping) cycle = createPollCycle();
    return worker.start(overrides);
  }

  async function drain(timeoutMs: number) {
    cycle.stopping = true;
    const { pending, shutdown } = cycle;
    worker.stopForTests();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = await Promise.race([
        Promise.all(pending).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
      if (!drained) shutdown.abort();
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
