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

export async function drainJobWork() {
  while (activity.pending.size) await Promise.all(activity.pending);
}

export function expireJobWork() {
  activity.deadline.abort();
  activity.pending.clear();
}
