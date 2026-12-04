import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import type { CostCategory, CostSnapshotRecord } from "./types";
import { toSnapshot } from "./service-internals";
import { toJsonValue } from "@/lib/db/json";
import { appTimeZoneDateKey } from "@/lib/datetime/time-zone";

export const DIRTY_DAY_PREFIX = "cost.snapshot.dirty.";

/** Commit invalidation with the ledger change, including deletion and both dates of a move. */
export async function markCostDaysChanged(tx: Prisma.TransactionClient, days: string[]) {
	const closed = [...new Set(days)].filter(day => day <= appTimeZoneDateKey()).sort();
	if (closed.length) await tx.$executeRaw`INSERT INTO settings (key, value, "updatedAt")
		SELECT ${DIRTY_DAY_PREFIX} || day, ${randomUUID()}, CURRENT_TIMESTAMP FROM unnest(ARRAY[${Prisma.join(closed)}]::text[]) AS d(day)
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt"`;
}

export interface SnapshotWriteInput { snapshotDate: Date; totalAmount: string; byCategory: Record<CostCategory, string>; entryCount: number; }
export async function upsertDailySnapshot(input: SnapshotWriteInput, db: Prisma.TransactionClient = prisma, closed = false): Promise<CostSnapshotRecord> {
	const total = new Prisma.Decimal(input.totalAmount).toDecimalPlaces(2);
	if (!total.isFinite()) throw new RangeError("Invalid cost snapshot total");
	// Decimal(14,2) is shared with older releases. Preserve the exact amount
	// in the existing JSON column whenever the indexed-day row exceeds it.
	const bounded = total.clamp("-999999999999.99", "999999999999.99");
	const byCategory = total.equals(bounded) ? input.byCategory : { ...input.byCategory, exactTotalAmount: total.toFixed(2) };
	const data = { totalAmount: bounded, byCategory: toJsonValue({ ...byCategory, ...(closed && { closedDay: true }) }), entryCount: input.entryCount };
	const snap = await db.costSnapshot.upsert({ where: { snapshotDate: input.snapshotDate }, create: { snapshotDate: input.snapshotDate, ...data }, update: data });
	return toSnapshot(snap);
}
