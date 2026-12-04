import { withServerLifecycleLock } from "@/lib/server/lifecycle-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
/**
 * TR-043: VPS remote backup service.
 *
 * Core execution flow:
 * 1. SSH exec: create backup archive on remote VPS (tar/mysqldump/etc)
 * 2. SFTP download: pull archive to VControlHub local storage
 * 3. SSH exec: cleanup remote temp file
 * 4. Calculate sha256 + file size
 * 5. Update VpsBackupRecord status
 * 6. Best-effort offsite S3 upload
 */

import { createHash } from "node:crypto";
import { createWriteStream, lstatSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import path, { relative as relativePath, resolve as resolvePath } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { offsiteDestination } from "@/lib/storage/offsite/destination";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { failStaleBackupRecords } from "./stale-records";
import { prisma } from "@/lib/db";
import { loadJobOwnerSession } from "@/lib/api-token/authorization";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { buildSshParamsFromServer, execRemoteCommand } from "@/lib/ssh/client";
import {
  buildRemoteBackupCommand,
  buildRemoteCleanupCommand,
  generateRemoteBackupPath,
  getPreset,
  vpsBackupArtifactExtension,
} from "./vps-backup-presets";
import { downloadFile } from "@/lib/ssh/sftp-service";
import { createLogger } from "@/lib/logging";
import { config } from "@/lib/config/env";
import { pendingOffsiteAfter, sendOffsiteFailureAlert, type PendingOffsiteKey } from "./offsite-uploader";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";

const vpsBackupLogger = createLogger("vps-backup");

/** Job type for the durable job queue */
export { VPS_BACKUP_CREATE_JOB_TYPE } from "./service-types";

/**
 * Validate a portable VPS backup relative path (as stored in DB).
 * Rejects absolute paths, null bytes, backslashes, and `..` segments.
 */
export function assertPortableVpsBackupPath(localPath: string): string {
  const value = localPath.trim();
  if (
    !value ||
    value.startsWith("/") ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.includes("//")
  ) {
    throw new Error("VPS backup path must be a portable relative path");
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("VPS backup path must be a portable relative path");
  }
  // Expected layout written by this service.
  if (!value.startsWith("storage/vps-backups/")) {
    throw new Error("VPS backup path must be under storage/vps-backups/");
  }
  return value;
}

// Preserve ordinary legacy ids. The reserved prefix makes the encoding disjoint.
function artifactSegment(id: string) {
  if (/^[a-zA-Z0-9_-]{1,120}$/.test(id) && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(id) && !id.startsWith("encoded-")) return id;
  return "encoded-" + createHash("sha256").update(id).digest("hex");
}

/** Build a relative (portable) path for storing in DB */
function buildPortableLocalPath(
  serverId: string,
  recordId: string,
  backupType: string,
): string {
  return `storage/vps-backups/${artifactSegment(serverId)}/${artifactSegment(backupType)}-${artifactSegment(recordId)}.${vpsBackupArtifactExtension(backupType)}`;
}

export type VpsOffsiteUploadResult =
  | { ok: true; skipped: false; key: string; size: string }
  | {
      ok: true;
      skipped: true;
      reason: "offsite_disabled" | "already_uploaded" | "backup_not_completed" | "offsite_expired" | "backup_busy";
    }
  | { ok: false; skipped: false; error: string };

/** Upload one completed VPS backup without buffering the archive in memory. */
export async function uploadVpsBackupToOffsite(
  recordId: string,
  /** alert: email this record's failure (default; the catch-up sweep sends one summary). */
  options: { alert?: boolean; signal?: AbortSignal } = {},
): Promise<VpsOffsiteUploadResult> {
  options.signal?.throwIfAborted();
  // Serialize the PUT and its receipt with removal of the same archive. A
  // deletion must see an upload that started before its cleanup claim.
  let release: (() => Promise<void>) | null = null;
  try {
    release = await tryAcquireAdvisoryLock("vps-backup-artifact", recordId);
    if (!release) return { ok: true, skipped: true, reason: "backup_busy" };
    options.signal?.throwIfAborted();
    return await uploadCompletedVpsBackup(recordId, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    // The local backup is already COMPLETED. A catch-up can retry the upload.
    const message = error instanceof Error ? error.message : String(error);
    vpsBackupLogger.warn("Could not prepare VPS offsite upload", { recordId, error: message });
    return { ok: false, skipped: false, error: message };
  } finally {
    await release?.();
  }
}

async function uploadCompletedVpsBackup(recordId: string, options: { alert?: boolean; signal?: AbortSignal }): Promise<VpsOffsiteUploadResult> {
  const record = await prisma.vpsBackupRecord.findUnique({
    where: { id: recordId },
    select: {
      id: true,
      serverId: true,
      backupType: true,
      status: true,
      localPath: true,
      checksumSha256: true,
      offsiteKey: true,
      offsiteSize: true,
    },
  });
  if (!record || record.status !== "COMPLETED" || !record.localPath) {
    return { ok: true, skipped: true, reason: "backup_not_completed" };
  }
  if (record.offsiteKey) {
    return { ok: true, skipped: true, reason: "already_uploaded" };
  }

  if (record.offsiteSize != null) {
    return { ok: true, skipped: true, reason: "offsite_expired" };
  }

  let alertRecipient: string | null = null;
  try {
    const { loadOffsiteConfig, validateOffsiteConfigForUse } =
      await import("@/lib/storage/offsite/schema");
    const offsiteConfig = await loadOffsiteConfig();
    alertRecipient = offsiteConfig.failureAlertRecipient;
    if (!offsiteConfig.enabled) {
      return { ok: true, skipped: true, reason: "offsite_disabled" };
    }
    const issues = validateOffsiteConfigForUse(offsiteConfig);
    if (issues.length > 0) {
      throw new Error(`Offsite configuration invalid: ${issues.join("; ")}`);
    }

    const localAbsolutePath = resolveVpsBackupFilePath(record.localPath);
    const localStat = statSync(localAbsolutePath);
    if (!localStat.isFile())
      throw new Error("Local VPS backup artifact is missing");

    const { S3Client } = await import("@/lib/storage/offsite/s3-client");
    const prefix = (offsiteConfig.pathPrefix || "vps-backups").replace(
      /\/+$/,
      "",
    );
    const offsiteKey = `${prefix}/${buildPortableLocalPath(record.serverId, record.id, record.backupType).slice("storage/vps-backups/".length)}`;
    // Backup artifacts are streamed to S3 and can legitimately take many
    // minutes. The default 30s request budget would abort mid-upload; match
    // the 30-minute allowance the control-plane offsite uploader uses.
    const s3 = new S3Client({
      ...offsiteConfig,
      timeoutMs: 30 * 60 * 1000,
    });
    options.signal?.throwIfAborted();
    const uploaded = await s3.putFile(
      offsiteKey,
      localAbsolutePath,
      "application/gzip",
      record.checksumSha256,
      ...(options.signal ? [options.signal] : []),
    );
    await prisma.vpsBackupRecord.update({
      where: { id: record.id },
      data: {
        offsiteKey,
        offsiteDestination: offsiteDestination(offsiteConfig),
        offsiteVersionId: uploaded.versionId ?? null,
        offsiteUploadedAt: new Date(),
        offsiteSize: localStat.size.toString(),
        errorMessage: null,
      },
    });
    return {
      ok: true,
      skipped: false,
      key: offsiteKey,
      size: localStat.size.toString(),
    };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const persistedMessage = `[offsite-upload] ${message}`.slice(0, 500);
    vpsBackupLogger.warn("vps offsite upload failed (non-fatal)", {
      recordId,
      error: message,
    });
    await prisma.vpsBackupRecord
      .update({
        where: { id: recordId },
        data: { errorMessage: persistedMessage },
      })
      .catch(() => undefined);
    await sendOffsiteFailureAlert({
      // The catch-up sweep sends one summary instead (see retryPendingVpsOffsiteUploads).
      recipient: options.alert === false ? null : alertRecipient,
      backupLabel: `${record.serverId} ${record.backupType} ${record.id}`,
      error: message,
    });
    return { ok: false, skipped: false, error: message };
  }
}

export async function retryPendingVpsOffsiteUploads(
  input: { limit?: number; signal?: AbortSignal } = {},
) {
  const maxRecords = input.limit === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.min(input.limit, 5000));
  let uploaded = 0;
  let failed = 0;
  let skipped = 0;
  let observed = 0;
  const errors: string[] = [];
  let after: PendingOffsiteKey | null = null;
  while (observed < maxRecords) {
    input.signal?.throwIfAborted();
    const take = Math.min(100, maxRecords - observed);
    // Keyset pagination: an uploaded record leaves this filter (see pendingOffsiteAfter).
    const records: PendingOffsiteKey[] = await prisma.vpsBackupRecord.findMany({
      where: {
        status: "COMPLETED",
        offsiteKey: null,
        offsiteSize: null,
        localPath: { not: null },
        ...pendingOffsiteAfter(after),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take,
      select: { id: true, createdAt: true },
    });
    if (records.length === 0) break;
    for (const record of records) {
      input.signal?.throwIfAborted();
      const result = await uploadVpsBackupToOffsite(record.id, { alert: false, signal: input.signal });
      if (result.ok && !result.skipped) uploaded += 1;
      else if (result.ok) skipped += 1;
      else {
        failed += 1;
        if (errors.length < 5 && "error" in result) errors.push(`${record.id}: ${result.error}`);
      }
    }
    observed += records.length;
    if (records.length < take) break;
    after = records.at(-1)!;
  }
  return { observed, uploaded, failed, skipped, errors };
}

/** Result of a successful backup run */
export interface VpsBackupResult {
  success: boolean;
  fileSize: string | null;
  checksumSha256: string | null;
  localPath: string | null;
  remotePath: string | null;
  errorMessage: string | null;
}

/**
 * Execute a VPS remote backup for a given record.
 *
 * This is the main entry point called by the job worker.
 * It reads the VpsBackupRecord from DB, fetches the Server connection
 * info, and orchestrates the full backup flow.
 */
type BackupExecutionOptions = { paths?: string[]; expectedTeamId?: string | null; expectedServerId?: string; signal?: AbortSignal };

export async function runVpsBackupRecord(recordId: string, options: BackupExecutionOptions = {}): Promise<VpsBackupResult> {
  const parent = await prisma.vpsBackupRecord.findUnique({ where: { id: recordId }, select: { serverId: true } });
  if (!parent || (options.expectedServerId && options.expectedServerId !== parent.serverId)) {
    return { success: false, fileSize: null, checksumSha256: null, localPath: null, remotePath: null,
      errorMessage: apiCopy("apiCopy.vpsbackuprecord.not.found.54bb3bdf", { v0: recordId }) };
  }
  return withServerLifecycleLock(parent.serverId, () => runLockedBackup(recordId, parent.serverId, options));
}

async function runLockedBackup(recordId: string, serverId: string, options: BackupExecutionOptions): Promise<VpsBackupResult> {
  options.signal?.throwIfAborted();
  const record = await prisma.vpsBackupRecord.findUnique({
    where: {
      id: recordId, serverId,
      ...(options.expectedTeamId !== undefined && { server: { teamId: options.expectedTeamId } }),
    },
    include: {
      server: {
        select: {
          ...SSH_CONNECTION_SERVER_SELECT,
          team: { select: { deletedAt: true } },
          enabled: true,
        },
      },
      schedule: {
        select: { paths: true },
      },
    },
  });

  if (!record) {
    return {
      success: false,
      fileSize: null,
      checksumSha256: null,
      localPath: null,
      remotePath: null,
      errorMessage: apiCopy("apiCopy.vpsbackuprecord.not.found.54bb3bdf", { v0: String(recordId) }),
    };
  }

  // Pre-check failures must NOT force-fail a row that another worker may
  // already have claimed as RUNNING. Capture reason, claim PENDING→RUNNING
  // first, then CAS-fail only the claimed row.
  let preClaimError: string | null = null;
  if (!record.server) {
    preClaimError = "Associated server not found";
  } else if (!record.server.enabled) {
    preClaimError = "Server is disabled";
  } else if (record.server.operatingSystem === "WINDOWS") {
    // The presets are POSIX shell (tar, set -o pipefail): a schedule on a
    // Windows node failed every run with a shell error instead of this.
    preClaimError = t("backend.server.linuxOnly");
  } else if (!getPreset(record.backupType)) {
    preClaimError = `Unknown backup type: ${record.backupType}`;
  }

  if (!preClaimError) {
    const actor = record.createdBy ? await loadJobOwnerSession(record.createdBy, record.server?.teamId) : null;
    if (!actor || record.server?.team?.deletedAt || !sessionHasPermission(actor, "server:write")) {
      preClaimError = t("backend.execution.ownerInactive");
    } else if (!await prisma.server.count({ where: { id: record.serverId, enabled: true, ...serverTeamWhere(actor, "manage") } })) {
      preClaimError = t("backend.execution.serverUnavailable");
    }
  }

  // Mark as RUNNING via CAS — only PENDING. FAILED is re-run by creating a new
  // record (see the retry route), never by resetting this one.
  // Stamp startedAt here so durationMs can be computed on completion.
  const startedAt = new Date();
  const claimed = await prisma.vpsBackupRecord.updateMany({
    where: { id: recordId, status: "PENDING" },
    data: { status: "RUNNING", startedAt, updatedAt: new Date(), errorMessage: null },
  });
  if (claimed.count === 0) {
    return {
      success: false,
      fileSize: null,
      checksumSha256: null,
      localPath: null,
      remotePath: null,
      errorMessage: apiCopy("apiCopy.vpsbackuprecord.is.already.running.or.completed.89d5fb78", { v0: String(recordId) }),
    };
  }

  if (preClaimError) {
    return failRecord(record.id, preClaimError);
  }

  // Narrowed: pre-claim checks ensure server exists and is enabled.
  const server = record.server!;

  const remoteFilePath = generateRemoteBackupPath();
  // Prefer explicit job/manual paths; fall back to schedule paths for cron runs.
  const customPaths =
    (options?.paths && options.paths.length > 0 ? options.paths : null) ??
    (record.paths && record.paths.length > 0 ? record.paths : null) ??
    record.schedule?.paths ??
    [];

  // Keep cleanup handles outside try so outer catch always cleans partials.
  let sshParams:
    | {
        host: string;
        port: number;
        username: string;
        privateKey?: string;
        password?: string;
      }
    | undefined;
  let localAbsolutePath: string | undefined;
  let localWritten = false;
  let localCommitted = false;

  try {
    // Step 1: SSH exec — create backup on remote VPS
    sshParams = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
    const backupCommand = buildRemoteBackupCommand(
      record.backupType,
      remoteFilePath,
      customPaths,
    );

    const execResult = await execRemoteCommand({
      ...sshParams,
      command: backupCommand,
      signal: options.signal,
      timeout: config.backup.vpsCommandTimeoutMs, // VPS_BACKUP_COMMAND_TIMEOUT_MINUTES, 60 by default (was 10)
    });

    // exitCode null = SSH connection / transport failure (client resolves null on error).
    // Treat null and any non-zero as failure — never mark COMPLETED on soft SSH errors.
    if (execResult.exitCode !== 0) {
      const detail = (execResult.stderr || execResult.stdout || "").trim();
      const errMsg = (
        execResult.exitCode === null
          ? `Remote backup SSH connection failed${detail ? `: ${detail}` : ""}`
          : `Remote backup command failed (exit ${execResult.exitCode})${detail ? `: ${detail}` : ""}`
      ).slice(0, 500);
      return failRecord(record.id, errMsg, remoteFilePath, sshParams);
    }

    // Step 2: SFTP download — pull archive to local storage
    const portablePath = buildPortableLocalPath(
      server.id,
      record.id,
      record.backupType,
    );
    localAbsolutePath = resolveVpsBackupFilePath(portablePath);
    const root = resolvePath(config.storage.root || process.cwd());
    mkdirSync(root, { recursive: true, mode: 0o700 });
    let directory = root;
    for (const part of portablePath.split("/").slice(0, -1)) {
      directory = path.join(directory, part);
      try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!lstatSync(directory).isDirectory()) throw new ValidationError(t("vpsBackupApi.errorPathEscapesRoot"));
    }

    // Write stream to local file + compute sha256. Do not swallow pipeline errors —
    // a failed download must not mark the record COMPLETED (false success).
    const hash = createHash("sha256");
    const hashTransform = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk as Buffer);
        callback(null, chunk);
      },
    });
    // The file exists from here on: a transfer cut off half-way must still
    // be cleaned up (only a finished one used to be), or the failed record
    // (localPath null) left a partial archive nothing could delete.
    const { stream, size } = await downloadFile(server.id, remoteFilePath, options.signal, sshParams);
    let fd: number;
    try { fd = openSync(localAbsolutePath, "wx", 0o600); }
    catch (error) { stream.destroy(); throw error; }
    const fileStream = createWriteStream(localAbsolutePath, { fd });
    localWritten = true;
    await pipeline(stream, hashTransform, fileStream);

    const sha256 = hash.digest("hex");
    if (record.backupType === "docker-volumes" &&
        !execResult.stdout?.split(/\r?\n/).includes(`VCH_VOLUME_ARCHIVE_SHA256 ${sha256}`)) {
      throw new Error("Downloaded Docker volume backup does not match the verified inventory archive");
    }
    const sizeBytes = fileStream.bytesWritten;
    const fileSize = sizeBytes.toString();
    if (sizeBytes !== size) throw new Error(`VPS backup size mismatch: expected ${size} bytes, received ${sizeBytes}`);

    // Guard against empty archives from soft remote failures (missing paths,
    // tar no-op, etc.). A 0-byte (or tiny empty gzip) COMPLETED is worse than FAIL.
    if (sizeBytes < 32) {
      return failRecord(
        record.id,
        `Remote backup archive is empty or too small (${sizeBytes} bytes); source path may be missing`,
        remoteFilePath,
        sshParams,
        localAbsolutePath,
      );
    }

    // Step 3: SSH exec — cleanup remote temp file
    const cleanupCommand = buildRemoteCleanupCommand(remoteFilePath);
    await execRemoteCommand({
      ...sshParams,
      command: cleanupCommand,
      timeout: 15_000,
    }).catch(() => {
      // Cleanup is best-effort; don't fail the backup
    });

    // Step 4: Update record to COMPLETED — CAS on RUNNING so we never
    // resurrect a record the stale-RUNNING reaper already moved to FAILED
    // while this (long) transfer was in flight. A blind update-by-id would
    // silently flip such a record back to COMPLETED, contradicting the
    // failure the reaper already surfaced/notified.
    const completedAt = new Date();
    const completed = await prisma.vpsBackupRecord.updateMany({
      where: { id: recordId, status: "RUNNING" },
      data: {
        status: "COMPLETED",
        remotePath: remoteFilePath,
        localPath: portablePath,
        fileSize,
        checksumSha256: sha256,
        completedAt,
        durationMs: completedAt.getTime() - startedAt.getTime(),
        errorMessage: null,
      },
    });
    if (completed.count === 0) {
      vpsBackupLogger.warn(
        "VpsBackupRecord no longer RUNNING at completion; not resurrecting (reclaimed by stale reaper?)",
        { recordId },
      );
      // The record that would own this archive is already terminal; keeping
      // the file leaves an archive no record can delete.
      try {
        unlinkSync(localAbsolutePath);
      } catch {
        // Best effort.
      }
      return {
        success: false,
        fileSize,
        checksumSha256: sha256,
        localPath: portablePath,
        remotePath: remoteFilePath,
        errorMessage:
          apiCopy("apiCopy.backup.finished.but.its.record.was.already.moved.to.a.terminal.s.51d91311"),
      };
    }

    // Step 5: Best-effort offsite S3 upload. Local completion remains valid,
    // while failures stay visible and are picked up by the daily catch-up job.
    localCommitted = true; // The committed record now owns the local archive, including on lease loss.
    const offsite = await uploadVpsBackupToOffsite(recordId, { signal: options.signal });
    const offsiteError = offsite.ok
      ? null
      : `[offsite-upload] ${offsite.error}`.slice(0, 500);

    return {
      success: true,
      fileSize,
      checksumSha256: sha256,
      localPath: portablePath,
      remotePath: remoteFilePath,
      errorMessage: offsiteError,
    };
  } catch (err) {
    if (localCommitted && options.signal?.aborted) throw err;
    const errMsg = err instanceof Error ? err.message : String(err);
    return failRecord(
      record.id,
      errMsg.slice(0, 500),
      remoteFilePath,
      sshParams,
      localWritten ? localAbsolutePath : undefined,
    );
  }
}

/** Mark a record as FAILED and optionally cleanup remote temp + local partial. */
async function failRecord(
  recordId: string,
  errorMessage: string,
  remotePath?: string,
  sshParams?: {
    host: string;
    port: number;
    username: string;
    privateKey?: string;
    password?: string;
  },
  localAbsolutePath?: string,
): Promise<VpsBackupResult> {
  // CAS: only fail PENDING/RUNNING. Never overwrite COMPLETED or a terminal
  // state that another path already committed.
  const failedAt = new Date();
  // Compute duration for RUNNING rows that were actually started; pre-claim
  // failures (still PENDING, startedAt null) leave durationMs null.
  const existing = await prisma.vpsBackupRecord.findUnique({
    where: { id: recordId },
    select: { startedAt: true },
  });
  const durationMs = existing?.startedAt
    ? failedAt.getTime() - existing.startedAt.getTime()
    : null;
  const failed = await prisma.vpsBackupRecord.updateMany({
    where: { id: recordId, status: { in: ["PENDING", "RUNNING"] } },
    data: {
      status: "FAILED",
      errorMessage: errorMessage.slice(0, 500),
      completedAt: failedAt,
      ...(durationMs !== null ? { durationMs } : {}),
      ...(remotePath ? { remotePath } : {}),
    },
  });

  if (!failed.count && localAbsolutePath) {
    // The completion write may have committed before its acknowledgement was
    // lost. The database now owns the archive; do not unlink it as a partial.
    const saved = await prisma.vpsBackupRecord.findUnique({ where: { id: recordId },
      select: { status: true, fileSize: true, checksumSha256: true, localPath: true, remotePath: true } });
    if (saved?.status === "COMPLETED") {
      return { success: true, fileSize: saved.fileSize, checksumSha256: saved.checksumSha256,
        localPath: saved.localPath, remotePath: saved.remotePath, errorMessage: null };
    }
    if (saved?.localPath) localAbsolutePath = undefined;
  }

  // Best-effort remote cleanup
  if (remotePath && sshParams) {
    const cleanupCommand = buildRemoteCleanupCommand(remotePath);
    await execRemoteCommand({
      ...sshParams,
      command: cleanupCommand,
      timeout: 10_000,
    }).catch((err) => {
      vpsBackupLogger.warn("best-effort remote cleanup failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // Best-effort local partial cleanup so failed downloads do not leak archives.
  if (localAbsolutePath) {
    try {
      unlinkSync(localAbsolutePath);
    } catch (err) {
      vpsBackupLogger.warn("best-effort local partial cleanup failed", {
        recordId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    success: false,
    fileSize: null,
    checksumSha256: null,
    localPath: null,
    remotePath: remotePath ?? null,
    errorMessage,
  };
}

/* ── CRUD helpers ────────────────────────────────────────── */

/** Create a PENDING VpsBackupRecord (for manual or scheduled triggers) */

/** CAS: only RUNNING → FAILED (worker crash / job reclaim). */
export async function forceFailVpsBackupRecordIfRunning(
  recordId: string,
  errorMessage: string,
): Promise<boolean> {
  const result = await prisma.vpsBackupRecord.updateMany({
    where: { id: recordId, status: "RUNNING" },
    data: {
      status: "FAILED",
      errorMessage: errorMessage.slice(0, 500),
      completedAt: new Date(),
    },
  });
  return result.count > 0;
}

export async function abandonStaleRunningVpsBackupRecords(input?: {
  olderThanMs?: number;
  reason?: string;
  limit?: number;
}) {
  const olderThanMs = input?.olderThanMs ?? config.backup.vpsStaleRunningAfterMs;
  const reason = (
    input?.reason ?? "Stale RUNNING VPS backup abandoned after worker timeout"
  ).slice(0, 500);
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const cutoff = new Date(Date.now() - olderThanMs);
  return failStaleBackupRecords("vps-running", cutoff, limit, reason);
}

/**
 * Reap orphaned PENDING VpsBackupRecords that no worker will ever claim.
 *
 * A record is created PENDING by dispatch, then the worker CAS-claims it to
 * RUNNING inside runVpsBackupRecord. If the worker dies or throws BEFORE that
 * CAS commits — a transient DB error on the pre-claim `findUnique` or the job
 * worker's initial `heartbeatJob`, or an OOM/redeploy in that window — the row
 * is stranded PENDING: the in-proc catch only force-fails RUNNING rows,
 * recoverStaleRunningJobs only finalizes the Job (not the record), and
 * abandonStaleRunningVpsBackupRecords above only touches RUNNING. Nothing
 * clears a stuck PENDING row.
 *
 * That is not merely a cosmetic stuck record: dispatchDueVpsBackupSchedules'
 * overlap guard counts PENDING+RUNNING, so a single orphaned PENDING row makes
 * every future scheduled backup for that server skip with SKIPPED_OVERLAP —
 * silently and permanently (nextRunAt keeps advancing, so it still looks
 * healthy). This mirrors the LOCAL backup path's abandonStalePendingBackupRecords.
 */
export async function abandonStalePendingVpsBackupRecords(input?: {
  olderThanMs?: number;
  reason?: string;
  limit?: number;
}) {
  const olderThanMs = input?.olderThanMs ?? 24 * 60 * 60 * 1000;
  const reason = (
    input?.reason ??
    "Stale PENDING VPS backup abandoned (never claimed by a worker)"
  ).slice(0, 500);
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const cutoff = new Date(Date.now() - olderThanMs);
  return failStaleBackupRecords("vps-pending", cutoff, limit, reason);
}

export async function createVpsBackupRecord(input: {
  serverId: string;
  backupType: string;
  scheduleId?: string;
  createdBy?: string | null;
  paths?: string[];
}, client: Pick<typeof prisma, "vpsBackupRecord"> = prisma): Promise<{ id: string }> {
  const record = await client.vpsBackupRecord.create({
    data: {
      serverId: input.serverId,
      backupType: input.backupType,
      paths: input.paths ?? [],
      scheduleId: input.scheduleId ?? null,
      createdBy: input.createdBy ?? null,
      status: "PENDING",
    },
  });
  return { id: record.id };
}

/** List VpsBackupRecords for a server */
export async function listVpsBackupRecords(
  serverId: string,
  limit = 50,
): Promise<unknown[]> {
  return prisma.vpsBackupRecord.findMany({
    where: { serverId },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      backupType: true,
      status: true,
      fileSize: true,
      checksumSha256: true,
      localPath: true,
      paths: true,
      errorMessage: true,
      createdAt: true,
      completedAt: true,
      durationMs: true,
      offsiteKey: true,
      offsiteUploadedAt: true,
    },
  });
}

/** Remove the record once both its local file and its offsite object are gone. */
export async function deleteVpsBackupRecord(recordId: string): Promise<void> {
  const release = await tryAcquireAdvisoryLock("vps-backup-artifact", recordId);
  if (!release) throw new ConflictError(t("backend.concurrency.lockBusy"));
  try {
    await removeVpsBackupArtifacts(recordId);
  } finally {
    await release();
  }
}

async function removeVpsBackupArtifacts(recordId: string) {
  const record = await prisma.vpsBackupRecord.findUnique({
    where: { id: recordId },
    select: { localPath: true, status: true, offsiteKey: true, offsiteDestination: true, offsiteVersionId: true },
  });
  if (!record) {
    throw new NotFoundError(t("vpsBackupApi.errorRecordNotFound"));
  }
  // Refuse mid-flight deletes: worker may still write COMPLETED after row gone,
  // or leave orphan remote temp + half-downloaded local files.
  if (record.status === "RUNNING") {
    throw new ConflictError(t("vpsBackupApi.errorDeleteRunningRecord"));
  }

  // Claim before the first external operation. A retry resumes the two recorded paths.
  const offsite = { offsiteKey: record.offsiteKey, offsiteDestination: record.offsiteDestination, offsiteVersionId: record.offsiteVersionId };
  const claimed = await prisma.vpsBackupRecord.updateMany({
    where: { id: recordId, status: record.status, localPath: record.localPath, ...offsite },
    data: { status: "DELETING" },
  });
  if (!claimed.count) throw new ConflictError(t("vpsBackupApi.errorDeleteRunningRecord"));

  if (record.offsiteKey) {
    const { loadOffsiteConfig, validateOffsiteConfigForUse } = await import("@/lib/storage/offsite/schema");
    const config = await loadOffsiteConfig();
    if (!config.enabled || validateOffsiteConfigForUse(config).length || record.offsiteDestination !== offsiteDestination(config)) {
      throw new ConflictError(t("vpsBackupApi.errorOffsiteDestination"));
    }
    const { S3Client } = await import("@/lib/storage/offsite/s3-client");
    await new S3Client(config).deleteObject(record.offsiteKey, record.offsiteVersionId);
    await prisma.vpsBackupRecord.update({
      where: { id: recordId, status: "DELETING", ...offsite },
      data: { offsiteKey: null, offsiteDestination: null, offsiteVersionId: null, offsiteUploadedAt: null, offsiteSize: null },
    });
  }

  if (record.localPath) {
    try {
      unlinkSync(resolveVpsBackupFilePath(record.localPath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await prisma.vpsBackupRecord.update({
      where: { id: recordId, status: "DELETING", localPath: record.localPath }, data: { localPath: null },
    });
  }
  const deleted = await prisma.vpsBackupRecord.deleteMany({ where: { id: recordId, status: "DELETING", localPath: null, offsiteKey: null } });
  if (!deleted.count) throw new ConflictError(t("vpsBackupApi.errorDeleteRecordFailed"));
}

/** Get the absolute local path for a VpsBackupRecord (for download) */
export function resolveVpsBackupFilePath(localPath: string): string {
  const portable = assertPortableVpsBackupPath(localPath);
  const root = resolvePath(config.storage.root || process.cwd());
  const abs = resolvePath(root, portable);
  // Containment via path.relative: a leading "../" (or an absolute result,
  // which happens on Windows when abs is on another drive) means escape.
  if (abs !== root) {
    const rel = relativePath(root, abs);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ValidationError(t("vpsBackupApi.errorPathEscapesRoot"));
    }
  }
  return abs;
}

/* ── Retention ───────────────────────────────────────────── */

/**
 * Prune old COMPLETED VpsBackupRecords based on retentionDays, always keeping
 * the newest completed backup of each type: with backups failing for longer
 * than the retention window, age alone deleted the last good one.
 */
export async function pruneOldVpsBackupRecords(
  serverId: string,
  retentionDays: number,
  /** Only one schedule's backups (null: manual ones). Omitted: the whole server. */
  scope?: { scheduleId: string | null },
): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const owner = scope ? { scheduleId: scope.scheduleId } : {};

  const newestPerType = await prisma.vpsBackupRecord.findMany({
    where: { serverId, status: "COMPLETED", ...owner },
    orderBy: [{ backupType: "asc" }, { completedAt: "desc" }, { id: "desc" }],
    distinct: ["backupType"],
    select: { id: true },
  });
  const oldRecords = await prisma.vpsBackupRecord.findMany({
    where: {
      serverId,
      status: "COMPLETED",
      ...owner,
      completedAt: { lt: cutoff },
      OR: [{ localPath: { not: null }, offsiteDestination: { not: null } }, { offsiteKey: null }],
      id: { notIn: newestPerType.map((record) => record.id) },
    },
    select: { id: true, localPath: true },
    take: 1000,
  });

  let deleted = 0;
  for (const candidate of oldRecords) {
    const release = await tryAcquireAdvisoryLock("vps-backup-artifact", candidate.id);
    if (!release) continue;
    try {
      const record = await prisma.vpsBackupRecord.findFirst({
        where: { id: candidate.id, serverId, ...owner, status: "COMPLETED", completedAt: { lt: cutoff } },
        select: { id: true, localPath: true, offsiteKey: true, offsiteDestination: true, offsiteVersionId: true, backupType: true },
      });
      if (!record || record.offsiteKey && !record.offsiteDestination) continue;
      const latest = await prisma.vpsBackupRecord.findFirst({ where: { serverId, ...owner, status: "COMPLETED", backupType: record.backupType },
        orderBy: [{ completedAt: "desc" }, { id: "desc" }], select: { id: true } });
      if (latest?.id === record.id) continue;
      if (record.localPath) {
        try { unlinkSync(resolveVpsBackupFilePath(record.localPath)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      // Offsite retention owns expiry of the object and releases its key.
      await prisma.$transaction(async tx => {
        const where = { id: record.id, serverId, status: "COMPLETED" as const, localPath: record.localPath, offsiteDestination: record.offsiteDestination, offsiteVersionId: record.offsiteVersionId };
        const removed = await tx.vpsBackupRecord.deleteMany({ where: { ...where, offsiteKey: null } });
        if (removed.count === 0) {
          await tx.vpsBackupRecord.updateMany({ where: { ...where, offsiteKey: { not: null } }, data: { localPath: null } });
        }
      });
      deleted++;
    } catch {
      // Continue on individual failures
    } finally {
      await release();
    }
  }

  return deleted;
}
