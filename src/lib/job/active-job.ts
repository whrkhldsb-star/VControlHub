import type { Prisma } from "@prisma/client";
import { acquireAdvisoryLock, tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { jobClaimsAllowed } from "./drain";
import { enqueueJob } from "./service";

/** Use the caller's transaction when the enqueue lock is transaction-scoped. */
// eslint-disable-next-line no-restricted-syntax -- the shared one
export async function hasActiveJob(type: string, db: Pick<Prisma.TransactionClient, "job"> = prisma) {
  const existing = await db.job.findFirst({
    where: { type, status: { in: ["PENDING", "RUNNING"] } },
    select: { id: true },
  });
  return Boolean(existing);
}

/** Hold the session lock through the insert. A busy scheduler can still claim an older tick. */
export async function enqueueTickIfIdle(input: {
  type: string;
  title: string;
  priority: number;
  maxAttempts: number;
  lockNamespace: string;
  waitForLock?: boolean;
}, reason: string) {
  const { lockNamespace, waitForLock, ...job } = input;
  const acquire = waitForLock ? acquireAdvisoryLock : tryAcquireAdvisoryLock;
  const release = await acquire(lockNamespace, "global");
  if (!release) return false;
  try {
    if (await hasActiveJob(job.type) || !jobClaimsAllowed()) return false;
    await enqueueJob({ ...job, payload: { reason, requestedAt: new Date().toISOString() } });
    return true;
  } finally {
    await release();
  }
}
