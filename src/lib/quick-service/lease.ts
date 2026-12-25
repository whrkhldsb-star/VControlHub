import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { DB_UTC_CLOCK_NOW } from "@/lib/db/utc-now";
import { activeJobClaim } from "@/lib/job/claim-context";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";

/**
 * The job attempt a queued lifecycle operation runs under. Once its lease is lost the job can be failed and a new
 * operation for the same service can start elsewhere: from then on this attempt must not stop, remove or replace a
 * container, nor write the service's state or an audit entry about it.
 */
export type QuickServiceLease = {
  jobId: string;
  workerId: string;
  /** Attempt number the job was claimed with (falls back to the worker's bound claim). */
  attempts?: number;
  /** Aborted the moment the lease can no longer be renewed. */
  signal: AbortSignal;
};

/** Throw the lease's own error if it is already known to be lost. */
export function throwIfQuickServiceLeaseLost(lease: QuickServiceLease | undefined) {
  if (lease?.signal.aborted) throw lease.signal.reason ?? new LeaseLostError(lease.jobId);
}

/**
 * In a failure path: if the attempt lost its job, rethrow that instead of recording the failure, rolling back or
 * restoring anything. Another operation may own the service by now; the stuck-install sweep reconciles the row.
 */
export function rethrowIfQuickServiceLeaseLost(error: unknown, lease: QuickServiceLease | undefined) {
  throwIfQuickServiceLeaseLost(lease);
  if (error instanceof LeaseLostError) throw error;
}

/**
 * Lock the job row for the rest of the transaction, provided this attempt still holds an unexpired lease on it. A
 * claim by another worker waits for this transaction, so whatever is written under the lock is written by the owner.
 */
export async function lockQuickServiceLease(tx: Prisma.TransactionClient, lease: QuickServiceLease) {
  throwIfQuickServiceLeaseLost(lease);
  const claim = activeJobClaim(lease.jobId, lease.workerId, lease.attempts);
  const owned = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM jobs WHERE id = ${claim.id} AND "workerId" = ${claim.workerId}
      AND attempts = ${claim.attempts} AND status = 'RUNNING' AND "leaseExpiresAt" > ${DB_UTC_CLOCK_NOW} FOR UPDATE`;
  if (!owned.length) throw new LeaseLostError(lease.jobId);
  throwIfQuickServiceLeaseLost(lease);
}

/** Before a destructive Docker step (stop, remove, rename, create): still the owner, or stop here. */
export async function assertQuickServiceLease(lease: QuickServiceLease | undefined) {
  if (!lease) return;
  throwIfQuickServiceLeaseLost(lease);
  await prisma.$transaction((tx) => lockQuickServiceLease(tx, lease));
}

/** Write service state (or an audit entry) only while the attempt holds its job; the job row stays locked to commit. */
export async function withQuickServiceLease<T>(
  lease: QuickServiceLease | undefined,
  write: (db: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if (!lease) return write(prisma);
  return prisma.$transaction(async (tx) => {
    await lockQuickServiceLease(tx, lease);
    return write(tx);
  });
}
