import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import path, { relative as relativePath, resolve as resolvePath } from "node:path";
import { deleteVpsOffsiteCopy } from "./vps-offsite-receipt";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { config } from "@/lib/config/env";
import { t } from "@/lib/i18n/service-translations";
import { isPortableArtifactPath } from "./artifact";
import { vpsBackupArtifactExtension } from "./vps-backup-presets";

/**
 * Validate a portable VPS backup relative path (as stored in DB).
 * Rejects absolute paths, null bytes, backslashes, and `..` segments.
 */
export function assertPortableVpsBackupPath(localPath: string): string {
  const value = localPath.trim();
  if (!isPortableArtifactPath(value)) {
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
export function buildPortableLocalPath(
  serverId: string,
  recordId: string,
  backupType: string,
): string {
  return `storage/vps-backups/${artifactSegment(serverId)}/${artifactSegment(backupType)}-${artifactSegment(recordId)}.${vpsBackupArtifactExtension(backupType)}`;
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

export function prepareArchiveDirectory(portablePath: string) {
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
}

export function removeLocalArchive(localPath: string) {
  try {
    unlinkSync(resolveVpsBackupFilePath(localPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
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
    select: {
      localPath: true, status: true, offsiteKey: true, offsiteDestination: true, offsiteVersionId: true, offsiteUploadedAt: true, offsiteSize: true,
      offsiteEtag: true, offsiteModifiedAt: true,
    },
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
  const offsite = {
    offsiteKey: record.offsiteKey, offsiteDestination: record.offsiteDestination, offsiteVersionId: record.offsiteVersionId,
    offsiteUploadedAt: record.offsiteUploadedAt, offsiteSize: record.offsiteSize,
  };
  const claimed = await prisma.vpsBackupRecord.updateMany({
    where: { id: recordId, status: record.status, localPath: record.localPath, ...offsite },
    data: { status: "DELETING", localDeleteRequestedAt: null },
  });
  if (!claimed.count) throw new ConflictError(t("vpsBackupApi.errorDeleteRunningRecord"));

  if (record.offsiteKey) {
    await deleteVpsOffsiteCopy(record.offsiteKey, record);
    await prisma.vpsBackupRecord.update({
      where: { id: recordId, status: "DELETING", ...offsite },
      data: { offsiteKey: null, offsiteDestination: null, offsiteVersionId: null, offsiteUploadedAt: null, offsiteSize: null, offsiteEtag: null, offsiteModifiedAt: null },
    });
  }

  if (record.localPath) {
    removeLocalArchive(record.localPath);
    await prisma.vpsBackupRecord.update({
      where: { id: recordId, status: "DELETING", localPath: record.localPath }, data: { localPath: null },
    });
  }
  const deleted = await prisma.vpsBackupRecord.deleteMany({ where: { id: recordId, status: "DELETING", localPath: null, offsiteKey: null } });
  if (!deleted.count) throw new ConflictError(t("vpsBackupApi.errorDeleteRecordFailed"));
}
