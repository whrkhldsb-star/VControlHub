/**
 * Backup service — policy / failure-summary aggregation
 *
 * Pure functions over an in-memory record list. No prisma, no I/O.
 * Consumes `BackupRecordForSummary` and produces a `BackupPolicySummary`
 * (or a `BackupFailureSummaryItem[]`) without touching the DB.
 */
import { decodeStructuredMessage } from "@/lib/i18n/structured-message";
import type {
  BackupFailureSummaryItem,
  BackupPolicySummary,
  BackupRecordForSummary,
} from "./service-types";
import { isBackupType } from "./service-types";
import { hasOffsiteFailure } from "./offsite-status";
import { exportInteger } from "@/lib/system/export-serialization";

type BackupFailureCategory = BackupFailureSummaryItem["category"];

export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_KEEP_LATEST_PER_TYPE = 3;

// Ordered identically for the in-memory and PostgreSQL summaries.
export const FAILURE_CATEGORIES: ReadonlyArray<[BackupFailureCategory, RegExp]> = [
  ["permission", /permission|denied|readonly|read-only|只读|权限|eacces|eperm/],
  ["path", /路径|path|portable|traversal|invalid/],
  ["timeout", /timeout|timed out|超时/],
  ["missing", /no such file|enoent|not found|不存在|missing/],
  ["storage", /no space|enospc|disk|write|写入|空间|磁盘/],
  ["script", /exit code|exited with code|command failed|backup\.sh|restore-db\.sh|脚本|execution failed/],
];

export function parseBackupSizeBytes(value: BackupRecordForSummary["fileSize"]) {
  // Match the database summary's treatment of missing and malformed legacy sizes.
  if (value == null || !/^\d+$/.test(String(value).trim())) return BigInt(0);
  return BigInt(value);
}

export const BACKUP_FAILURE_CODES: Record<string, BackupFailureCategory> = {
  "backend.stored.backupTimeout": "timeout",
  "backend.stored.backupWorkerLost": "timeout",
  "backend.execution.ownerInactive": "permission",
};

function classifyBackupFailure(message: string | null | undefined): BackupFailureCategory {
  const structured = message && decodeStructuredMessage(message);
  if (structured) return BACKUP_FAILURE_CODES[structured.code] ?? "unknown";
  const value = (message || "").toLowerCase();
  return FAILURE_CATEGORIES.find(([, pattern]) => pattern.test(value))?.[0] ?? "unknown";
}

function summarizeBackupFailures(records: BackupRecordForSummary[]): BackupFailureSummaryItem[] {
  const grouped = new Map<BackupFailureCategory, BackupFailureSummaryItem & { latestAt: Date }>();
  for (const record of records) {
    const offsite = hasOffsiteFailure(record);
    if (!offsite && record.status !== "FAILED") continue;
    const category = offsite ? "offsite" : classifyBackupFailure(record.errorMessage);
    const latestAt = record.completedAt ?? record.createdAt;
    const existing = grouped.get(category);
    if (!existing) {
      grouped.set(category, {
        category,
        count: 1,
        latestMessage: record.errorMessage || record.note || null,
        latestRecordPath: record.filePath ?? null,
        latestAt,
      });
      continue;
    }
    existing.count += 1;
    if (latestAt >= existing.latestAt) {
      existing.latestAt = latestAt;
      existing.latestMessage = record.errorMessage || record.note || null;
      existing.latestRecordPath = record.filePath ?? null;
    }
  }

  return Array.from(grouped.values())
    .sort((a, b) => b.count - a.count || b.latestAt.getTime() - a.latestAt.getTime())
    .map(({ latestAt: _latestAt, ...item }) => item);
}

/** "—" while a backup has no recorded size yet (still running or failed early). */
export function formatBackupSize(value: string | number | bigint | null | undefined) {
  if (value == null) return "—";
  const size = Number(value);
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export type BackupRetentionCandidate = {
  id: string;
  type: string;
  filePath: string | null;
  completedAt: Date;
  reason: "older-than-cutoff" | "exceeds-keep-latest" | "failed-expired";
};

export type BackupRetentionPlan = {
  candidates: BackupRetentionCandidate[];
  olderThanDays: number;
  keepLatestPerType: number;
  cutoff: Date;
  oldestKeptByType: Record<string, Date | null>;
};

/**
 * Pure retention planner — given a list of backup records (already shaped
 * for the policy summary), decide which `COMPLETED` records are eligible
 * for automatic cleanup.
 *
 * Rule:
 *   1. Sort each type's `COMPLETED` records by `completedAt` DESC.
 *   2. Always keep the first `keepLatestPerType` per type.
 *   3. Any older record whose `completedAt` is also older than the
 *      `olderThanDays` cutoff is a candidate.
 *   4. Records with `keepLatestPerType = 0` (i.e. "keep nothing") are
 *      still gated by the cutoff — cutoff is a safety floor so a single
 *      run can never delete brand-new backups.
 *
 * Default values match the existing 30-day hint surfaced on the
 * `/backups` page (`recordsOlderThan30Days`) plus a 3-per-type keep.
 */
export function pruneOldBackupRecords(
  records: BackupRecordForSummary[],
  options: { olderThanDays?: number; keepLatestPerType?: number; now?: Date } = {},
): BackupRetentionPlan {
  const olderThanDays = options.olderThanDays ?? DEFAULT_RETENTION_DAYS;
  const keepLatestPerType = options.keepLatestPerType ?? DEFAULT_KEEP_LATEST_PER_TYPE;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - olderThanDays * 24 * 60 * 60 * 1000);

  const candidates: BackupRetentionCandidate[] = [];
  const oldestKeptByType: Record<string, Date | null> = {};

  const byType = new Map<string, BackupRecordForSummary[]>();
  for (const record of records) {
    if (record.status !== "COMPLETED") continue;
    if (!isBackupType(record.type)) continue;
    const list = byType.get(record.type) ?? [];
    list.push(record);
    byType.set(record.type, list);
  }

  for (const [type, list] of byType) {
    const sorted = [...list].sort((a, b) => {
      const aAt = a.completedAt ?? a.createdAt;
      const bAt = b.completedAt ?? b.createdAt;
      return bAt.getTime() - aAt.getTime();
    });
    const oldestKept = sorted[keepLatestPerType - 1];
    oldestKeptByType[type] = oldestKept ? (oldestKept.completedAt ?? oldestKept.createdAt) ?? null : null;
    for (const record of sorted.slice(keepLatestPerType)) {
      const completedAt = record.completedAt ?? record.createdAt;
      if (completedAt >= cutoff) continue;
      candidates.push({
        id: record.id,
        type: record.type,
        filePath: record.filePath ?? null,
        completedAt,
        reason: "exceeds-keep-latest",
      });
    }
  }

  // Stable sort: oldest first (FIFO cleanup) then by id for determinism.
  candidates.sort((a, b) => a.completedAt.getTime() - b.completedAt.getTime() || a.id.localeCompare(b.id));

  return { candidates, olderThanDays, keepLatestPerType, cutoff, oldestKeptByType };
}

export function summarizeBackupPolicy(records: BackupRecordForSummary[] & { policySummary?: BackupPolicySummary }, now?: Date): BackupPolicySummary {
  // A history page contains a bounded list and its database-wide policy
  // summary. Ordinary arrays (and explicit point-in-time calls) use the reducer.
  if (records.policySummary && now === undefined) return records.policySummary;
  const cutoff = new Date((now?.getTime() ?? Date.now()) - 30 * 24 * 60 * 60 * 1000);
  const byType: BackupPolicySummary["byType"] = {
    DATABASE: { count: 0, sizeBytes: 0 },
    FILES: { count: 0, sizeBytes: 0 },
    FULL: { count: 0, sizeBytes: 0 },
  };
  let completedRecords = 0;
  const failureSummary = summarizeBackupFailures(records);
  let runningRecords = 0;
  let totalCompletedSizeBytes = BigInt(0);
  let latestCompletedAt: Date | null = null;
  let oldestCompletedAt: Date | null = null;
  let recordsOlderThan30Days = 0;
  let largestCompleted: BackupPolicySummary["largestCompleted"] = null;

  for (const record of records) {
    if (record.status === "RUNNING" || record.status === "PENDING") runningRecords += 1;
    if (record.status !== "COMPLETED") continue;

    completedRecords += 1;
    const sizeBytes = parseBackupSizeBytes(record.fileSize);
    totalCompletedSizeBytes += sizeBytes;
    if (isBackupType(record.type)) {
      const group = byType[record.type];
      group.count += 1;
      group.sizeBytes = exportInteger(BigInt(group.sizeBytes) + sizeBytes);
    }
    if (!largestCompleted || sizeBytes > BigInt(largestCompleted.sizeBytes)) {
      largestCompleted = { type: record.type, filePath: record.filePath ?? null, sizeBytes: exportInteger(sizeBytes) };
    }

    const completedAt = record.completedAt ?? record.createdAt;
    if (!latestCompletedAt || completedAt > latestCompletedAt) latestCompletedAt = completedAt;
    if (!oldestCompletedAt || completedAt < oldestCompletedAt) oldestCompletedAt = completedAt;
    if (completedAt < cutoff) recordsOlderThan30Days += 1;
  }

  return {
    totalRecords: records.length,
    completedRecords,
    failedRecords: failureSummary.reduce((total, item) => total + item.count, 0),
    runningRecords,
    totalCompletedSizeBytes: exportInteger(totalCompletedSizeBytes),
    latestCompletedAt,
    oldestCompletedAt,
    recordsOlderThan30Days,
    byType,
    failureSummary,
    largestCompleted,
  };
}
