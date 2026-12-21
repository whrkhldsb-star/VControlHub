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

/** The linked executor, checked against the detail it names so a wrong link can never cancel unrelated work. */
function executorIdentity(detail: JobDetail & { jobId: string }, executor: Executor): Prisma.JobWhereInput {
  return {
    id: detail.jobId,
    type: executor.type,
    teamId: detail.teamId ?? null,
    payload: { path: [executor.payloadKey], equals: detail.id },
  };
}

/** An unlinked detail has no executor: every writer links the job it enqueues in the same transaction. */
export async function findDetailExecutor(
  db: JobClient, detail: JobDetail, executor: Executor, eligibility: Prisma.JobWhereInput = activeAttempt,
) {
  const { jobId } = detail;
  if (jobId === null) return null;
  return db.job.findFirst({ where: { ...eligibility, ...executorIdentity({ ...detail, jobId }, executor) }, select: { id: true } });
}

/** The worker has parsed the payload and loaded the detail by that exact id. */
export function ownsJobDetail(job: Pick<Job, "id" | "teamId">, detail: JobDetail) {
  return detail.jobId === job.id && (job.teamId ?? null) === (detail.teamId ?? null);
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
      ? await cancelJobInTx(tx, job.id, owner, executorIdentity({ ...detail, jobId: job.id }, executor))
      : null;
    return { result, cancellation };
  });
  cancellation?.afterCommit();
  return result;
}
