import type { Job, Prisma } from "@prisma/client";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { cancelJobInTx } from "./service-lifecycle";

type JobClient = Pick<Prisma.TransactionClient, "job">;
export type JobDetail = { id: string; teamId: string | null; jobId: string | null };
type Executor = { type: string; payloadKey: string };

export const activeAttempt = { status: { in: ["PENDING", "RUNNING"] } } satisfies Prisma.JobWhereInput;

/** A lease-expired last attempt cannot resume work. An earlier attempt can still be reclaimed. */
export function runnableAttempt(db: JobClient, now = new Date()): Prisma.JobWhereInput {
  const retryable = { lt: db.job.fields.maxAttempts };
  return {
    OR: [
      { status: "PENDING", attempts: retryable },
      { status: "RUNNING", OR: [{ leaseExpiresAt: { gte: now } }, { attempts: retryable }] },
    ],
  };
}

// compat(remove by 2027-03-31): pre-link writers identify the detail only in the payload.
// Validate the same identity on a linked job so an invalid link can never cancel unrelated work.
function executorIdentity(detail: JobDetail, executor: Executor): Prisma.JobWhereInput {
  return {
    ...(detail.jobId != null && { id: detail.jobId }),
    type: executor.type,
    teamId: detail.teamId ?? null,
    payload: { path: [executor.payloadKey], equals: detail.id },
  };
}

export function findDetailExecutor(
  db: JobClient, detail: JobDetail, executor: Executor, eligibility: Prisma.JobWhereInput = activeAttempt,
) {
  return db.job.findFirst({
    where: { ...eligibility, ...executorIdentity(detail, executor) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
}

// compat(remove by 2027-03-31): pin the only possible backfill before remote side effects.
// A dispatch may already be terminal while its transfer is still running.
export async function findBackfillCandidate(detail: JobDetail & { createdAt: Date }, executor: Executor) {
  if (detail.jobId !== null) return null;
  const matches = await prisma.job.findMany({
    where: { ...executorIdentity(detail, executor), createdAt: { gte: detail.createdAt } },
    select: { id: true }, take: 2,
  });
  return matches.length === 1 ? matches[0]!.id : null;
}

/** The worker has parsed the payload and loaded the detail by that exact id. */
export function ownsJobDetail(job: Pick<Job, "id" | "teamId">, detail: JobDetail) {
  return (detail.jobId == null || detail.jobId === job.id) && (job.teamId ?? null) === (detail.teamId ?? null);
}

// compat(remove by 2027-03-31): an older writer can enqueue a retry without replacing the terminal link.
export async function adoptOrVerifyDetailExecutor(
  job: Job, detail: JobDetail & { createdAt: Date }, executor: Executor & { table: Prisma.Sql },
) {
  if (ownsJobDetail(job, detail)) return true;
  if (!detail.jobId || job.teamId !== detail.teamId || job.createdAt < detail.createdAt) return false;
  return prisma.$transaction(async tx => {
    // Lock both attempts in a stable order before touching the detail. Check identity
    // and eligibility in a fresh snapshot after any concurrent settlement commits.
    await tx.$queryRaw`SELECT id FROM jobs WHERE id IN (${detail.jobId}, ${job.id}) ORDER BY id FOR NO KEY UPDATE`;
    const previous = await tx.job.findFirst({
      where: {
        ...executorIdentity(detail, executor),
        status: { in: ["COMPLETED", "FAILED", "CANCELLED"] },
        createdAt: { lte: job.createdAt },
      },
      select: { id: true },
    });
    if (!previous) return false;
    // A retry writer may still be holding the detail while it queues another
    // attempt. Wait for it before taking the snapshot that proves uniqueness.
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM ${executor.table} WHERE id = ${detail.id} AND "jobId" = ${previous.id}
        AND "teamId" IS NOT DISTINCT FROM ${detail.teamId}::text AND "createdAt" = ${detail.createdAt}
        AND status IN ('PENDING', 'RUNNING') FOR NO KEY UPDATE`;
    if (!locked.length) return false;
    const active = await tx.job.findMany({
      where: {
        ...executorIdentity({ ...detail, jobId: null }, executor),
        ...activeAttempt, createdAt: { gte: detail.createdAt },
      },
      select: { id: true, status: true, workerId: true, attempts: true }, take: 2,
    });
    const [current] = active;
    if (active.length !== 1 || current?.id !== job.id || current.status !== job.status
      || current.workerId !== job.workerId || current.attempts !== job.attempts) return false;
    // Changing the link alone must preserve updatedAt (pause and retry fences).
    const changed = await tx.$executeRaw`
      UPDATE ${executor.table} SET "jobId" = ${job.id}
      WHERE id = ${detail.id} AND "jobId" = ${previous.id}`;
    return changed === 1;
  });
}

// compat(remove by 2027-03-31): the backfill may attach this very job between the read and the worker CAS.
export function currentDetailAttempt(jobId: string) {
  return { OR: [{ jobId }, { jobId: null }] };
}

/** Lock in worker order (job, then detail). Only a winning detail CAS can cancel its executor. */
export async function cancelDetailExecutor<T>(
  detail: JobDetail, executor: Executor, session: TeamSession | undefined,
  transition: (tx: Prisma.TransactionClient) => Promise<T | null>,
) {
  const { result, cancellation } = await prisma.$transaction(async tx => {
    const job = await findDetailExecutor(tx, detail, executor);
    if (job) await tx.$queryRaw`SELECT id FROM jobs WHERE id = ${job.id} FOR NO KEY UPDATE`;
    const result = await transition(tx);
    const owner = session ?? { detailTeamId: detail.teamId };
    const cancellation = job && result !== null
      ? await cancelJobInTx(tx, job.id, owner, executorIdentity(detail, executor))
      : null;
    return { result, cancellation };
  });
  cancellation?.afterCommit();
  return result;
}
