import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { toJsonDto } from "@/lib/format/bigint-json";
import { createLogger } from "@/lib/logging";

const logger = createLogger("job-events");

/**
 * Append-only event stream for the durable job workers.
 *
 * The events service is the single sink for everything that happens to a
 * durable job — claim, heartbeat, progress, completion, failure, recovery.
 * The operation-tasks center reads from here when the user opens the
 * "view events" dialog on a job row.
 *
 * Recording is best-effort: a failure to persist an event must not break the
 * surrounding business logic. The helper catches errors, logs them, and lets
 * the caller continue.
 */

export type JobEventType =
  | "enqueued"
  | "claimed"
  | "heartbeat"
  | "progress"
  | "completed"
  | "failed"
  | "retrying"
  | "recovered"
  | "cancelled";

export type JobEventLevel = "info" | "warn" | "error";

export type JobEvent = {
  id: string;
  jobId: string;
  type: string;
  level: string;
  message: string;
  workerId: string | null;
  payload: Prisma.JsonValue | null;
  createdAt: Date;
};

export type RecordJobEventInput = {
  jobId: string;
  type: JobEventType | string;
  message: string;
  level?: JobEventLevel;
  workerId?: string | null;
  payload?: Prisma.InputJsonValue;
};

export type ListJobEventsOptions = {
  jobId: string;
  limit?: number;
  beforeId?: string;
};

export type PruneJobEventsOptions = {
  /** Prune one job's stream. Omit to sweep every job (see pruneJobEvents). */
  jobId?: string;
  /** Newest events to retain **per job**, never a platform-wide budget. */
  keepLatest?: number;
  olderThan?: Date;
};

/** A sweep visiting more jobs than this is logged (it still visits every one). */
const MAX_PRUNE_JOB_SCOPES = 500;

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const DEFAULT_KEEP_LATEST = 200;

function normalizeLimit(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LIST_LIMIT;
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(value)));
}

function normalizeKeepLatest(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_KEEP_LATEST;
  return Math.max(1, Math.floor(value));
}

export async function recordJobEvent(
  input: RecordJobEventInput,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<JobEvent | null> {
  if (!input.jobId || !input.type || !input.message) return null;
  try {
    const row = await client.jobEvent.create({
      data: {
        jobId: input.jobId,
        type: input.type,
        level: input.level ?? "info",
        message: input.message.slice(0, 2000),
        workerId: input.workerId ?? null,
        payload: toJsonDto(input.payload) ?? Prisma.JsonNull,
      },
    });
    return {
      id: row.id,
      jobId: row.jobId,
      type: row.type,
      level: row.level,
      message: row.message,
      workerId: row.workerId,
      payload: row.payload ?? null,
      createdAt: row.createdAt,
    };
  } catch (error) {
    // Recording must never break the caller's flow. A failed event write
    // usually means the job row was deleted (CASCADE) or a transient Prisma
    // hiccup; either way, the durable job state is the source of truth.
    logger.warn("failed to record job event", {
      jobId: input.jobId,
      type: input.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function listJobEvents(options: ListJobEventsOptions): Promise<JobEvent[]> {
  const limit = normalizeLimit(options.limit);
  const cursor = options.beforeId ? await prisma.jobEvent.findFirst({
    where: { jobId: options.jobId, id: options.beforeId }, select: { createdAt: true, id: true },
  }) : null;
  if (options.beforeId && !cursor) return [];
  return prisma.jobEvent.findMany({
    where: {
      jobId: options.jobId,
      ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
  });
}

async function pruneOneJobEvents(
  jobId: string,
  keepLatest: number,
  olderThan: Date | undefined,
): Promise<number> {
  const retained = await prisma.jobEvent.findMany({
    where: { jobId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: keepLatest,
    select: { id: true },
  });
  const retainedIds = retained.map((event) => event.id);
  const result = await prisma.jobEvent.deleteMany({
    where: {
      jobId,
      ...(retainedIds.length > 0 ? { id: { notIn: retainedIds } } : {}),
      ...(olderThan ? { createdAt: { lt: olderThan } } : {}),
    },
  });
  return result.count;
}

/**
 * Drop old job events while keeping each job's newest `keepLatest`.
 *
 * `keepLatest` is per job. It used to be applied globally when no `jobId` was
 * given: the sweep retained the platform-wide newest N ids, so one chatty job
 * could fill the whole budget and have its own stale events protected while
 * other jobs' equally-old events were deleted — the opposite of "recent
 * timelines stay intact". It also meant a single `NOT IN` carrying thousands of
 * ids. The global path now groups by job and prunes each stream on its own.
 */
export async function pruneJobEvents(
  options: PruneJobEventsOptions = {},
): Promise<{ count: number }> {
  const keepLatest = normalizeKeepLatest(options.keepLatest);

  if (options.jobId) {
    return { count: await pruneOneJobEvents(options.jobId, keepLatest, options.olderThan) };
  }

  // Only jobs holding more than keepLatest events can lose any, and of those
  // only ones with events old enough. A fixed first slice of every job with an
  // old event (one quiet job counted as much as a chatty one) was re-read
  // unchanged each run, so jobs past it were never pruned.
  const crowded = await prisma.jobEvent.groupBy({
    by: ["jobId"],
    having: { jobId: { _count: { gt: keepLatest } } },
  });
  let scopes = crowded;
  if (options.olderThan && crowded.length > 0) {
    const stale = new Set<string>();
    const ids = crowded.map((group) => group.jobId);
    for (let i = 0; i < ids.length; i += 1_000) {
      const rows = await prisma.jobEvent.groupBy({
        by: ["jobId"],
        where: { createdAt: { lt: options.olderThan }, jobId: { in: ids.slice(i, i + 1_000) } },
      });
      for (const group of rows) stale.add(group.jobId);
    }
    scopes = crowded.filter((group) => stale.has(group.jobId));
  }
  if (scopes.length > MAX_PRUNE_JOB_SCOPES) {
    logger.info("job event prune visiting many jobs", { jobs: scopes.length });
  }

  let count = 0;
  for (const group of scopes) {
    count += await pruneOneJobEvents(group.jobId, keepLatest, options.olderThan);
  }
  return { count };
}
