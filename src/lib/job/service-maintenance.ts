import { JobStatus, Prisma, type Job } from "@prisma/client";
import { getRuntimeSettingNumberStrict } from "@/lib/settings/runtime";

import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { scrubTerminalJobPayload } from "./service-lifecycle";
import {
  futureFrom,
  type PruneCompletedJobsByTypeOptions,
  type PruneTerminalJobsByTypeOptions,
  type PruneTerminalJobsOptions,
} from "./service-internals";

// Persist stable English machine/audit strings while sourcing them from i18n.
const REQUEUED_ERROR = t("backend.job.executorHeartbeatExpiredRequeued", "en");
const EXHAUSTED_ERROR = t("backend.job.executorHeartbeatExpiredAttemptsExhausted", "en");

const REQUEUED_EVENT = encodeStructuredMessage({ code: "jobEventsDialog.message.recovered" });
const EXHAUSTED_EVENT = encodeStructuredMessage({ code: "jobEventsDialog.message.heartbeatExhausted" });

type ExhaustedJob = Pick<Job, "id" | "type" | "payload" | "teamId" | "targetServerId">;
type CommittedResult = { result: Prisma.InputJsonObject; completedAt: Date | null };

export type StaleJobHandlers = {
  onExhausted(job: ExhaustedJob, tx: Prisma.TransactionClient): Promise<void | CommittedResult>;
  afterCommit(job: ExhaustedJob, message: string): Promise<void>;
};

export async function recoverStaleRunningJobs(options: {
  staleBefore: Date;
  heartbeatStaleBefore?: Date;
  retryAfterMs?: number;
  now?: Date;
  handlers?: StaleJobHandlers;
}): Promise<{ count: number; recovered: string[]; completed: string[]; failed: string[] }> {
  const now = options.now ?? new Date();
  const heartbeatStaleBefore = options.heartbeatStaleBefore ?? options.staleBefore;
  const staleWhere = {
    status: JobStatus.RUNNING,
    OR: [
      { leaseExpiresAt: { lt: options.staleBefore } },
      {
        leaseExpiresAt: null,
        workerHeartbeatAt: { lt: heartbeatStaleBefore },
      },
    ],
  };
  const selection = { id: true, type: true, title: true, attempts: true, maxAttempts: true } as const;
  const recovered = await prisma.job.updateManyAndReturn({
    where: { ...staleWhere, attempts: { lt: prisma.job.fields.maxAttempts } },
    data: { status: JobStatus.PENDING, availableAt: futureFrom(now, options.retryAfterMs ?? 0),
      workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null, errorMessage: REQUEUED_ERROR },
    select: selection,
  });
  const { exhausted, completed } = await prisma.$transaction(async tx => {
    const jobs = await tx.job.updateManyAndReturn({
      where: { ...staleWhere, attempts: { gte: tx.job.fields.maxAttempts } },
      data: { status: JobStatus.FAILED, completedAt: now,
        workerId: null, workerHeartbeatAt: null, leaseExpiresAt: null, errorMessage: EXHAUSTED_ERROR },
      select: { ...selection, payload: true, teamId: true, targetServerId: true },
    });
    const onExhausted = options.handlers?.onExhausted ?? scrubTerminalJobPayload;
    const completed: string[] = [];
    const exhausted: typeof jobs = [];
    for (const job of jobs) {
      const committed = await onExhausted(job, tx);
      if (!committed) {
        exhausted.push(job);
        continue;
      }
      // The detail committed before the worker lost its lease. Settle the
      // locked job and its journal together, without publishing a failure.
      await tx.job.update({
        where: { id: job.id },
        data: {
          status: "COMPLETED", completedAt: committed.completedAt ?? now,
          result: committed.result, progress: "100%", errorMessage: null,
        },
      });
      await tx.jobEvent.create({
        data: {
          jobId: job.id, type: "completed", level: "info", payload: committed.result,
          message: encodeStructuredMessage({ code: "jobEventsDialog.message.completed" }),
        },
      });
      completed.push(job.id);
    }
    return { exhausted, completed };
  });
  const events = [
    ...recovered.map(job => ({ job, type: "recovered", level: "warn", message: REQUEUED_EVENT })),
    ...exhausted.map(job => ({ job, type: "failed", level: "error", message: EXHAUSTED_EVENT })),
  ];
  if (events.length) {
    await prisma.jobEvent.createMany({ data: events.map(({ job, type, level, message }) => ({
      jobId: job.id, type, level, message, workerId: null,
      payload: { type: job.type, title: job.title, attempts: job.attempts, maxAttempts: job.maxAttempts },
    })) }).catch(() => undefined);
  }
  for (const job of exhausted) await options.handlers?.afterCommit(job, EXHAUSTED_ERROR);
  return {
    count: recovered.length + exhausted.length + completed.length,
    completed,
    recovered: recovered.map(job => job.id),
    failed: exhausted.map(job => job.id),
  };
}

async function pruneJobsInScope(type: string, statuses: JobStatus[], keepLatest: number, olderThan?: Date, retained?: Prisma.Sql) {
  const status = Prisma.sql`status IN (${Prisma.join(statuses.map(s => Prisma.sql`${s}::"JobStatus"`))})`;
  const count = await prisma.$executeRaw`WITH ranked AS (
    SELECT id, row_number() OVER (PARTITION BY "teamId" ORDER BY "completedAt" DESC, "createdAt" DESC, id DESC) AS n
    FROM jobs WHERE type = ${type} AND ${retained ? Prisma.sql`${status} ${retained}` : status})
    DELETE FROM jobs j USING ranked r WHERE j.id = r.id AND r.n > ${keepLatest} AND ${status}
    ${olderThan ? Prisma.sql`AND j."completedAt" < ${olderThan}` : Prisma.empty}`;
  return { count };
}

export async function pruneCompletedJobsByType(options: PruneCompletedJobsByTypeOptions) {
  const type = options.type.trim();
  if (!type) return { count: 0 };
  let retained: Prisma.Sql | undefined;
  if (options.retainReason) {
    // A record still links these rows (an action receipt): they leave with the terminal job retention instead.
    const days = await getRuntimeSettingNumberStrict("retention.terminalJobsDays");
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    retained = Prisma.sql`AND (payload->>'reason' IS DISTINCT FROM ${options.retainReason} OR "completedAt" < ${cutoff})`;
  }
  return pruneJobsInScope(type, [JobStatus.COMPLETED], Math.max(1, Math.floor(options.keepLatest ?? 25)), options.olderThan, retained);
}

/**
 * Generalised {@link pruneCompletedJobsByType}: prune a job type's terminal
 * rows (COMPLETED / FAILED / CANCELLED as the caller scopes) down to the
 * newest `keepLatest`. Every terminal writer stamps `completedAt`, so the
 * ordering stays well-defined for mixed status sets.
 *
 * Workers whose job volume is high (command execution, downloads, playbook
 * runs, quick-service lifecycle, sftp sync, file operations, backups, cost
 * snapshots, itsm outbound) call this after each handled job — on both the
 * success and failure path — so their history cannot grow unbounded between
 * maintenance ticks.
 */
export async function pruneTerminalJobsByType(options: PruneTerminalJobsByTypeOptions) {
  const type = options.type.trim();
  const statuses = options.statuses.filter((status) =>
    status === JobStatus.COMPLETED
    || status === JobStatus.FAILED
    || status === JobStatus.CANCELLED,
  );
  if (!type || statuses.length === 0) return { count: 0 };
  const keepLatest = Math.max(1, Math.floor(options.keepLatest ?? 25));
  return pruneJobsInScope(type, statuses, keepLatest, options.olderThan);
}

/** Hard cap on rows deleted per round so one sweep cannot lock the table for minutes. */
export const TERMINAL_JOB_PRUNE_BATCH = 5_000;

/**
 * Fleet-wide sweep of terminal job rows (default: FAILED + CANCELLED older
 * than 30 days, every type). `pruneCompletedJobsByType` / in-worker pruning
 * bounds COMPLETED history for high-frequency types, but FAILED/CANCELLED
 * rows of *any* type — including types whose worker cannot self-prune
 * (command.execution, storage.*, backup.*, itsm.outbound, …) — had no
 * cleanup path at all and grew unbounded.
 *
 * deleteMany has no LIMIT in Prisma, so batches are selected by id first and
 * the delete re-asserts the terminal predicate: a row that transitioned back
 * to PENDING (lease recovery) between the two queries is never deleted.
 */
export async function pruneTerminalJobs(
  options?: PruneTerminalJobsOptions,
): Promise<{ count: number }> {
  const now = options?.now ?? new Date();
  const statuses = options?.statuses ?? [JobStatus.FAILED, JobStatus.CANCELLED];
  if (statuses.length === 0) return { count: 0 };
  const retentionDays = await getRuntimeSettingNumberStrict("retention.terminalJobsDays");
  const olderThan =
    options?.olderThan ??
    new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const batchSize = Math.min(Math.max(options?.batchSize ?? TERMINAL_JOB_PRUNE_BATCH, 1), TERMINAL_JOB_PRUNE_BATCH);
  // Preserve unresolved ITSM legacy-receipt review jobs until their last reviewEventId is reconciled.
  const where = {
    status: { in: statuses },
    updatedAt: { lt: olderThan },
    NOT: {
      AND: [
        { type: "itsm.outbound" },
        { payload: { path: ["reviewEventIds"], not: Prisma.DbNull } },
      ],
    },
  };
  let count = 0;
  for (;;) {
    const batch = await prisma.job.findMany({
      where,
      select: { id: true, type: true, payload: true },
      orderBy: { updatedAt: "asc" },
      take: batchSize,
    });
    if (batch.length === 0) break;
    const deletableIds = batch
      .filter((job) => {
        if (job.type !== "itsm.outbound") return true;
        const p = job.payload;
        if (!p || typeof p !== "object" || Array.isArray(p)) return true;
        const rev = (p as Record<string, unknown>).reviewEventIds;
        return !(Array.isArray(rev) && rev.length > 0);
      })
      .map((job) => job.id);
    if (deletableIds.length > 0) {
      const deleted = await prisma.job.deleteMany({
        where: {
          ...where,
          id: { in: deletableIds },
        },
      });
      count += deleted.count;
    }
    if (batch.length < batchSize || deletableIds.length === 0) break;
  }
  return { count };
}
