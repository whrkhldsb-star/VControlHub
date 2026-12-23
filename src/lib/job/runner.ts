import type { Job, Prisma } from "@prisma/client";
import { writeJobCheckpoint } from "./checkpoint";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import type { Claim } from "./claim-context";
import { beginJobWork, jobClaimsAllowed } from "./drain";
import { LeaseLostError, runWithLeaseHeartbeat } from "./heartbeat-runner";
import { poll, type PollOptions } from "./poll";
import {
  claimNextJob, completeJob, failJob, failJobTerminal, heartbeatJob, pruneCompletedJobsByType,
} from "./service";
import type { JobResult } from "./service-internals";

const logger = createLogger("job-runner");

export type JobContext = {
  job: Readonly<Job>;
  claim: Claim;
  signal: AbortSignal;
  reason: string;
  reportProgress: (message: string) => Promise<void>;
};

export type JobAttemptContext = Omit<JobContext, "reportProgress"> & {
  /** A null nextHeartbeat sends a one-off update without repeating it on future renewals. */
  reportProgress: (message?: string, nextHeartbeat?: string | null) => Promise<void>;
  checkpoint: <T>(write: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
};

type Settlement = () => Promise<{ count: number }>;
type Failure =
  | { terminalError: string; result?: JobResult }
  | { retryError: string; afterFailure?: () => Promise<unknown> }
  | { settle: Settlement; afterCommit?: () => void | Promise<unknown> };

type Outcome<T> =
  | { result: T; afterComplete?: () => void | Promise<unknown> }
  | Failure
  | { deferUntil: Date };

type AttemptOptions = Pick<PollOptions, "type" | "workerId"> & {
  leaseMs: number;
  progress?: string;
  runningProgress?: string;
  keepLatest?: number;
};

type Attempt<T> = AttemptOptions & {
  /** Claim related types together so priority, capacity and fairness apply across the queue. */
  types?: readonly [string, ...string[]];
  withLock?: (job: Readonly<Job>, work: () => Promise<T | undefined>) => Promise<T | undefined>;
  /** The pause before the next try, the same each time or by the number of the one that failed. */
  retryAfterMs?: number | ((attempt: number) => number);
  run(context: JobAttemptContext): Promise<Outcome<T>>;
  onError?: (error: unknown, job: Readonly<Job>, claim: Claim, deadline: AbortSignal) => Promise<Failure>;
  onLeaseLost?: (job: Readonly<Job>) => Promise<unknown>;
  /** Only for a durable domain result that can be acknowledged without replaying work. */
  recoverCompletion?: (error: unknown, claim: Claim) => Promise<{ count: number }>;
  afterFailure?: (job: Readonly<Job>, message: string, reason: string) => void | Promise<unknown>;
  afterSettled?: () => Promise<unknown>;
};

async function runAttempt<T extends JobResult>(
  definition: Attempt<T>, job: Job, deadline: AbortSignal, reason: string, mode: "queue" | "sweep" | "direct",
): Promise<T | undefined> {
  const { workerId, leaseMs, keepLatest, retryAfterMs } = definition;
  const { id, attempts } = job;
  const claim = { id, workerId, attempts };
  const confirm = (update: { count: number }) => {
    if (update.count !== 1 || deadline.aborted) throw new LeaseLostError(id);
  };
  let progress = definition.progress;
  const renew = async (message = progress) => {
    confirm(await heartbeatJob(id, workerId, { attempts, leaseMs, progress: message }));
  };

  async function retry(message: string) {
    confirm(await failJob(id, workerId, message, { attempts, retryAfterMs: typeof retryAfterMs === "function" ? retryAfterMs(attempts) : retryAfterMs }));
    await definition.afterFailure?.(job, message, reason);
  }

  const progressLost = new AbortController();
  const run = (signal: AbortSignal) => definition.run({
    job, claim, signal, reason,
    checkpoint: write => writeJobCheckpoint(claim, signal, write),
    async reportProgress(message, nextHeartbeat) {
      signal.throwIfAborted();
      if (nextHeartbeat === null) progress = undefined;
      else if (message !== undefined) progress = message;
      try {
        await renew(message);
        if (nextHeartbeat != null) progress = nextHeartbeat;
      } catch {
        progressLost.abort();
        throw new LeaseLostError(id);
      }
      signal.throwIfAborted();
    },
  });

  let settling = false;
  async function execute() {
    if (deadline.aborted) throw new LeaseLostError(id);
    let outcome: Outcome<T>;
    try {
      outcome = await runWithLeaseHeartbeat({
        jobId: id, attempts, leaseMs, leaseExpiresAt: job.leaseExpiresAt, renewOnStart: true,
        deadline: AbortSignal.any([deadline, progressLost.signal]), heartbeat: () => renew(),
        run(signal) {
          progress = definition.runningProgress ?? progress;
          return run(signal);
        },
      });
    } catch (error) {
      if (!definition.onError || error instanceof LeaseLostError || deadline.aborted) throw error;
      // A failed error handler may itself have committed a domain transition.
      settling = true;
      outcome = await definition.onError(error, job, claim, deadline);
    }

    // An ambiguous settlement or lock release must never trigger a competing write.
    settling = true;
    if (deadline.aborted) throw new LeaseLostError(id);
    if ("settle" in outcome) {
      confirm(await outcome.settle());
      await outcome.afterCommit?.();
      return;
    }
    if ("deferUntil" in outcome) {
      confirm(await prisma.job.updateMany({
        where: { ...claim, status: "RUNNING", leaseExpiresAt: { gt: new Date() } },
        data: {
          status: "PENDING", availableAt: outcome.deferUntil, attempts: 0,
          workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null, startedAt: null,
        },
      }));
      return;
    }
    if ("terminalError" in outcome) {
      confirm(await failJobTerminal(id, workerId, outcome.terminalError, { attempts, result: outcome.result }));
      return;
    }
    if ("retryError" in outcome) {
      await retry(outcome.retryError);
      await outcome.afterFailure?.();
      return;
    }

    try {
      confirm(await completeJob(id, workerId, outcome.result, attempts));
    } catch (error) {
      if (!definition.recoverCompletion || error instanceof LeaseLostError || deadline.aborted) throw error;
      confirm(await definition.recoverCompletion(error, claim));
      return;
    }
    try {
      await outcome.afterComplete?.();
      if (keepLatest !== undefined) {
        await pruneCompletedJobsByType({ type: definition.types ? job.type : definition.type, keepLatest });
      }
    } catch (error) {
      logger.warn("Post-completion cleanup failed", error, claim);
    }
    return outcome.result;
  }

  try {
    let result: T | undefined;
    try {
      if (deadline.aborted) throw new LeaseLostError(id);
      result = await (definition.withLock ? definition.withLock(job, execute) : execute());
    } catch (error) {
      if (mode === "direct" || settling || error instanceof LeaseLostError) throw error;
      if (deadline.aborted) throw new LeaseLostError(id);
      const message = error instanceof Error ? error.message : String(error);
      if (mode === "queue") await retry(message);
      else confirm(await failJobTerminal(id, workerId, message, { attempts }));
    }
    if (!deadline.aborted && definition.afterSettled) {
      try { await definition.afterSettled(); }
      catch (error) { logger.warn("Post-settlement cleanup failed", error, claim); }
    }
    return result;
  } catch (error) {
    if (mode === "direct" || !(error instanceof LeaseLostError)) throw error;
    logger.warn("Job attempt lost ownership", claim);
    await definition.onLeaseLost?.(job);
    return;
  }
}

/** For a claim handed to a caller that owns recovery. Leave interrupted work unsettled. */
export async function executeClaimedJob<T extends JobResult>(
  job: Job, workerId: string, leaseMs: number, run: (signal: AbortSignal) => Promise<T>,
) {
  const work = beginJobWork();
  try {
    return await runAttempt({
      type: job.type, workerId, leaseMs,
      run: async ({ signal }) => ({ result: await run(signal) }),
    }, job, work.deadline, "manual", "direct");
  } finally {
    work.finish();
  }
}

/** A queued job retries unexpected failures within its persisted attempt budget. */
export function defineJob<T extends JobResult, Prepared = unknown>(definition: PollOptions & Attempt<T> & {
  beforePoll?: (reason: string) => Promise<Prepared>;
  afterBatch?: () => Promise<unknown>;
  /** Allow one more claim when the first one missed work just published by this poll. */
  retryOnIdle?: (prepared: Prepared | undefined) => Promise<boolean>;
  onIdle?: (reason: string, prepared: Prepared | undefined) => Promise<void>;
}) {
  const types = definition.types?.length ? [...definition.types] : [definition.type];
  const worker = poll(definition, async ({ reason, deadline, drain, canClaim, capacity, claimed, track }) => {
    const { workerId, leaseMs } = definition;
    const prepared = definition.beforePoll ? await definition.beforePoll(reason) : undefined;
    const batch = definition.fillSlots && !drain;
    const started: Promise<T | undefined>[] = [];
    let retried = false;
    let last: { result: T | undefined } | undefined;
    try {
      while (canClaim()) {
        const job = await claimNextJob({ workerId, types, leaseMs });
        if (!job) {
          if (last || started.length || !canClaim()) break;
          if (!retried && definition.retryOnIdle && await definition.retryOnIdle(prepared)) {
            retried = true;
            continue;
          }
          if (canClaim()) await definition.onIdle?.(reason, prepared);
          break;
        }
        const claim = { id: job.id, attempts: job.attempts, workerId };
        const work = track(claim, runAttempt(definition, job, deadline, reason, "queue"));
        if (batch) {
          started.push(work.catch(error => {
            logger.error("Job attempt failed outside its handler", error, claim);
            return undefined;
          }));
          if (started.length === capacity) break;
        } else {
          claimed();
          last = { result: await work };
          if (!drain) break;
        }
      }
    } finally {
      // Even a failed later claim must drain the attempts already dispatched.
      if (started.length) {
        claimed();
        last = { result: (await Promise.all(started)).at(-1) };
        if (!deadline.aborted && definition.afterBatch) {
          try { await definition.afterBatch(); }
          catch (error) { logger.warn("Post-batch cleanup failed", error, { workerId }); }
        }
      }
    }
    return last;
  });

  return {
    ...worker,
    async runOnce() {
      return (await worker.runOnce())?.result;
    },
    /** Whether we claimed work, including failed attempts and lost leases. */
    async runNext(reason = "manual", drain = false, concurrency?: number) {
      return Boolean(await worker.runOnce(reason, drain, concurrency));
    },
  };
}

/** A scheduled sweep owns a single transient attempt under a cross-process lock. */
export function defineSweep<T extends JobResult>(definition: PollOptions & AttemptOptions & {
  title: string;
  lockNamespace: string;
  expiredMessage: () => string;
  keepLatest: number;
  run(context: JobContext): Promise<T>;
}) {
  const { type, workerId, title, leaseMs } = definition;
  const attempt: Attempt<T> = {
    ...definition,
    run: async context => ({
      result: await definition.run(context),
    }),
  };
  return poll(definition, async ({ deadline, reason }) => {
    const release = await acquireAdvisoryLock(definition.lockNamespace, "global-tick");
    try {
      if (!jobClaimsAllowed() || deadline.aborted) return;
      const now = new Date();
      const existing = await prisma.job.findFirst({
        where: { type, status: "RUNNING", leaseExpiresAt: { gt: now } },
        select: { id: true },
      });
      if (existing) return;
      await prisma.job.updateMany({
        where: { type, status: "RUNNING", leaseExpiresAt: { lte: now } },
        data: {
          status: "FAILED", completedAt: now, errorMessage: definition.expiredMessage(),
          workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null,
        },
      });
      if (!jobClaimsAllowed() || deadline.aborted) return;
      // No queue consumer handles sweep rows. A crash must exhaust this attempt.
      const startedAt = new Date();
      const job = await prisma.job.create({
        data: {
          type, title, status: "RUNNING", workerId, payload: {}, attempts: 1, maxAttempts: 1,
          startedAt, workerHeartbeatAt: startedAt, leaseExpiresAt: new Date(startedAt.getTime() + leaseMs),
        },
      });
      return await runAttempt(attempt, job, deadline, reason, "sweep");
    } finally {
      await release();
    }
  });
}
