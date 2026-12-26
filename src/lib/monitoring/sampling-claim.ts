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
const MAX_PRUNE_BATCHES = 10;

/** Each batch releases the claim row for heartbeats. The next tick resumes from the rows still past the cutoff. */
export async function pruneSampleBatches(
  claim: SamplingClaim | undefined,
  remove: (tx: Prisma.TransactionClient, limit: number) => Promise<{ count: number }>,
) {
  let count = 0;
  for (let batch = 0; batch < MAX_PRUNE_BATCHES; batch++) {
    claim?.signal.throwIfAborted();
    const removed = await withSamplingClaim(claim, tx => remove(tx, PRUNE_BATCH_SIZE));
    count += removed.count;
    if (removed.count < PRUNE_BATCH_SIZE) break;
  }
  return { count };
}
