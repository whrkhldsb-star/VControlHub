import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
/**
 * Backup service — prisma CRUD + lifecycle.
 *
 * `createBackupRecord` / `listBackupRecords` / `getBackupRecord` /
 * `updateBackupRecordStatus` are thin prisma wrappers; `voidBackupRecord`
 * and `prepareBackupRecordRetry` are the user-facing lifecycle transitions
 * (mark-as-void, queue-for-retry) that compose the CRUD primitives.
 */
import { Prisma } from "@prisma/client";
import { backupRecordScope, getBackupPolicySummary } from "./policy-summary";
import { enqueueDrillForBackup, voidBackupAttempt } from "./job-link";
import { backupRecordDto } from "./record-dto";
import { failStaleBackupRecords } from "./stale-records";
import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import {
  assertPortableBackupPath,
  BACKUP_CREATE_JOB_TYPE,
  backupKind,
  buildBackupFilePath,
  isBackupType,
} from "./service-types";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { t } from "@/lib/i18n/service-translations";
import { config } from "@/lib/config/env";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";

export type BackupJobClaim = { id: string; workerId: string; attempts: number };

type BackupStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED";

export async function createBackupRecord(
  input: { type: "DATABASE" | "FILES" | "FULL"; createdBy?: string | null; note?: string; teamId?: string | null; scheduleId?: string | null },
  client: Pick<typeof prisma, "backupRecord"> = prisma,
) {
  const record = await client.backupRecord.create({
    data: {
      type: input.type,
      typeV2: backupKind(input.type),
      jobId: null,
      status: "PENDING",
      filePath: buildBackupFilePath(input.type),
      createdBy: input.createdBy ?? null,
      teamId: input.teamId ?? null,
      scheduleId: input.scheduleId ?? null,
      note: input.note?.trim() || undefined,
    },
  });
  if (client === prisma) {
    publishOperationTasksUpdated({
      source: "backup",
      teamId: record.teamId ?? null,
      ownerUserId: record.createdBy ?? null,
    });
  }
  return record;
}

/** Platform backups contain every customer. Only a current platform administrator can create one. */
export async function canCreatePlatformBackup(userId: string, client: Pick<typeof prisma, "user"> = prisma) {
  return (await client.user.count({
    where: {
      id: userId, status: "ACTIVE", mustChangePassword: false, teamMembership: null,
      roles: { some: { role: { key: "admin" } } },
    },
  })) === 1;
}

const foldBackupPathCase = process.platform === "win32" || process.platform === "darwin";

/** Match the surrounding whitespace stripped by assertPortableBackupPath, also
 * folding case on hosts that commonly use case-insensitive filesystems. */
export function backupArtifactKey(filePath: string) {
  const portable = assertPortableBackupPath(filePath);
  return foldBackupPathCase ? portable.toLowerCase() : portable;
}

export async function hasBackupArtifactReference(tx: Prisma.TransactionClient, artifactKey: string) {
  // PostgreSQL btrim defaults to ASCII space. Supply the ECMAScript trim characters.
  const whitespace = " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
  const trimmed = Prisma.sql`btrim("filePath", ${whitespace})`;
  const path = foldBackupPathCase ? Prisma.sql`lower(${trimmed})` : trimmed;
  const [row] = await tx.$queryRaw<{ used: boolean }[]>`
    SELECT EXISTS (SELECT FROM backup_records WHERE ${path} = ${artifactKey}) AS used
  `;
  return row!.used;
}

export async function listCompletedBackupOptions(session: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">, after?: string) {
  const rows = await prisma.backupRecord.findMany({
    where: { ...backupRecordScope(session).where, status: "COMPLETED" },
    select: { id: true, type: true, typeV2: true, filePath: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(after && { cursor: { id: after }, skip: 1 }),
    take: 101,
  });
  const backups = rows.slice(0, 100).map(({ id, type, typeV2, filePath }) => ({ id, type: typeV2 ?? type, filePath }));
  return { backups, nextCursor: rows.length > 100 ? backups.at(-1)?.id ?? null : null };
}

/** The fragment alone cannot reveal a backup which is beyond the first page. */
export async function backupRecordPage(session: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">, id: string, pageSize: number) {
  const { sql } = backupRecordScope(session);
  const [row] = await prisma.$queryRaw<Array<{ newer: bigint }>>`
    SELECT count(*) AS newer FROM backup_records
    WHERE (${sql}) AND ("createdAt", id) > (
      SELECT "createdAt", id FROM backup_records WHERE id = ${id} AND (${sql})
    )
  `;
  return Math.floor(Number(row!.newer) / pageSize) + 1;
}

export async function listBackupRecords(session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">, take = 500, skip = 0) {
  const rows = prisma.backupRecord.findMany({
    where: backupRecordScope(session).where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(skip && { skip }),
    take,
    include: { creator: { select: { username: true, displayName: true } } },
  });
  const [records, policySummary] = await Promise.all([rows, getBackupPolicySummary(session, "inventory")]);
  return Object.assign(records.map(backupRecordDto), { policySummary });
}

export async function getBackupRecord(id: string, session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">, client: Pick<typeof prisma, "backupRecord"> = prisma) {
  return session
    ? client.backupRecord.findFirst({ where: { id, ...backupRecordScope(session).where } })
    : client.backupRecord.findUnique({ where: { id } });
}

export async function updateBackupRecordStatus(
  id: string,
  input: { status: BackupStatus; fileSize?: number; completedAt?: Date; errorMessage?: string | null; checksumSha256?: string },
  attempt?: { filePath: string; claim?: BackupJobClaim },
) {
  const data: {
    status: BackupStatus;
    fileSize?: string;
    completedAt?: Date;
    errorMessage?: string | null;
    checksumSha256?: string;
  } = { status: input.status };
  if (input.fileSize !== undefined) data.fileSize = String(input.fileSize);
  if (input.completedAt) data.completedAt = input.completedAt;
  if (input.errorMessage !== undefined) data.errorMessage = input.errorMessage;
  if (input.checksumSha256 !== undefined) data.checksumSha256 = input.checksumSha256;
  const where = { id, ...(attempt ? { status: "RUNNING", filePath: attempt.filePath } : {}) };
  const claim = attempt?.claim;
  const updated = !claim
    ? await prisma.backupRecord.update({ where, data })
    : await prisma.$transaction(async (tx) => {
      // A suspended worker can miss a heartbeat before its AbortSignal fires.
      // Fence its result against the queue claim inside the same commit.
      const active = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM jobs WHERE id = ${claim.id}
        AND "workerId" = ${claim.workerId} AND attempts = ${claim.attempts} AND status = 'RUNNING'
        AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`;
      if (!active.length) throw new LeaseLostError(claim.id);
      const record = await tx.backupRecord.update({ where: { ...where, jobId: claim.id }, data });
      if (record.status === "COMPLETED" && record.scheduleId && record.createdBy) {
        const schedule = await tx.backupSchedule.findFirst({
          where: {
            id: record.scheduleId, teamId: record.teamId, status: "ACTIVE",
            drillAfterBackup: true, createdById: record.createdBy,
          },
          select: { id: true },
        });
        if (schedule) await enqueueDrillForBackup(tx, record, record.createdBy, schedule.id);
      }
      return record;
    });
  publishOperationTasksUpdated({
    source: "backup",
    teamId: updated.teamId ?? null,
    ownerUserId: updated.createdBy ?? null,
  });
  return updated;
}

export async function voidBackupRecord(input: { id: string; reason: string; session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> }) {
  const record = await getBackupRecord(input.id, input.session);
  if (!record) throw new NotFoundError(t("backend.backup.recordNotFound"));
  if (record.status === "COMPLETED") throw new BusinessError(t("backend.backup.cannotVoidCompleted"));
  if (record.status === "RUNNING") throw new BusinessError(t("backend.backup.cannotVoidRunning"));
  const reason = limitStoredMessage(input.reason.trim(), 500);
  if (!reason) throw new ValidationError(t("backend.backup.voidReasonRequired"));
  const errorMessage = encodeStructuredMessage({ code: "apiCopy.voided.991e85c4", params: { v0: reason } });
  // CAS: only void if still in a voidable terminal/non-running state.
  // Use VOIDED (not FAILED) so voided rows cannot be retried as ordinary failures.
  if (!await voidBackupAttempt(record, errorMessage, input.session)) {
    throw new ConflictError(t("backend.backup.backupStatusChangedConcurrentlyCannotVoid"));
  }
  const updated = await getBackupRecord(record.id, input.session);
  if (!updated) throw new NotFoundError(t("backend.backup.recordNotFound"));
  publishOperationTasksUpdated({
    source: "backup",
    teamId: updated.teamId ?? null,
    ownerUserId: updated.createdBy ?? null,
  });
  return backupRecordDto(updated);
}

export async function prepareBackupRecordRetry(input: { id: string; session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> }, client: Pick<typeof prisma, "backupRecord"> = prisma) {
  const record = await getBackupRecord(input.id, input.session, client);
  if (!record) throw new NotFoundError(t("backend.backup.recordNotFound"));
  if (record.status === "COMPLETED") throw new BusinessError(t("backend.backup.cannotRetryCompleted"));
  if (record.status === "RUNNING") throw new BusinessError(t("backend.backup.cannotRetryRunning"));
  if (record.status === "PENDING") throw new BusinessError(t("backend.backup.cannotRequeuePending"));
  if (record.status === "VOIDED") throw new BusinessError(t("backend.backup.cannotRetryVoided"));
  if (record.status !== "FAILED") throw new BusinessError(t("backend.backup.onlyFailedCanRetry"));
  if (!isBackupType(record.type)) throw new ValidationError(t("backend.backup.invalidType"));
  assertPortableBackupPath(record.filePath);
  // CAS: only re-queue while still FAILED.
  const claimed = await client.backupRecord.updateMany({
    where: { id: record.id, ...backupRecordScope(input.session).where, status: "FAILED", updatedAt: record.updatedAt },
    data: { status: "PENDING", completedAt: null, errorMessage: null, filePath: buildBackupFilePath(record.type) },
  });
  if (claimed.count === 0) {
    throw new ConflictError(t("backend.backup.backupStatusChangedConcurrentlyCannotRetry"));
  }
  const updated = await getBackupRecord(record.id, input.session, client);
  if (!updated) throw new NotFoundError(t("backend.backup.recordNotFound"));
  return updated;
}

/**
 * Mark orphaned PENDING backups as VOIDED so they stop looking "stuck forever".
 * Records older than `olderThanMs` still PENDING are CAS-updated to VOIDED in place
 * (non-retryable; use a new record to re-run). Default olderThanMs: 24h.
 */
export async function abandonStalePendingBackupRecords(input?: {
  olderThanMs?: number;
  reason?: string;
  limit?: number;
}) {
  const olderThanMs = input?.olderThanMs ?? 24 * 60 * 60 * 1000;
  const reason = limitStoredMessage(input?.reason ?? encodeStructuredMessage({ code: "backend.stored.backupPendingTimeout" }), 500);
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const cutoff = new Date(Date.now() - olderThanMs);
  // Filter jobs before LIMIT so that a backlog cannot hide older orphans.
  // Lock the selected records in the same statement that voids them.
  const message = encodeStructuredMessage({ code: "apiCopy.voided.991e85c4", params: { v0: reason } });
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH orphans AS (
      SELECT b.id, b."updatedAt" FROM backup_records b
      WHERE b.status = 'PENDING' AND b."updatedAt" < ${cutoff}
        AND NOT EXISTS (
        SELECT 1 FROM jobs j WHERE j.type = ${BACKUP_CREATE_JOB_TYPE}
          AND j.status IN ('PENDING', 'RUNNING') AND j.payload->>'backupId' = b.id
        )
      ORDER BY b."updatedAt", b.id
      LIMIT ${limit} FOR NO KEY UPDATE OF b SKIP LOCKED
    ), voided AS (
      UPDATE backup_records b
      SET status = 'VOIDED', "errorMessage" = ${message}, "updatedAt" = ${new Date()}
      FROM orphans WHERE b.id = orphans.id
      RETURNING b.id
    )
    SELECT voided.id FROM voided JOIN orphans USING (id)
    ORDER BY orphans."updatedAt", orphans.id
  `;
  return { abandoned: rows.length, ids: rows.map((row) => row.id) };
}

/**
 * Reap LOCAL backups stuck RUNNING because their worker died mid-run
 * (OOM/SIGKILL/redeploy) so the in-proc catch never marked them FAILED.
 *
 * Mirror of abandonStaleRunningVpsBackupRecords. recoverStaleRunningJobs only
 * finalizes the durable Job row, not this BackupRecord, and the PENDING sweep
 * above never touches RUNNING. Without this a crashed backup is stranded
 * RUNNING forever — invisible as a failure and impossible to clear:
 * voidBackupRecord and prepareBackupRecordRetry both refuse RUNNING rows.
 *
 * Terminal state is FAILED (not VOIDED): the backup genuinely started, so the
 * user should be able to retry it like any other failure.
 */
export async function abandonStaleRunningBackupRecords(input?: {
  olderThanMs?: number;
  reason?: string;
  limit?: number;
}) {
  const olderThanMs = input?.olderThanMs ?? config.backup.staleRunningAfterMs;
  const reason = limitStoredMessage(input?.reason ?? encodeStructuredMessage({ code: "backend.stored.backupWorkerLost" }), 500);
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const cutoff = new Date(Date.now() - olderThanMs);
  return failStaleBackupRecords("platform-running", cutoff, limit, reason);
}
