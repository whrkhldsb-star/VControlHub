import { JobStatus, Prisma } from "@prisma/client";

import { activeJobClaim } from "./claim-context";
import { prisma } from "@/lib/db";
import { toJsonDto } from "@/lib/format/bigint-json";
import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { scrubQuickServiceJobPayloadSecrets } from "./terminal-payload";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import {
  DEFAULT_LEASE_MS,
  futureFrom,
  recordJobEventWithClient,
  safeRecordJobEvent,
  type JobResult,
} from "./service-internals";

function emitJobInvalidation(jobId: string) {
  if (typeof prisma.job?.findUnique !== "function") return;
  void prisma.job
    .findUnique({ where: { id: jobId }, select: { teamId: true, createdBy: true, type: true } })
    .then((row) => {
      if (!row || row.type === "archive-extraction-intent") return;
      publishOperationTasksUpdated({
        source: "job",
        teamId: row.teamId,
        ownerUserId: row.createdBy,
      });
    })
    .catch(() => undefined);
}

/**
 * `Job.errorMessage` is persisted verbatim and the operation-task list ships it
 * to the browser as the task's `progress`, so a worker that joins one message
 * per failed item would put an unbounded string in both. Cap it here instead of
 * relying on every call site to remember `.slice()`.
 */
const MAX_JOB_ERROR_MESSAGE = 2000;

/** Recovery already knows the job type. Other terminal writes only have the id. */
export async function scrubTerminalJobPayload(
  job: { id: string; type?: string },
  tx: Pick<Prisma.TransactionClient, "job">,
) {
  if (job.type === undefined || job.type === "quick_service.lifecycle") {
    await scrubQuickServiceJobPayloadSecrets(job.id, tx);
  }
}

function finishableClaim(id: string, workerId: string, attempts: number | undefined, now: Date) {
  const claim = activeJobClaim(id, workerId, attempts);
  return { ...claim, OR: [{ leaseExpiresAt: { gt: now } }, { leaseExpiresAt: null, attempts: 0 }] };
}

export async function heartbeatJob(
  jobId: string,
  workerId: string,
  options: { attempts?: number; leaseMs?: number; progress?: string | null; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const result = await prisma.job.updateMany({
    where: { ...activeJobClaim(jobId, workerId, options.attempts), leaseExpiresAt: { gt: now } },
    data: {
      workerHeartbeatAt: now,
      leaseExpiresAt: futureFrom(now, options.leaseMs ?? DEFAULT_LEASE_MS),
      ...(options.progress !== undefined ? { progress: options.progress } : {}),
    },
  });
  if (result.count > 0 && options.progress) {
    safeRecordJobEvent({ jobId, type: "heartbeat", message: options.progress, workerId });
  }
  return result;
}

export async function completeJob(jobId: string, workerId: string, result?: JobResult, attempts?: number) {
  const now = new Date();
  const storedResult = toJsonDto(result);
  // Commit completion and scrub any quick-service install credentials atomically
  // (matching failJob/failJobTerminal/cancelJob) so a crash between writes cannot
  // leave secrets behind in a completed job payload.
  const updated = await runJobTx(async (tx) => {
    const res = await tx.job.updateMany({
      where: finishableClaim(jobId, workerId, attempts, now),
      data: {
        status: JobStatus.COMPLETED,
        result: storedResult ?? Prisma.JsonNull,
        completedAt: now,
        workerHeartbeatAt: now,
        leaseExpiresAt: null,
        progress: "100%",
      },
    });
    if (res.count > 0) {
      await scrubTerminalJobPayload({ id: jobId }, tx);
    }
    return res;
  });
  if (updated.count > 0) {
    safeRecordJobEvent({
      jobId,
      type: "completed",
      message: encodeStructuredMessage({ code: "jobEventsDialog.message.completed" }),
      workerId,
      ...(storedResult ? { payload: storedResult } : {}),
    });
    emitJobInvalidation(jobId);
  }
  return updated;
}

function runJobTx<T>(fn: (db: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  if (typeof prisma.$transaction === "function") {
    return prisma.$transaction((tx) => fn(tx));
  }
  return fn(prisma);
}

export async function failJob(
  jobId: string,
  workerId: string,
  errorMessage: string,
  options: { attempts?: number; retryAfterMs?: number; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    select: { attempts: true, maxAttempts: true },
  });
  if (!job) return { count: 0 };
  const canRetry = job.attempts < job.maxAttempts;
  const message = errorMessage.slice(0, MAX_JOB_ERROR_MESSAGE);
  const applyTransition = async (db: Pick<Prisma.TransactionClient, "job">) => {
    const updated = await db.job.updateMany({
      where: finishableClaim(jobId, workerId, options.attempts, now),
      data: {
        status: canRetry ? JobStatus.PENDING : JobStatus.FAILED,
        errorMessage: message,
        availableAt: canRetry ? futureFrom(now, options.retryAfterMs ?? 30_000) : undefined,
        completedAt: canRetry ? null : now,
        workerId: null,
        workerHeartbeatAt: null,
        leaseExpiresAt: null,
      },
    });
    if (!canRetry && updated.count > 0) {
      await scrubTerminalJobPayload({ id: jobId }, db);
    }
    return updated;
  };
  const updated = canRetry ? await applyTransition(prisma) : await runJobTx(applyTransition);
  if (updated.count > 0) {
    safeRecordJobEvent({
      jobId,
      type: canRetry ? "retrying" : "failed",
      message,
      level: canRetry ? "warn" : "error",
      workerId,
      payload: { attempts: job.attempts, maxAttempts: job.maxAttempts },
    });
    emitJobInvalidation(jobId);
  }
  return updated;
}

export async function failJobTerminal(
  jobId: string,
  workerId: string,
  errorMessage: string,
  options: { attempts?: number; now?: Date; result?: unknown } = {},
) {
  const now = options.now ?? new Date();
  const storedResult = toJsonDto(options.result) as Prisma.InputJsonValue | undefined;
  const updated = await runJobTx(async (tx) => {
    const result = await tx.job.updateMany({
      where: finishableClaim(jobId, workerId, options.attempts, now),
      data: {
        status: JobStatus.FAILED,
        ...(storedResult !== undefined ? { result: storedResult } : {}),
        errorMessage: errorMessage.slice(0, MAX_JOB_ERROR_MESSAGE),
        completedAt: now,
        workerId: null,
        workerHeartbeatAt: null,
        leaseExpiresAt: null,
        progress: null,
      },
    });
    if (result.count > 0) {
      await scrubTerminalJobPayload({ id: jobId }, tx);
    }
    return result;
  });
  if (updated.count > 0) {
    safeRecordJobEvent({
      jobId,
      type: "failed",
      message: errorMessage.slice(0, MAX_JOB_ERROR_MESSAGE),
      level: "error",
      workerId,
      ...(storedResult ? { payload: storedResult } : {}),
    });
    emitJobInvalidation(jobId);
  }
  return updated;
}

type CancellationSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/** The transaction owner calls afterCommit only once the domain transition has committed. */
export async function cancelJobInTx(
  tx: Prisma.TransactionClient,
  jobId: string,
  owner: CancellationSession | { detailTeamId: string | null },
  expected?: Prisma.JobWhereInput,
) {
  const now = new Date();
  const scope = "detailTeamId" in owner ? { teamId: owner.detailTeamId } : teamWhere(owner);
  const { count } = await tx.job.updateMany({
    where: {
      id: jobId,
      status: { in: [JobStatus.PENDING, JobStatus.RUNNING] },
      ...(expected ? { AND: [scope, expected] } : scope),
    },
    data: {
      status: JobStatus.CANCELLED,
      cancelledAt: now,
      completedAt: now,
      progress: null,
      workerId: null,
      workerHeartbeatAt: null,
      leaseExpiresAt: null,
    },
  });
  if (count) {
    await scrubTerminalJobPayload({ id: jobId }, tx);
    await recordJobEventWithClient({
      jobId,
      type: "cancelled",
      message: encodeStructuredMessage({ code: "jobEventsDialog.message.cancelled" }),
    }, tx);
  }
  return { count, afterCommit: () => { if (count) emitJobInvalidation(jobId); } };
}

export async function cancelJob(jobId: string, session: CancellationSession, expected?: Prisma.JobWhereInput) {
  const { count, afterCommit } = await runJobTx(tx => cancelJobInTx(tx, jobId, session, expected));
  afterCommit();
  return { count };
}
