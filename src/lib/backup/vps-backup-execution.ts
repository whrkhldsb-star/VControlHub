import { offsiteFailure } from "./offsite-status";
import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { createWriteStream, openSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { prisma } from "@/lib/db";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { buildSshParamsFromServer, execRemoteCommand } from "@/lib/ssh/client";
import {
  buildRemoteBackupCommand,
  buildRemoteCleanupCommand,
  generateRemoteBackupPath,
  getPreset,
} from "./vps-backup-presets";
import { downloadFile } from "@/lib/ssh/sftp-service";
import { createLogger } from "@/lib/logging";
import { config } from "@/lib/config/env";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import type { Claim } from "@/lib/job/claim-context";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { hasBackupContent } from "./artifact";
import { buildPortableLocalPath, prepareArchiveDirectory, resolveVpsBackupFilePath } from "./vps-backup-artifacts";
import { uploadVpsBackupToOffsite } from "./vps-backup-offsite";

const vpsBackupLogger = createLogger("vps-backup");

/** Result of a successful backup run */
export interface VpsBackupResult {
  success: boolean;
  fileSize: string | null;
  checksumSha256: string | null;
  localPath: string | null;
  remotePath: string | null;
  errorMessage: string | null;
}

type BackupExecutionOptions = { claim?: Claim; paths?: string[]; expectedTeamId?: string | null; expectedServerId?: string; signal?: AbortSignal };

export async function runVpsBackupRecord(recordId: string, options: BackupExecutionOptions = {}): Promise<VpsBackupResult> {
  const parent = await prisma.vpsBackupRecord.findUnique({ where: { id: recordId }, select: { serverId: true } });
  if (!parent || (options.expectedServerId && options.expectedServerId !== parent.serverId)) {
    return { success: false, fileSize: null, checksumSha256: null, localPath: null, remotePath: null,
      errorMessage: encodeStructuredMessage({ code: "apiCopy.vpsbackuprecord.not.found.54bb3bdf", params: { v0: recordId } }) };
  }
  return withServerInUse(parent.serverId, () => runLockedBackup(recordId, parent.serverId, options));
}

function loadBackup(recordId: string, serverId: string, options: BackupExecutionOptions) {
  return prisma.vpsBackupRecord.findUnique({
    where: {
      id: recordId, serverId,
      ...(options.claim && { jobId: options.claim.id }),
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
}

async function runLockedBackup(recordId: string, serverId: string, options: BackupExecutionOptions): Promise<VpsBackupResult> {
  options.signal?.throwIfAborted();
  const record = await loadBackup(recordId, serverId, options);
  if (!record) {
    return {
      success: false,
      fileSize: null,
      checksumSha256: null,
      localPath: null,
      remotePath: null,
      errorMessage: encodeStructuredMessage({ code: "apiCopy.vpsbackuprecord.not.found.54bb3bdf", params: { v0: recordId } }),
    };
  }

  if (options.claim && record.jobId === options.claim.id && record.status === "COMPLETED") {
    const { fileSize, checksumSha256, localPath, remotePath, errorMessage } = record;
    return { success: true, fileSize, checksumSha256, localPath, remotePath, errorMessage };
  }

  // Pre-check failures must NOT force-fail a row that another worker may
  // already have claimed as RUNNING. Capture reason, claim PENDING→RUNNING
  // first, then CAS-fail only the claimed row.
  let preClaimError: string | null = null;
  if (!record.server) {
    preClaimError = encodeStructuredMessage({ code: "backend.stored.vpsServerMissing" });
  } else if (!record.server.enabled) {
    preClaimError = encodeStructuredMessage({ code: "backend.stored.vpsServerDisabled" });
  } else if (record.server.operatingSystem === "WINDOWS") {
    // The presets are POSIX shell (tar, set -o pipefail): a schedule on a
    // Windows node failed every run with a shell error instead of this.
    preClaimError = encodeStructuredMessage({ code: "backend.server.linuxOnly" });
  } else if (!getPreset(record.backupType)) {
    preClaimError = encodeStructuredMessage({ code: "backend.stored.vpsUnknownType", params: { type: record.backupType } });
  }

  if (!preClaimError) {
    const actor = record.createdBy ? await loadJobOwnerSession(record.createdBy, record.server?.teamId) : null;
    if (!actor || record.server?.team?.deletedAt || !sessionHasPermission(actor, "server:write")) {
      preClaimError = encodeStructuredMessage({ code: "backend.execution.ownerInactive" });
    } else if (!await prisma.server.count({ where: { id: record.serverId, enabled: true, ...serverTeamWhere(actor, "manage") } })) {
      preClaimError = encodeStructuredMessage({ code: "backend.execution.serverUnavailable" });
    }
  }

  // Mark as RUNNING via CAS — only PENDING. FAILED is re-run by creating a new
  // record (see the retry route), never by resetting this one.
  // Stamp startedAt here so durationMs can be computed on completion.
  const startedAt = new Date();
  const claimed = await prisma.vpsBackupRecord.updateMany({
    where: { id: recordId, status: "PENDING", ...(options.claim && { jobId: options.claim.id }) },
    data: { status: "RUNNING", startedAt, updatedAt: new Date(), errorMessage: null },
  });
  if (claimed.count === 0) {
    return {
      success: false,
      fileSize: null,
      checksumSha256: null,
      localPath: null,
      remotePath: null,
      errorMessage: encodeStructuredMessage({ code: "apiCopy.vpsbackuprecord.is.already.running.or.completed.89d5fb78", params: { v0: recordId } }),
    };
  }

  if (preClaimError) {
    return failRecord(record.id, preClaimError);
  }

  return transferArchive(record, startedAt, options);
}

async function transferArchive(
  record: NonNullable<Awaited<ReturnType<typeof loadBackup>>>, startedAt: Date, options: BackupExecutionOptions,
): Promise<VpsBackupResult> {
  const { id: recordId, server } = record;

  const remoteFilePath = generateRemoteBackupPath();
  // Prefer explicit job/manual paths; fall back to schedule paths for cron runs.
  const customPaths =
    (options?.paths && options.paths.length > 0 ? options.paths : null) ??
    (record.paths && record.paths.length > 0 ? record.paths : null) ??
    record.schedule?.paths ??
    [];

  // Keep cleanup handles outside try so outer catch always cleans partials.
  let sshParams: Awaited<ReturnType<typeof buildSshParamsFromServer>> | undefined;
  let localAbsolutePath: string | undefined;
  let localWritten = false;
  let localCommitted = false;

  try {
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

    if (execResult.exitCode !== 0) {
      const detail = (execResult.stderr || execResult.stdout || "").trim();
      const errMsg = encodeStructuredMessage({
        code: "backend.stored.vpsRemoteFailed", params: { exit: String(execResult.exitCode), detail: detail ? `: ${detail}` : "" },
      });
      return failRecord(record.id, errMsg, remoteFilePath, sshParams);
    }

    const portablePath = buildPortableLocalPath(
      server.id,
      record.id,
      record.backupType,
    );
    localAbsolutePath = resolveVpsBackupFilePath(portablePath);
    prepareArchiveDirectory(portablePath);

    const hash = createHash("sha256");
    const hashTransform = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk as Buffer);
        callback(null, chunk);
      },
    });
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
      throw new Error(encodeStructuredMessage({ code: "backend.stored.vpsInventoryMismatch" }));
    }
    const sizeBytes = fileStream.bytesWritten;
    const fileSize = sizeBytes.toString();
    if (sizeBytes !== size) throw new Error(encodeStructuredMessage({ code: "backend.stored.vpsSizeMismatch", params: { expected: size, received: sizeBytes } }));

    if (!hasBackupContent(sizeBytes)) {
      return failRecord(
        record.id,
        encodeStructuredMessage({ code: "backend.stored.vpsTooSmall", params: { bytes: sizeBytes } }),
        remoteFilePath,
        sshParams,
        localAbsolutePath,
      );
    }

    const cleanupCommand = buildRemoteCleanupCommand(remoteFilePath);
    await execRemoteCommand({
      ...sshParams,
      command: cleanupCommand,
      timeout: 15_000,
    }).catch(() => {
      // Cleanup is best-effort; don't fail the backup
    });

    const completedAt = new Date();
    const completed = await commitArchive(recordId, options.claim, {
      remotePath: remoteFilePath, localPath: portablePath, fileSize, checksumSha256: sha256,
      completedAt, durationMs: completedAt.getTime() - startedAt.getTime(),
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
          encodeStructuredMessage({ code: "apiCopy.backup.finished.but.its.record.was.already.moved.to.a.terminal.s.51d91311" }),
      };
    }

    // Step 5: Best-effort offsite S3 upload. Local completion remains valid,
    // while failures stay visible and are picked up by the daily catch-up job.
    localCommitted = true; // The committed record now owns the local archive, including on lease loss.
    const offsite = await uploadVpsBackupToOffsite(recordId, { signal: options.signal });
    const offsiteError = offsite.ok
      ? null
      : offsiteFailure(offsite.error, 500);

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
      errMsg,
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
  sshParams?: Awaited<ReturnType<typeof buildSshParamsFromServer>>,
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
      errorMessage: limitStoredMessage(errorMessage, 500),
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

/** Serialize local completion with lease recovery, which takes the job lock first. */
async function commitArchive(recordId: string, claim: Claim | undefined, artifact: {
  remotePath: string; localPath: string; fileSize: string; checksumSha256: string; completedAt: Date; durationMs: number;
}) {
  const data = { ...artifact, status: "COMPLETED", errorMessage: null };
  const where = { id: recordId, status: "RUNNING" };
  if (!claim) return prisma.vpsBackupRecord.updateMany({ where, data });
  return prisma.$transaction(async tx => {
    const active = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM jobs WHERE id = ${claim.id}
      AND "workerId" = ${claim.workerId} AND attempts = ${claim.attempts} AND status = 'RUNNING'
      AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`;
    if (!active.length) throw new LeaseLostError(claim.id);
    return tx.vpsBackupRecord.updateMany({ where: { ...where, jobId: claim.id }, data });
  });
}
