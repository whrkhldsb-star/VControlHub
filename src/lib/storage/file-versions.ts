import { serializeBigInt } from "@/lib/format/bigint-json";
import { assertNotRecycled } from "./archive-access";
import { getRuntimeSettingNumber } from "@/lib/settings/runtime";

/**
 * File version history for managed storage.
 * - Snapshots are taken BEFORE overwrite (upload replace / text edit / restore).
 * - Blob bytes live under FILE_VERSION_DIR (default /var/lib/vcontrolhub/file-versions).
 * - Metadata in FileVersion; retention keeps latest N versions per file.
 * - The storage driver resolves the source root for snapshots and restores.
 * - Size cap: only snapshot bodies <= FILE_VERSION_MAX_BYTES (default 50 MiB).
 */
import * as crypto from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { FileVersion, FileVersionReason } from "@prisma/client";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma, isUniqueViolation } from "@/lib/db";
import {
  BusinessError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UploadOutcomeUnknownError,
  ValidationError,
} from "@/lib/errors";
import { logError } from "@/lib/logging";
import {
  assertStorageAccess,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  lockStorageWriteAccess,
  releaseStorageQuotaGuard,
} from "./access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { statBackingObject } from "@/lib/storage/fs-backend";
import { readStorageFileBuffer, storageFileNodeSelect, writeStorageFileBuffer, type StorageFileNode } from "./file-content";
import { usesFileShareBinding } from "./drivers/capabilities";
import { isCaseInsensitiveStorageNode } from "./path-utils";
import { t } from "@/lib/i18n/service-translations";
import { blobAbsolutePath, enforceRetention } from "./version-blobs";
export { purgeFileEntryVersionDirectories, purgeStorageNodeVersionBlobs } from "./version-blobs";

export type FileVersionView = {
  id: string;
  fileEntryId: string;
  storageNodeId: string;
  versionNumber: number;
  name: string;
  relativePath: string;
  mimeType: string | null;
  sizeBytes: number | string;
  checksumSha256: string;
  reason: FileVersionReason;
  note: string | null;
  createdByUserId: string | null;
  createdByName: string | null;
  createdAt: string;
};

function toView(row: FileVersion & {
  createdBy?: { username?: string | null; displayName?: string | null } | null;
}): FileVersionView {
  return {
    id: row.id,
    fileEntryId: row.fileEntryId,
    storageNodeId: row.storageNodeId,
    versionNumber: row.versionNumber,
    name: row.name,
    relativePath: row.relativePath,
    mimeType: row.mimeType,
    sizeBytes: serializeBigInt(row.sizeBytes),
    checksumSha256: row.checksumSha256,
    reason: row.reason,
    note: row.note,
    createdByUserId: row.createdByUserId,
    createdByName: row.createdBy?.displayName || row.createdBy?.username || null,
    createdAt: row.createdAt.toISOString(),
  };
}

// The Agent can be paired again between the stat, the snapshot read and publication.
function versionTarget(node: StorageFileNode) {
  if (!usesFileShareBinding(node.driver)) return node;
  const expectedRoot = node.agentFileShare?.rootIdentity;
  return expectedRoot ? { ...node, expectedRoot } : null;
}

async function resolveAccessibleFileEntry(input: {
  fileEntryId: string;
  session: SessionPayload;
  operation: "read" | "write";
  assertHeld?: () => void;
}) {
  const entry = await prisma.fileEntry.findUnique({
    where: { id: input.fileEntryId, storageNode: activeCustomerTeamWhere(input.session) },
    include: { storageNode: { select: storageFileNodeSelect } },
  });
  if (!entry || entry.isDeleted) {
    throw new NotFoundError(t("backend.storage.fileEntryNotFound"));
  }
  if (entry.entryType !== "FILE") {
    throw new ValidationError(t("backend.storage.onlyFilesHaveVersions"));
  }
  const access = await assertStorageAccess({
    session: input.session,
    storageNodeId: entry.storageNodeId,
    relativePath: entry.relativePath,
    operation: input.operation,
  });
  if (!access.allowed) {
    throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
  }
  const caseInsensitive = isCaseInsensitiveStorageNode(entry.storageNode);
  await assertNotRecycled(entry.storageNodeId, entry.relativePath, input.operation, entry.storageNode.driver, caseInsensitive, input.assertHeld);
  return entry;
}

async function nextVersionNumber(fileEntryId: string): Promise<number> {
  const latest = await prisma.fileVersion.findFirst({
    where: { fileEntryId },
    orderBy: { versionNumber: "desc" },
    select: { versionNumber: true },
  });
  return (latest?.versionNumber ?? 0) + 1;
}

type SnapshotOptions = {
  assertHeld?: () => void;
  userId?: string | null;
  reason: FileVersionReason;
  note?: string | null;
  maxBytes?: number;
};

/** Best-effort: size over cap, missing file or read errors return null. */
export async function snapshotFileVersionBeforeOverwrite(input: SnapshotOptions & {
  fileEntryId: string;
  /** Also snapshot a recycle-bin entry (its bytes are still at its path). */
  includeDeleted?: boolean;
}): Promise<FileVersionView | null> {
  const entry = await prisma.fileEntry.findUnique({
    where: { id: input.fileEntryId },
    include: { storageNode: { select: storageFileNodeSelect } },
  });
  if (!entry || (entry.isDeleted && !input.includeDeleted) || entry.entryType !== "FILE") return null;
  const node = versionTarget(entry.storageNode);
  return node ? snapshotEntry(entry, node, input) : null;
}

async function snapshotEntry(
  entry: Awaited<ReturnType<typeof resolveAccessibleFileEntry>>, node: StorageFileNode, input: SnapshotOptions,
): Promise<FileVersionView | null> {
  const maxBytes = input.maxBytes ?? await getRuntimeSettingNumber("storage.fileVersionMaxBytes");

  // Size pre-check BEFORE buffering: reading a multi-GB overwrite source into
  // memory only to discard it over the cap would OOM the control plane. The
  // stat is metadata-only (fs.stat / sftp.stat / WebDAV HEAD).
  let sourceStat: { size: number; lastModifiedMs: number } | null;
  try {
    sourceStat = await statBackingObject({
      storageNode: node,
      relativePath: entry.relativePath,
    });
  } catch (err) {
    logError("file-version:stat-source-failed", err);
    return null;
  }
  if (!sourceStat) return null; // backing object already gone — nothing to snapshot
  if (sourceStat.size > maxBytes) {
    logError("file-version:skip-oversize", {
      fileEntryId: entry.id,
      size: sourceStat.size,
      maxBytes,
    });
    return null;
  }

  let buffer: Buffer;
  try {
    buffer = await readStorageFileBuffer(node, entry.relativePath, maxBytes);
  } catch (err) {
    logError("file-version:read-source-failed", err);
    return null;
  }

  if (buffer.byteLength > maxBytes) {
    logError("file-version:skip-oversize", {
      fileEntryId: entry.id,
      size: buffer.byteLength,
      maxBytes,
    });
    return null;
  }

  const checksum = crypto.createHash("sha256").update(buffer).digest("hex");
  for (let attempt = 0; attempt < 5; attempt++) {
    const versionNumber = await nextVersionNumber(entry.id);
    // A blob this attempt owns alone: two concurrent snapshots of the same
    // content used to write one path, and the one that lost the version
    // number race then deleted the file the winner's row points at.
    const blobRelativePath = path.posix.join(
      entry.storageNodeId,
      entry.id,
      `v${versionNumber}-${checksum.slice(0, 12)}-${crypto.randomUUID().slice(0, 8)}.bin`,
    );
    const abs = blobAbsolutePath(blobRelativePath);
    try {
      await mkdir(path.dirname(abs), { recursive: true });
      input.assertHeld?.();
      await writeFile(abs, buffer, { flag: "wx" });
    } catch (err) {
      // The history is a safety net, not a condition of saving: a directory the service cannot write (EACCES, a
      // full disk) used to turn the edit or upload that triggered the snapshot into a 500.
      await rm(abs, { force: true }).catch(() => undefined);
      input.assertHeld?.();
      logError("file-version:blob-write-failed", err);
      return null;
    }

    let row;
    try {
      input.assertHeld?.();
      row = await prisma.fileVersion.create({
        data: {
          fileEntryId: entry.id,
          storageNodeId: entry.storageNodeId,
          versionNumber,
          name: entry.name,
          relativePath: entry.relativePath,
          mimeType: entry.mimeType,
          sizeBytes: BigInt(buffer.byteLength),
          checksumSha256: checksum,
          blobRelativePath,
          reason: input.reason,
          note: input.note ?? null,
          createdByUserId: input.userId ?? null,
        },
        include: {
          createdBy: { select: { username: true, displayName: true } },
        },
      });
    } catch (err) {
      await rm(abs, { force: true }).catch(() => undefined);
      input.assertHeld?.();
      if (isUniqueViolation(err) && attempt < 4) continue;
      logError("file-version:create-failed", err);
      return null;
    }
    // Keep retention outside the snapshot catch so failures cannot remove an already recorded blob.
    input.assertHeld?.();
    await enforceRetention(entry.id, input.assertHeld).catch((err) => logError("file-version:retention-failed", err));
    return toView(row);
  }
  return null;
}

type VersionLocation = Pick<FileVersion, "storageNodeId" | "relativePath">;
type VersionRequest = { fileEntryId: string; versionId: string; session: SessionPayload };

// A move keeps the entry id. Check both locations against the same set of current grants.
async function readableVersions<T extends VersionLocation>(
  session: SessionPayload, entry: VersionLocation, operation: "read" | "write", versions: T[],
) {
  // An empty directory path represents the node root, never a file snapshot.
  const rows = versions.filter(row => row.storageNodeId && row.relativePath && row.relativePath !== ".");
  if (!rows.length) return [];
  // The current read was already authorized when the file was resolved.
  if (operation === "read" && rows.every(row => row.storageNodeId === entry.storageNodeId && row.relativePath === entry.relativePath)) {
    return rows;
  }
  const capabilities = await getStorageAccessCapabilities({ session, targets: [entry, ...rows] });
  const access = (target: VersionLocation) => {
    const key = getStorageAccessCapabilityKey(target);
    return key === null ? undefined : capabilities.get(key);
  };
  const current = access(entry);
  if (!(operation === "read" ? current?.canRead : current?.canWrite)) return [];
  return rows.filter(row => access(row)?.canRead);
}

async function resolveAccessibleVersion(input: VersionRequest, operation: "read" | "write", assertHeld?: () => void) {
  const entry = await resolveAccessibleFileEntry({ ...input, operation, assertHeld });
  const row = await prisma.fileVersion.findFirst({
    where: { id: input.versionId, fileEntryId: entry.id },
  });
  const [version] = await readableVersions(input.session, entry, operation, row ? [row] : []);
  if (!version) throw new NotFoundError(t("backend.storage.versionNotFound"));
  return { entry, version };
}

export async function listFileVersions(input: {
  fileEntryId: string;
  session: SessionPayload;
  limit?: number;
}): Promise<FileVersionView[]> {
  const entry = await resolveAccessibleFileEntry({
    fileEntryId: input.fileEntryId,
    session: input.session,
    operation: "read",
  });
  const maxVersions = 200;
  const limit = Math.min(Math.max(input.limit ?? maxVersions, 1), maxVersions);
  const rows = await prisma.fileVersion.findMany({
    where: { fileEntryId: input.fileEntryId },
    orderBy: { versionNumber: "desc" },
    take: maxVersions,
    include: {
      createdBy: { select: { username: true, displayName: true } },
    },
  });
  const visible = await readableVersions(input.session, entry, "read", rows);
  return visible.slice(0, limit).map(toView);
}

export async function getFileVersionForDownload(input: VersionRequest) {
  const { version } = await resolveAccessibleVersion(input, "read");
  const abs = blobAbsolutePath(version.blobRelativePath);
  await access(abs);
  return {
    version: toView(version),
    absolutePath: abs,
    stream: createReadStream(abs),
  };
}

export async function restoreFileVersion(input: VersionRequest & {
  /**
   * Restore even when the current content could not be saved as a restore
   * point first (too large for a version, or unreadable); the caller has
   * confirmed that the restore then cannot be undone.
   */
  allowWithoutRestorePoint?: boolean;
}): Promise<{ restored: FileVersionView; newRestorePoint: FileVersionView | null }> {
  const { entry: initial, version } = await resolveAccessibleVersion(input, "write");

  const abs = blobAbsolutePath(version.blobRelativePath);
  let buffer: Buffer;
  try {
    buffer = await readFile(abs);
  } catch {
    throw new BusinessError(t("backend.storage.versionBlobMissing"));
  }

  // Reject bit-rot / partial blobs before overwriting live storage.
  const blobChecksum = crypto.createHash("sha256").update(buffer).digest("hex");
  if (
    version.checksumSha256 &&
    version.checksumSha256.toLowerCase() !== blobChecksum.toLowerCase()
  ) {
    throw new BusinessError(t("backend.storage.versionChecksumMismatch"));
  }

  // A restore is a write of the version's bytes: the grant's maxFileBytes and
  // quota apply as they do today (they may have been lowered since the
  // version was taken). Acquire quota admission and path overwrite lock on ONE connection.
  const quota = await lockStorageWriteAccess({
    session: input.session,
    storageNodeId: initial.storageNodeId,
    relativePath: initial.relativePath,
    operation: "write",
    writeBytes: buffer.byteLength,
  });
  if (!quota.allowed) {
    throw new ForbiddenError(storageAccessDeniedCopy(quota.reason));
  }

  let restorePoint: FileVersionView | null;
  try {
    const { entry } = await resolveAccessibleVersion(input, "write", quota.assertHeld);
    // An administrator can rebind the same node while the restore waits for quota or the path lock.
    const node = versionTarget(entry.storageNode);
    if (!node || entry.storageNodeId !== initial.storageNodeId || entry.relativePath !== initial.relativePath ||
        !isDeepStrictEqual(entry.storageNode, initial.storageNode)) {
      throw new ConflictError(t("apiCopy.files.op.changed"));
    }

    // Snapshot and write through the same locked target, including any inherited SFTP endpoint.
    quota.assertHeld();
    restorePoint = await snapshotEntry(entry, node, {
      assertHeld: quota.assertHeld,
      userId: input.session.userId,
      reason: "RESTORE_POINT",
      note: `Before restore to v${version.versionNumber}`,
    });
    // The confirmation promised that snapshot. Without it the restore went
    // ahead and the current content was gone for good; now it needs the
    // caller's explicit consent, unless there is no current content to keep.
    if (!restorePoint && !input.allowWithoutRestorePoint) {
      const current = await statBackingObject({ storageNode: node, relativePath: entry.relativePath }).catch(() => undefined);
      if (current !== null) {
        throw new ConflictError(t("backend.storage.restorePointUnavailable"), { reason: "restore-point-unavailable" });
      }
    }

    quota.assertHeld();
    try {
      await writeStorageFileBuffer(node, entry.relativePath, buffer, quota.assertHeld);
    } catch (error) {
      if (quota.signal.aborted && error !== quota.signal.reason) throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
      throw error;
    }

    try {
      quota.assertHeld();
      await prisma.fileEntry.update({
        where: {
          id: entry.id, storageNodeId: entry.storageNodeId, relativePath: entry.relativePath,
          isDeleted: false, updatedAt: entry.updatedAt, storageNode: activeCustomerTeamWhere(input.session),
        },
        data: {
          size: BigInt(buffer.byteLength),
          mimeType: version.mimeType ?? entry.mimeType,
          checksumSha256: blobChecksum,
          updatedAt: new Date(),
        },
      });
    } catch (error) {
      // Both immutable version blobs remain available for operator reconciliation.
      if (quota.signal.aborted) throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
      throw new ConflictError(t("apiCopy.files.op.changed"), {
        reason: "restore-index-failed", restoredVersionId: version.id, restorePointId: restorePoint?.id,
        cause: error instanceof Error ? error.name : "UnknownError",
      });
    }
  } finally {
    await releaseStorageQuotaGuard(quota);
  }

  return {
    restored: toView(version),
    newRestorePoint: restorePoint,
  };
}

export async function createManualFileVersion(input: {
  fileEntryId: string;
  session: SessionPayload;
  note?: string | null;
}): Promise<FileVersionView> {
  await resolveAccessibleFileEntry({
    fileEntryId: input.fileEntryId,
    session: input.session,
    operation: "write",
  });
  const snap = await snapshotFileVersionBeforeOverwrite({
    fileEntryId: input.fileEntryId,
    userId: input.session.userId,
    reason: "MANUAL",
    note: input.note ?? null,
  });
  if (!snap) {
    throw new BusinessError(t("backend.storage.versionSnapshotFailed"));
  }
  return snap;
}
