import type { Job } from "@prisma/client";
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

type Outcome<T> =
  | { result: T; afterComplete?: () => void | Promise<unknown> }
  | { terminalError: string }
  | { retryError: string; afterFailure?: () => Promise<unknown> }
  | { deferUntil: Date };

type AttemptOptions = Pick<PollOptions, "type" | "workerId"> & {
  leaseMs: number;
  progress?: string;
  keepLatest?: number;
};

type Attempt<T> = AttemptOptions & {
  /** Claim related types together so priority, capacity and fairness apply across the queue. */
  types?: readonly [string, ...string[]];
  withLock?: (job: Readonly<Job>, work: () => Promise<T | undefined>) => Promise<T | undefined>;
  retryAfterMs?: number;
  run(context: JobContext): Promise<Outcome<T>>;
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
  const renew = async () => {
    confirm(await heartbeatJob(id, workerId, { attempts, leaseMs, progress }));
  };

  async function retry(message: string) {
    confirm(await failJob(id, workerId, message, { attempts, retryAfterMs }));
    await definition.afterFailure?.(job, message, reason);
  }

  let settling = false;
  async function execute() {
    if (deadline.aborted) throw new LeaseLostError(id);
    const outcome = await runWithLeaseHeartbeat({
      jobId: id, attempts, leaseMs, leaseExpiresAt: job.leaseExpiresAt, renewOnStart: true,
      heartbeat: renew,
      run: signal => definition.run({
        job, claim, signal, reason,
        async reportProgress(message) {
          signal.throwIfAborted();
          progress = message;
          try { await renew(); }
          catch { throw new LeaseLostError(id); }
          signal.throwIfAborted();
        },
      }),
    });

    // An ambiguous settlement or lock release must never trigger a competing write.
    settling = true;
    if (deadline.aborted) throw new LeaseLostError(id);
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
      confirm(await failJobTerminal(id, workerId, outcome.terminalError, { attempts }));
      return;
    }
    if ("retryError" in outcome) {
      await retry(outcome.retryError);
      await outcome.afterFailure?.();
      return;
    }

    confirm(await completeJob(id, workerId, outcome.result, attempts));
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
  /** Allow one more claim when the first one missed work just published by this poll. */
  retryOnIdle?: (prepared: Prepared | undefined) => Promise<boolean>;
  onIdle?: (reason: string, prepared: Prepared | undefined) => Promise<void>;
}) {
  const types = definition.types?.length ? [...definition.types] : [definition.type];
  const worker = poll(definition, async ({ reason, deadline, drain, claimed }) => {
    const { workerId, leaseMs } = definition;
    const prepared = definition.beforePoll ? await definition.beforePoll(reason) : undefined;
    const canClaim = () => jobClaimsAllowed() && !deadline.aborted;
    let retried = false;
    let last: { result: T | undefined } | undefined;
    while (canClaim()) {
      const job = await claimNextJob({ workerId, types, leaseMs });
      if (!job) {
        if (last || !canClaim()) break;
        if (!retried && definition.retryOnIdle && await definition.retryOnIdle(prepared)) {
          retried = true;
          continue;
        }
        if (canClaim()) await definition.onIdle?.(reason, prepared);
        break;
      }
      claimed();
      last = { result: await runAttempt(definition, job, deadline, reason, "queue") };
      if (!drain) break;
    }
    return last;
  });

  return {
    ...worker,
    async runOnce() {
      return (await worker.runOnce())?.result;
    },
    /** Whether we claimed work, including failed attempts and lost leases. */
    async runNext(reason = "manual", drain = false) {
      return Boolean(await worker.runOnce(reason, drain));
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
        where: { type, status: "RUNNING", OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { gt: now } }] },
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
