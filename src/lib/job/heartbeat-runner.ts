import { createLogger } from "@/lib/logging";
import { beginJobWork } from "./drain";

const logger = createLogger("job-heartbeat-runner");

export class LeaseLostError extends Error {
  constructor(jobId: string) {
    super(`Job lease lost: ${jobId}`);
    this.name = "LeaseLostError";
  }
}

function isLeaseLostResult(result: unknown): boolean {
  return Boolean(
    result &&
    typeof result === "object" &&
    "count" in result &&
    Number((result as { count?: unknown }).count) === 0,
  );
}

export async function runWithLeaseHeartbeat<T>(input: {
  jobId: string;
  leaseMs: number;
  deadline?: AbortSignal;
  /** Renewal cadence when the domain sets its own; it must leave room for a renewal inside `leaseMs`. */
  intervalMs?: number;
  /** Captured at claim time for workers that pass the job between contexts. */
  attempts?: number;
  /** Confirm ownership before dispatch, bounded by the original claim's expiry. */
  renewOnStart?: boolean;
  leaseExpiresAt?: Date | null;
  heartbeat: (attempts?: number) => Promise<unknown>;
  /**
   * The unit of work. Receives an AbortSignal that fires the moment the lease
   * can no longer be renewed, so long in-flight operations (poll loops, remote
   * commands) can bail promptly instead of running to completion after a
   * sibling worker has already reclaimed the job. Callbacks that don't need it
   * may ignore the argument.
   */
  run: (signal: AbortSignal) => Promise<T>;
  /** Optional cancellation hook when the lease can no longer be renewed. */
  onHeartbeatFailure?: (error: unknown) => void;
}): Promise<T> {
  const intervalMs = input.intervalMs ?? Math.max(
    10_000,
    Math.min(5 * 60_000, Math.floor(input.leaseMs / 3)),
  );
  const work = beginJobWork();
  const lost = Promise.withResolvers<void>();
  let stopped = false;
  let heartbeatInFlight: Promise<void> | undefined;
  let leaseLost: LeaseLostError | null = null;
  const startedAt = Date.now();
  let leaseDeadline = input.leaseExpiresAt?.getTime() ?? startedAt + input.leaseMs;
  // The persisted expiry catches forward clock jumps. Elapsed time bounds a renewal across a clock rollback.
  let elapsedDeadline = performance.now() + Math.min(input.leaseMs, leaseDeadline - startedAt);
  const remainingMs = () => Math.min(leaseDeadline - Date.now(), elapsedDeadline - performance.now());
  let timer: ReturnType<typeof setInterval> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const markLeaseLost = (error: unknown) => {
    if (stopped || leaseLost) return;
    leaseLost =
      error instanceof LeaseLostError ? error : new LeaseLostError(input.jobId);
    clearInterval(timer);
    clearTimeout(expiryTimer);
    // Cancel in-flight work: without this, run() would keep going until it
    // resolves on its own and only THEN see the thrown LeaseLostError, leaving
    // a window where a reclaiming worker runs the same job concurrently.
    controller.abort(leaseLost);
    lost.resolve();
    logger.warn("Lease heartbeat failed", error, { jobId: input.jobId });
    // Reporting a failure must never prevent the operation from being aborted.
    try {
      void Promise.resolve(input.onHeartbeatFailure?.(leaseLost)).catch((callbackError: unknown) => {
        logger.warn("Lease failure callback failed", callbackError, { jobId: input.jobId });
      });
    } catch (callbackError) {
      logger.warn("Lease failure callback failed", callbackError, { jobId: input.jobId });
    }
  };
  const expire = () => markLeaseLost(new LeaseLostError(input.jobId));
  const armExpiry = () => {
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(expire, Math.max(0, Math.ceil(remainingMs())));
    expiryTimer.unref?.();
  };
  // A pending database promise is not evidence that we still own the lease.
  // Keep an independent deadline so a hung heartbeat cannot suspend renewal
  // checks indefinitely while another process reclaims this task.
  const renew = async () => {
    const renewalStartedAt = Date.now();
    const elapsedAtRenewal = performance.now();
    if (remainingMs() <= 0) return expire();
    try {
      const result = await input.heartbeat(input.attempts);
      if (stopped || leaseLost) return;
      if (isLeaseLostResult(result) || remainingMs() <= 0) return expire();
      // heartbeatJob stamps the renewal's start time, excluding database latency.
      leaseDeadline = renewalStartedAt + input.leaseMs;
      elapsedDeadline = elapsedAtRenewal + input.leaseMs;
      armExpiry();
    } catch (error) {
      markLeaseLost(error);
    }
  };
  const deadline = input.deadline ? AbortSignal.any([work.deadline, input.deadline]) : work.deadline;
  deadline.addEventListener("abort", expire, { once: true });
  try {
    if (deadline.aborted) throw new LeaseLostError(input.jobId);
    armExpiry();
    if (input.renewOnStart) await Promise.race([renew(), lost.promise]);
    if (remainingMs() <= 0) expire();
    if (leaseLost) throw leaseLost;
    timer = setInterval(() => {
      if (heartbeatInFlight || leaseLost) return;
      heartbeatInFlight = renew().finally(() => { heartbeatInFlight = undefined; });
    }, intervalMs);
    timer.unref?.();
    // A renewal already sent can report cancellation while the work is finishing.
    let result: T;
    try {
      result = await input.run(controller.signal);
    } finally {
      if (input.renewOnStart && heartbeatInFlight) await Promise.race([heartbeatInFlight, lost.promise]);
      if (remainingMs() <= 0) expire();
    }
    if (leaseLost) throw leaseLost;
    return result;
  } catch (error) {
    throw leaseLost ?? error;
  } finally {
    stopped = true;
    clearInterval(timer);
    clearTimeout(expiryTimer);
    deadline.removeEventListener("abort", expire);
    work.finish();
  }
}
