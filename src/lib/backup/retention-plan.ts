import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { exportInteger } from "@/lib/system/export-serialization";
import { DEFAULT_RETENTION_DAYS, parseBackupSizeBytes, pruneOldBackupRecords } from "./service-policy";

type Policy = { olderThanDays?: number; keepLatestPerType?: number };

/** Preview and execution share the same clock, ordering, and rules for unfinished removals. */
export async function loadRetentionPlan(scope: Prisma.BackupRecordWhereInput, policy: Policy) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - (policy.olderThanDays ?? DEFAULT_RETENTION_DAYS) * 86_400_000);
  const records = await prisma.backupRecord.findMany({
    where: {
      ...scope,
      OR: [
        { status: { in: ["FAILED", "VOIDED"] }, createdAt: { lt: cutoff } },
        { status: { in: ["COMPLETED", "PRUNING"] } },
      ],
    },
    select: {
      id: true, type: true, status: true, filePath: true, fileSize: true,
      completedAt: true, createdAt: true, updatedAt: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  const plan = pruneOldBackupRecords(records, { ...policy, now });
  for (const record of records) {
    if (record.status !== "PRUNING" && record.status !== "FAILED" && record.status !== "VOIDED") continue;
    if (record.status !== "PRUNING" && record.createdAt >= plan.cutoff) continue;
    plan.candidates.push({
      id: record.id, type: record.type, filePath: record.filePath,
      completedAt: record.completedAt ?? record.createdAt, reason: "failed-expired",
    });
  }
  return { plan, observed: new Map(records.map(record => [record.id, record])) };
}

export async function previewPlatformRetention(policy: Policy) {
  const { plan, observed } = await loadRetentionPlan({ teamId: null }, policy);
  const counts = { COMPLETED: 0, FAILED: 0, VOIDED: 0, PRUNING: 0 };
  let bytes = BigInt(0);
  const files = new Set<string>();
  for (const candidate of plan.candidates) {
    const record = observed.get(candidate.id)!;
    counts[record.status as keyof typeof counts]++;
    if (!files.has(record.filePath)) {
      files.add(record.filePath);
      bytes += parseBackupSizeBytes(record.fileSize);
    }
  }
  return { counts, total: plan.candidates.length, bytes: exportInteger(bytes) };
}
