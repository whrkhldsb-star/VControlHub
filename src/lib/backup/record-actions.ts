/**
 * One backup at a time: download the artifact of a completed backup, or delete a finished one with
 * its file. The page offered neither — a backup could only be restored, or left to the retention clean-up.
 *
 * Both reach the backups the caller can list (backupRecordScope) and, for the platform's own backups, which
 * hold every customer, only a current platform administrator (canCreatePlatformBackup). The file is always
 * the one under the backup root that the record names: never a path that leaves it, never a link.
 */
import { lstat, realpath, rm } from "node:fs/promises";
import path from "node:path";

import { prisma } from "@/lib/db";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { claimIdleBackupForPruning } from "./artifact-reader-claim";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { config } from "@/lib/config/env";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { backupDir } from "@/lib/runtime/data-dirs";

import { backupArtifactKey, canCreatePlatformBackup, getBackupRecord, hasBackupArtifactReference } from "./service-crud";
import { backupRecordScope } from "./policy-summary";
import { resolveBackupPath } from "./service-types";

type BackupSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/**
 * States a backup can be deleted in: finished, one way or another, or PRUNING — a deletion (or a retention
 * clean-up) that stopped half way, which this one finishes. Queued and running ones cannot.
 */
export const DELETABLE_BACKUP_STATUSES = ["COMPLETED", "FAILED", "VOIDED", "PRUNING"] as const;

/**
 * Jobs that read a backup's file while they run (job-worker.ts: BACKUP_DRILL_JOB_TYPE,
 * BACKUP_OFFSITE_SYNC_JOB_TYPE; a test keeps the two lists equal): a deletion waits until none is pending or
 * running. Named here rather than imported, so this module does not load the worker.
 */
export { JOBS_READING_A_BACKUP } from "./artifact-reader-claim";

async function loadActionableBackup(id: string, session: BackupSession) {
  const record = await getBackupRecord(id, session);
  if (!record) throw new NotFoundError(t("backend.backup.recordNotFound"));
  // A platform backup holds every customer: it is the platform's to hand out or to delete.
  if (record.teamId === null && !(await canCreatePlatformBackup(session.userId))) {
    throw new ForbiddenError(apiCopy("apiCopy.backup.platformOnly"));
  }
  return record;
}

/**
 * The file a record names, as long as it is a plain file inside the backup root (no link, no escape); null
 * when there is no file.
 */
async function containedArtifact(projectRoot: string, filePath: string) {
  const fullPath = resolveBackupPath(projectRoot, filePath);
  let stat;
  try {
    stat = await lstat(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile()) throw new ValidationError(t("backend.backup.pathNotPortable"));
  const [root, actual] = await Promise.all([realpath(backupDir(projectRoot)), realpath(fullPath)]);
  const relative = path.relative(root, actual);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new ValidationError(t("backend.backup.pathNotPortable"));
  return { fullPath: actual, size: stat.size };
}

/** The artifact of a completed backup, ready to stream. */
export async function openBackupArtifact(input: { id: string; session: BackupSession; projectRoot?: string }) {
  const projectRoot = input.projectRoot || config.app.appDir || process.cwd();
  const record = await loadActionableBackup(input.id, input.session);
  if (record.status !== "COMPLETED") throw new ValidationError(apiCopy("apiCopy.backup.notCompleted"));
  const artifact = await containedArtifact(projectRoot, record.filePath);
  if (!artifact) throw new BusinessError(t("backend.backup.artifactMissing"));
  return { record, ...artifact, fileName: path.basename(record.filePath) };
}

/**
 * Delete a finished backup and, unless another record still names it, its file. The same claim as the
 * retention clean-up: the record turns PRUNING before the disk is touched, and the file goes in the
 * transaction that removes the record, so a crash leaves a row to retry, never a row without its file.
 */
export async function deleteBackupRecord(input: { id: string; session: BackupSession; projectRoot?: string }) {
  const projectRoot = input.projectRoot || config.app.appDir || process.cwd();
  const record = await loadActionableBackup(input.id, input.session);
  if (!(DELETABLE_BACKUP_STATUSES as readonly string[]).includes(record.status)) {
    throw new ValidationError(apiCopy("apiCopy.backup.deleteActive"));
  }
  const scope = backupRecordScope(input.session).where;
  if (!await claimIdleBackupForPruning(record, undefined, scope)) throw new ConflictError(apiCopy("apiCopy.backup.busy"));

  const artifactKey = backupArtifactKey(record.filePath);
  // Should this fail, the record stays PRUNING: the file may already be gone, so it is never shown as a
  // usable backup again, and deleting it again (or the retention clean-up) finishes the job.
  const outcome = await prisma.$transaction(async (tx) => {
    // Two records can name one file: their removals take turns, and the last one removes the file.
    await lockForTransaction(tx, "backup-retention-path", artifactKey);
    const removed = await tx.backupRecord.deleteMany({ where: { ...scope, id: record.id, status: "PRUNING" } });
    if (!removed.count) return "already-removed" as const;
    if (await hasBackupArtifactReference(tx, artifactKey)) return "shared" as const;
    // No file (a failed or voided backup may have none): the record goes all the same.
    const artifact = await containedArtifact(projectRoot, record.filePath);
    if (!artifact) return "missing" as const;
    await rm(artifact.fullPath);
    return "deleted" as const;
  });
  publishOperationTasksUpdated({ source: "backup", teamId: record.teamId ?? null, ownerUserId: record.createdBy ?? null });
  return { id: record.id, teamId: record.teamId, type: record.type, status: record.status, filePath: record.filePath, outcome };
}
