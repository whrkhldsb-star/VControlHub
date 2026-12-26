import { rm } from "node:fs/promises";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { claimIdleBackupForPruning } from "./artifact-reader-claim";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";
import { resolveBackupPath } from "./service-types";
import { backupArtifactKey, hasBackupArtifactReference } from "./service-crud";
import { loadRetentionPlan } from "./retention-plan";
import { DEFAULT_KEEP_LATEST_PER_TYPE, DEFAULT_RETENTION_DAYS } from "./service-policy";

const retentionLogger = createLogger("backup-retention");

export type PruneOldBackupRecordsResult = {
  deletedRecords: number;
  filesDeleted: number;
  filesSkipped: number;
  fileErrors: string[];
  cutoff: Date;
  olderThanDays: number;
  keepLatestPerType: number;
  candidateIds: string[];
  oldestKeptByType: Record<string, Date | null>;
};

/**
 * Execute the retention plan. For each candidate:
 *   1. Resolve the file path through `resolveBackupPath` — that function
 *      rejects non-portable paths and absolute / `..` traversal, so we
 *      can only delete artifacts that are within the configured backup
 *      root.
 *   2. Remove the artifact. A missing file counts as removed
 *      (`filesSkipped`); real errors (e.g. EACCES) and paths that do not
 *      resolve go into `fileErrors`.
 *   3. Delete the DB row only once its artifact is gone. A row whose file
 *      could not be removed stays listed and is retried by the next run:
 *      deleting it would leave a backup on disk that nothing lists.
 *
 * Returns a small summary suitable for the durable-job completion
 * payload and the UI toast.
 */
export async function pruneOldBackupRecordsNow(input: {
  olderThanDays?: number;
  keepLatestPerType?: number;
  projectRoot?: string;
  teamId?: string | null;
  /**
   * Only the backups of this schedule (null: only manual backups). Left out,
   * every backup of the customer counts — the explicit cleanup action.
   */
  scheduleId?: string | null;
  /**
   * The platform's own backups: those no customer owns (made in the all-customers view). Only for a caller
   * that acts for the platform; without a customer the call otherwise refuses, so it can never reach
   * every customer's backups.
   */
  platformScope?: boolean;
  /** Optional lease-abort signal from a durable retention worker. */
  signal?: AbortSignal;
} = {}): Promise<PruneOldBackupRecordsResult> {
  input.signal?.throwIfAborted();
  const projectRoot = input.projectRoot || config.app.appDir || process.cwd();
  // Fail closed: without an explicit teamId, never list/delete all tenants'
  // backups (listBackupRecords() with no session uses where:{}).
  const teamId = typeof input.teamId === "string" && input.teamId.trim() ? input.teamId.trim() : null;
  // One schedule's own backups are a boundary of their own. A platform
  // schedule made in the all-customers view has no customer: its retention
  // was refused here on every run and its backups piled up until the disk
  // filled.
  const scheduleOnly = typeof input.scheduleId === "string" && input.scheduleId.trim() !== "";
  if (!teamId && !scheduleOnly && !input.platformScope) {
    retentionLogger.warn("backup retention skipped: teamId required to avoid cross-tenant prune", {
      hasTeamId: Boolean(input.teamId),
    });
    const olderThanDays = input.olderThanDays ?? DEFAULT_RETENTION_DAYS;
    const keepLatestPerType = input.keepLatestPerType ?? DEFAULT_KEEP_LATEST_PER_TYPE;
    return {
      deletedRecords: 0,
      filesDeleted: 0,
      filesSkipped: 0,
      fileErrors: ["teamId required for backup retention"],
      cutoff: new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000),
      olderThanDays,
      keepLatestPerType,
      candidateIds: [],
      oldestKeptByType: {},
    };
  }
  const { plan, observed } = await loadRetentionPlan({
    ...(teamId ? { teamId } : input.platformScope ? { teamId: null } : {}),
    ...(input.scheduleId !== undefined ? { scheduleId: input.scheduleId } : {}),
  }, { olderThanDays: input.olderThanDays, keepLatestPerType: input.keepLatestPerType });

  let filesDeleted = 0;
  let filesSkipped = 0;
  const fileErrors: string[] = [];
  const deletedIds: string[] = [];

  for (const candidate of plan.candidates) {
    input.signal?.throwIfAborted();
    const record = observed.get(candidate.id)!;
    // Commit the claim before touching the filesystem. A worker crash, even
    // after unlink but before DB commit, leaves a resumable, non-retryable row.
    if (!await claimIdleBackupForPruning(record, input.signal)) continue;

    try {
      const artifactKey = backupArtifactKey(record.filePath);
      const outcome = await prisma.$transaction(async (tx) => {
        // Two historical records can share a filename. Serialize their
        // reference checks so the last committed removal unlinks the file.
        await lockForTransaction(tx, "backup-retention-path", artifactKey);
        input.signal?.throwIfAborted();
        const removed = await tx.backupRecord.deleteMany({ where: { id: record.id, status: "PRUNING" } });
        if (!removed.count) return "already-removed";
        const shared = await hasBackupArtifactReference(tx, artifactKey);
        input.signal?.throwIfAborted();
        if (shared) return "shared";
        const fullPath = resolveBackupPath(projectRoot, record.filePath);
        try {
          input.signal?.throwIfAborted();
          await rm(fullPath);
          return "deleted";
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
          throw error;
        }
      });
      if (outcome === "already-removed") continue;
      deletedIds.push(record.id);
      if (outcome === "deleted") filesDeleted++;
      else filesSkipped++;
    } catch (error) {
      input.signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      fileErrors.push(`${candidate.id}: ${message.slice(0, 200)}`);
      retentionLogger.warn("backup retention: cleanup failed", { backupId: record.id, error: message });
    }
  }

  const result: PruneOldBackupRecordsResult = {
    deletedRecords: deletedIds.length,
    filesDeleted,
    filesSkipped,
    fileErrors,
    cutoff: plan.cutoff,
    olderThanDays: plan.olderThanDays,
    keepLatestPerType: plan.keepLatestPerType,
    candidateIds: deletedIds,
    oldestKeptByType: plan.oldestKeptByType,
  };
  retentionLogger.info("backup retention: plan executed", {
    deletedRecords: result.deletedRecords,
    filesDeleted: result.filesDeleted,
    filesSkipped: result.filesSkipped,
    fileErrors: result.fileErrors.length,
    cutoff: result.cutoff.toISOString(),
  });
  return result;
}
