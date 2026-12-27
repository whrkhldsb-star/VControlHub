import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";

export type SamplingClaim = { jobId: string; workerId: string; attempts: number; signal: AbortSignal };

export function sampleId(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Hold the claim row through the short write so a concurrent reclaim serializes with it. */
export async function checkSamplingClaim(tx: Prisma.TransactionClient, claim?: SamplingClaim) {
  if (!claim) return;
  claim.signal.throwIfAborted();
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM jobs WHERE id = ${claim.jobId}
    AND status = 'RUNNING' AND "workerId" = ${claim.workerId} AND attempts = ${claim.attempts}
    AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`;
  if (!rows.length) throw new LeaseLostError(claim.jobId);
  claim.signal.throwIfAborted();
}

export function withSamplingClaim<T>(claim: SamplingClaim | undefined, write: (tx: Prisma.TransactionClient) => Promise<T>, requireTransaction = false) {
  if (!claim && !requireTransaction) return write(prisma);
  return prisma.$transaction(async (tx) => {
    await checkSamplingClaim(tx, claim);
    const result = await write(tx);
    await checkSamplingClaim(tx, claim);
    return result;
  }, { timeout: 30_000 });
}

const PRUNE_BATCH_SIZE = 2_000;
// Traffic can receive five fleet samples per cleanup tick and a month of history can expire at once.
const MAX_PRUNE_BATCHES = 50;
const PRUNE_BUDGET_MS = 3_000;

/** Each batch releases the claim row for heartbeats. The next tick resumes from the rows still past the cutoff. */
export async function pruneSampleBatches(
  claim: SamplingClaim | undefined,
  remove: (tx: Prisma.TransactionClient, limit: number) => Promise<{ count: number }>,
  oldestExpired: (tx: Prisma.TransactionClient) => Promise<Date | null>,
) {
  let count = 0;
  const deadline = performance.now() + PRUNE_BUDGET_MS;
  for (let batch = 0; batch < MAX_PRUNE_BATCHES; batch++) {
    claim?.signal.throwIfAborted();
    const removed = await withSamplingClaim(claim, async tx => {
      // Always allow one batch. Include commit, connection and claim waits before starting another.
      if (batch > 0 && performance.now() >= deadline) return { count: 0, oldest: await oldestExpired(tx) };
      const { count } = await remove(tx, PRUNE_BATCH_SIZE);
      // A full final batch may have drained the table exactly. Probe the time index once, without counting the backlog.
      const atLimit = batch + 1 === MAX_PRUNE_BATCHES && count === PRUNE_BATCH_SIZE;
      return { count, oldest: atLimit ? await oldestExpired(tx) : null };
    });
    count += removed.count;
    if (removed.oldest) return { count, oldestExpiredAt: removed.oldest.toISOString() };
    if (removed.count < PRUNE_BATCH_SIZE) break;
  }
  return { count, oldestExpiredAt: null };
}

/** An unavailable retention setting leaves the backlog unknown. */
export function samplePruneStatus(pruned: Awaited<ReturnType<typeof pruneSampleBatches>> | null) {
  return {
    pruneBacklog: pruned ? pruned.oldestExpiredAt !== null : null,
    oldestExpiredAt: pruned?.oldestExpiredAt ?? null,
  };
}
