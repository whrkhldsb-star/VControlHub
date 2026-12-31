import type { BackupRecord, Prisma } from "@prisma/client";
import { acquireAdvisoryLock, getLockKeys, lockForTransaction, tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";

// A drill and an upload can read the same immutable archive. Only pruning must exclude all three operations.
const UPLOAD = "platform-backup-artifact";
const DRILL_READER = "platform-backup-drill-reader";
const DRILL_ADMISSION = "platform-backup-drill-admission";
export const JOBS_READING_A_BACKUP = ["backup.drill", "backup.offsite-sync"];

export function tryLockBackupUpload(id: string) {
  return tryAcquireAdvisoryLock(UPLOAD, id);
}

/** Serialize duplicate requests without waiting for a running drill to finish. */
export function lockBackupReaderAdmission(tx: Parameters<typeof lockForTransaction>[0], id: string) {
  return lockForTransaction(tx, DRILL_ADMISSION, id);
}

/** A running drill can outlive its terminal job row. The physical reader owns this lock. */
export function lockBackupArtifactReader(id: string) {
  return acquireAdvisoryLock(DRILL_READER, id, { shared: true });
}

/** A committed PRUNING claim bars new readers; a committed reader bars this claim until terminal. */
export function claimIdleBackupForPruning(record: Pick<BackupRecord, "id" | "status" | "updatedAt">, signal?: AbortSignal, scope?: Prisma.BackupRecordWhereInput) {
  return prisma.$transaction(async tx => {
    const upload = getLockKeys(UPLOAD, record.id);
    const reader = getLockKeys(DRILL_READER, record.id);
    const admission = getLockKeys(DRILL_ADMISSION, record.id);
    const [lock] = await tx.$queryRaw<{ held: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(${upload.k1}::int, ${upload.k2}::int)
         AND pg_try_advisory_xact_lock(${reader.k1}::int, ${reader.k2}::int)
         AND pg_try_advisory_xact_lock(${admission.k1}::int, ${admission.k2}::int) AS held`;
    signal?.throwIfAborted();
    if (!lock?.held) return false;
    const readers = await tx.job.count({ where: {
      type: { in: JOBS_READING_A_BACKUP }, status: { in: ["PENDING", "RUNNING"] }, payload: { path: ["backupId"], equals: record.id },
    } });
    signal?.throwIfAborted();
    if (readers) return false;
    const claimed = await tx.backupRecord.updateMany({
      where: { ...scope, id: record.id, status: record.status, updatedAt: record.updatedAt }, data: { status: "PRUNING" },
    });
    signal?.throwIfAborted(); // Roll back if the row lock outlasted the lease.
    return claimed.count === 1;
  });
}
