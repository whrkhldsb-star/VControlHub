import type { Job } from "@prisma/client";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { createSingletonIntervalWorker } from "@/lib/workers/singleton-interval-worker";
import type { Claim } from "./claim-context";
import { beginJobWork, jobClaimsAllowed } from "./drain";
import { LeaseLostError, runWithLeaseHeartbeat } from "./heartbeat-runner";
import {
  claimNextJob, completeJob, failJob, failJobTerminal, heartbeatJob, pruneCompletedJobsByType,
} from "./service";
import type { JobResult } from "./service-internals";

const logger = createLogger("job-runner");

type PollOptions = {
  type: string;
  workerId: string;
  intervalMs: number;
  delayFirstTick?: boolean;
  leaseMs: number;
  progress?: string;
};

type JobContext = { job: Readonly<Job>; claim: Claim; signal: AbortSignal };
type Outcome<T> = { result: T; afterComplete?: () => Promise<unknown> } | { terminalError: string };
type JobDefinition<T> = PollOptions & {
  run(context: JobContext): Promise<Outcome<T>>;
  afterFailure?: (job: Readonly<Job>, message: string) => Promise<unknown>;
};

function poll<T>(options: PollOptions, tick: (deadline: AbortSignal) => Promise<T | undefined>) {
  const worker = createSingletonIntervalWorker({
    globalKey: `__vcontrolhubJob:${options.workerId}:${options.type}`,
    resolveIntervalMs: () => options.intervalMs,
    delayFirstTick: options.delayFirstTick,
    tick() {
      void runOnce().catch(error => logger.error("Job poll failed", error, { type: options.type }));
    },
  });

  async function runOnce() {
    const state = worker.getState();
    if (state.running || !jobClaimsAllowed()) return;
    state.running = true;
    // Include claims in progress, settlement, cleanup and advisory lock release in the drain.
    const work = beginJobWork();
    try {
      return await tick(work.deadline);
    } finally {
      if (!work.deadline.aborted) state.running = false;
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
    stop: worker.stopForTests,
  };
}

async function runAttempt<T extends JobResult>(
  definition: JobDefinition<T>, job: Job, deadline: AbortSignal, retryOnThrow: boolean,
): Promise<T | undefined> {
  const { workerId, leaseMs, progress } = definition;
  const { id, attempts } = job;
  const claim = { id, workerId, attempts };
  const confirm = (update: { count: number }) => {
    if (update.count !== 1 || deadline.aborted) throw new LeaseLostError(id);
  };

  try {
    if (deadline.aborted) throw new LeaseLostError(id);
    let outcome: Outcome<T>;
    try {
      outcome = await runWithLeaseHeartbeat({
        jobId: id, attempts, leaseMs, leaseExpiresAt: job.leaseExpiresAt, renewOnStart: true,
        heartbeat: async () => {
          confirm(await heartbeatJob(id, workerId, { attempts, leaseMs, progress }));
        },
        run: signal => definition.run({ job, claim, signal }),
      });
    } catch (error) {
      if (error instanceof LeaseLostError || deadline.aborted) throw new LeaseLostError(id);
      const message = error instanceof Error ? error.message : String(error);
      const fail = retryOnThrow ? failJob : failJobTerminal;
      confirm(await fail(id, workerId, message, { attempts }));
      await definition.afterFailure?.(job, message);
      return;
    }

    // A failed or ambiguous settlement must never trigger a second, competing write.
    if (deadline.aborted) throw new LeaseLostError(id);
    if ("terminalError" in outcome) {
      confirm(await failJobTerminal(id, workerId, outcome.terminalError, { attempts }));
      return;
    }
    confirm(await completeJob(id, workerId, outcome.result, attempts));
    try {
      await outcome.afterComplete?.();
    } catch (error) {
      logger.warn("Post-completion cleanup failed", error, claim);
    }
    return outcome.result;
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    logger.warn("Job attempt lost ownership", claim);
    return;
  }
}

/** A queued job retries unexpected failures within its persisted attempt budget. */
export function defineJob<T extends JobResult>(definition: JobDefinition<T>) {
  return poll(definition, async deadline => {
    const { workerId, type, leaseMs } = definition;
    const job = await claimNextJob({ workerId, types: [type], leaseMs });
    if (job) return runAttempt(definition, job, deadline, true);
  });
}

/** A scheduled sweep owns a single transient attempt under a cross-process lock. */
export function defineSweep<T extends JobResult>(definition: PollOptions & {
  title: string;
  lockNamespace: string;
  expiredMessage: () => string;
  keepLatest: number;
  run(context: JobContext): Promise<T>;
}) {
  const { type, workerId, title, leaseMs, keepLatest } = definition;
  const attempt: JobDefinition<T> = {
    ...definition,
    run: async context => ({
      result: await definition.run(context),
      afterComplete: () => pruneCompletedJobsByType({ type, keepLatest }),
    }),
  };
  return poll(definition, async deadline => {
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
      return await runAttempt(attempt, job, deadline, false);
    } finally {
      await release();
    }
  });
}
