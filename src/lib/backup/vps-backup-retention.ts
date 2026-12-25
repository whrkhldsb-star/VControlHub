import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { removeLocalArchive } from "./vps-backup-artifacts";

const logger = createLogger("vps-backup-retention");
type Scope = { scheduleId: string | null };
const pending = { status: "PRUNING", localDeleteRequestedAt: { not: null } };

async function claimRemoval(id: string, serverId: string, cutoff: Date, scope?: Scope) {
  const record = await prisma.vpsBackupRecord.findFirst({
    where: { id, serverId, ...scope, status: "COMPLETED", completedAt: { lt: cutoff } },
    select: { backupType: true, completedAt: true, localPath: true, offsiteKey: true, offsiteDestination: true },
  });
  if (!record?.completedAt || (record.offsiteKey && !record.offsiteDestination)) return false;

  // Recheck the retention floor in the deciding write. A concurrent sweep
  // may already have removed the newer archive observed by the initial scan.
  const { completedAt, backupType } = record;
  const claimed = await prisma.vpsBackupRecord.updateMany({
    where: {
      id, serverId, ...scope, ...record, status: "COMPLETED",
      job: { isNot: { status: { in: ["PENDING", "RUNNING"] } } },
      server: { vpsBackupRecords: { some: {
        ...scope, backupType, status: "COMPLETED",
        OR: [{ completedAt: { gt: completedAt } }, { completedAt, id: { gt: id } }],
      } } },
    },
    data: { status: "PRUNING", localDeleteRequestedAt: new Date() },
  });
  return claimed.count === 1;
}

async function finishRemoval(id: string) {
  const record = await prisma.vpsBackupRecord.findUnique({
    where: { id, ...pending },
    select: { localPath: true, localDeleteRequestedAt: true },
  });
  if (!record) return false;
  if (record.localPath) removeLocalArchive(record.localPath);

  // Offsite retention alone releases the receipt. If it expired during
  // unlink, there is no surviving artifact and we can remove the row.
  const where = { id, status: "PRUNING", ...record };
  const removed = await prisma.vpsBackupRecord.deleteMany({ where: { ...where, offsiteKey: null } });
  if (removed.count) return true;
  const retained = await prisma.vpsBackupRecord.updateMany({
    where: { ...where, offsiteKey: { not: null } },
    data: { status: "COMPLETED", localPath: null, localDeleteRequestedAt: null, errorMessage: null },
  });
  if (!retained.count) throw new Error("VPS archive changed during local cleanup");
  return true;
}

async function removeCandidate(id: string, claim?: () => Promise<boolean>) {
  const release = await tryAcquireAdvisoryLock("vps-backup-artifact", id);
  if (!release) return false;
  try {
    if (claim && !await claim()) return false;
    return await finishRemoval(id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("VPS local archive cleanup will be retried", { recordId: id, error: message });
    await prisma.vpsBackupRecord.updateMany({
      where: { id, ...pending },
      data: { errorMessage: limitStoredMessage(encodeStructuredMessage({ code: "backend.stored.localPruneFailed", params: { message } }), 500) },
    }).catch(cause => logger.warn("Could not record VPS cleanup failure", { recordId: id, error: String(cause) }));
    return false;
  } finally {
    await release();
  }
}

/** A committed intent survives schedule edits, deletion and a worker restart. */
export async function resumeVpsBackupRemovals(signal?: AbortSignal, serverId?: string, scope?: Scope) {
  const rows = await prisma.vpsBackupRecord.findMany({
    where: { ...pending, ...(serverId && { serverId }), ...scope },
    select: { id: true }, orderBy: [{ updatedAt: "asc" }, { id: "asc" }], take: 100,
  });
  let removed = 0;
  for (const { id } of rows) {
    signal?.throwIfAborted();
    if (await removeCandidate(id)) removed++;
  }
  return removed;
}

export async function pruneOldVpsBackupRecords(serverId: string, retentionDays: number, scope?: Scope): Promise<number> {
  let removed = await resumeVpsBackupRemovals(undefined, serverId, scope);
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const owner = { serverId, ...scope, status: "COMPLETED" };
  const newestPerType = await prisma.vpsBackupRecord.findMany({
    where: owner,
    orderBy: [{ backupType: "asc" }, { completedAt: "desc" }, { id: "desc" }],
    distinct: ["backupType"],
    select: { id: true },
  });
  const candidates = await prisma.vpsBackupRecord.findMany({
    where: {
      ...owner, completedAt: { lt: cutoff },
      OR: [{ localPath: { not: null }, offsiteDestination: { not: null } }, { offsiteKey: null }],
      id: { notIn: newestPerType.map(record => record.id) },
    },
    select: { id: true }, orderBy: [{ completedAt: "asc" }, { id: "asc" }], take: 1000,
  });
  for (const { id } of candidates) {
    if (await removeCandidate(id, () => claimRemoval(id, serverId, cutoff, scope))) removed++;
  }
  return removed;
}
