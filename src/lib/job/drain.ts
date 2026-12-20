import type { SingletonIntervalWorkerState } from "@/lib/workers/singleton-interval-worker";

// The instrumentation entry point and a reloaded worker can have separate module caches.
type JobActivity = {
  accepting: boolean;
  deadline: AbortController;
  pending: Set<Promise<void>>;
};

const host = globalThis as typeof globalThis & { __vcontrolhubJobActivity?: JobActivity };
const activity: JobActivity = host.__vcontrolhubJobActivity ??= {
  accepting: true, deadline: new AbortController(), pending: new Set<Promise<void>>(),
};

export function jobClaimsAllowed() {
  return activity.accepting;
}

export function resumeJobClaims() {
  if (activity.deadline.signal.aborted) activity.deadline = new AbortController();
  activity.accepting = true;
}

export function stopJobClaims() {
  activity.accepting = false;
}

/** The deadline signal stays live throughout a graceful drain, including lease renewals. */
export function beginJobWork() {
  const { promise, resolve } = Promise.withResolvers<void>();
  activity.pending.add(promise);
  return {
    deadline: activity.deadline.signal,
    finish() {
      activity.pending.delete(promise);
      resolve();
    },
  };
}

export type IntervalTick = {
  canClaim(): boolean;
  /** Release the scan guard while already admitted work continues to drain. */
  release(): void;
  stopped: AbortSignal;
};

/** Track an interval worker that owns its own claims, without creating a queue row. */
export async function runIntervalTick<T>(
  state: SingletonIntervalWorkerState,
  run: (tick: IntervalTick) => Promise<T>,
  onBusy?: () => void,
) {
  if (!jobClaimsAllowed()) return;
  if (state.running) {
    onBusy?.();
    return;
  }
  state.running = true;
  const intake = state.intake ??= new AbortController();
  const work = beginJobWork();
  const stopped = AbortSignal.any([intake.signal, work.deadline]);
  let released = false;
  function release() {
    if (!released && !intake.signal.aborted) state.running = false;
    released = true;
  }
  try {
    return await run({ canClaim: () => jobClaimsAllowed() && !stopped.aborted, release, stopped });
  } finally {
    release();
    work.finish();
  }
}

export async function drainJobWork() {
  while (activity.pending.size) await Promise.all(activity.pending);
}

export function expireJobWork() {
  activity.deadline.abort();
  activity.pending.clear();
}
