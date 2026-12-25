import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { appTimeZoneDateKey } from "@/lib/datetime/time-zone";

export const DIRTY_DAY_PREFIX = "cost.snapshot.dirty.";

/** Commit invalidation with the ledger change, including deletion and both dates of a move. */
export async function markCostDaysChanged(tx: Prisma.TransactionClient, days: string[]) {
  const closed = [...new Set(days)].filter(day => day <= appTimeZoneDateKey()).sort();
  if (closed.length) await tx.$executeRaw`INSERT INTO settings (key, value, "updatedAt")
    SELECT ${DIRTY_DAY_PREFIX} || day, ${randomUUID()}, CURRENT_TIMESTAMP FROM unnest(ARRAY[${Prisma.join(closed)}]::text[]) AS d(day)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt"`;
}
