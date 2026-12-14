import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { DB_UTC_CLOCK_NOW } from "@/lib/db/utc-now";
import type { Claim } from "./claim-context";
import { LeaseLostError } from "./heartbeat-runner";

export async function lockJobAttempt(tx: Prisma.TransactionClient, { id, workerId, attempts }: Claim) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM jobs WHERE id = ${id}
    AND "workerId" = ${workerId} AND attempts = ${attempts} AND status = 'RUNNING'
    AND "leaseExpiresAt" > ${DB_UTC_CLOCK_NOW} FOR UPDATE`;
  if (!rows.length) throw new LeaseLostError(id);
}

/** Serialize a short domain write with cancellation and reclaim. */
export function writeJobCheckpoint<T>(
  claim: Claim, signal: AbortSignal, write: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return prisma.$transaction(async tx => {
    signal.throwIfAborted();
    await lockJobAttempt(tx, claim);
    signal.throwIfAborted();
    const result = await write(tx);
    signal.throwIfAborted();
    return result;
  });
}
