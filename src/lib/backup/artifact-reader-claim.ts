import type { BackupRecord } from "@prisma/client";
import { getLockKeys, lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";

// The offsite uploader holds a session lock in this same namespace while using the file.
const ARTIFACT = "platform-backup-artifact";
export const JOBS_READING_A_BACKUP = ["backup.drill", "backup.restore", "backup.offsite-sync"];

export function lockBackupReaderAdmission(tx: Parameters<typeof lockForTransaction>[0], id: string) {
	return lockForTransaction(tx, ARTIFACT, id);
}

/** A committed PRUNING claim bars new readers; a committed reader bars this claim until terminal. */
export function claimIdleBackupForPruning(record: Pick<BackupRecord, "id" | "status" | "updatedAt">) {
	return prisma.$transaction(async tx => {
		const { k1, k2 } = getLockKeys(ARTIFACT, record.id);
		const [lock] = await tx.$queryRaw<{ held: boolean }[]>`SELECT pg_try_advisory_xact_lock(${k1}::int, ${k2}::int) AS held`;
		if (!lock?.held) return false;
		const readers = await tx.job.count({ where: {
			type: { in: JOBS_READING_A_BACKUP }, status: { in: ["PENDING", "RUNNING"] }, payload: { path: ["backupId"], equals: record.id },
		} });
		if (readers) return false;
		return (await tx.backupRecord.updateMany({
			where: { id: record.id, status: record.status, updatedAt: record.updatedAt }, data: { status: "PRUNING" },
		})).count === 1;
	});
}
