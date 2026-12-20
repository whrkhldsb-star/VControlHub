import { statSync } from "node:fs";
import { offsiteDestination, readUploadedObject, receiptVersionId } from "@/lib/storage/offsite/destination";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { sendOffsiteFailureAlert } from "./offsite-uploader";
import { catchUpOffsiteUploads, offsiteSkipReason } from "./offsite-catch-up";
import { buildPortableLocalPath, resolveVpsBackupFilePath } from "./vps-backup-artifacts";

const vpsBackupLogger = createLogger("vps-backup");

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
  if (!record?.localPath) {
    return { ok: true, skipped: true, reason: "backup_not_completed" };
  }
  const reason = offsiteSkipReason(record);
  if (reason) return { ok: true, skipped: true, reason };

  let alertRecipient: string | null = null;
  try {
    const [{ loadOffsiteConfig }, { validateOffsiteConfigForUse }] =
      await Promise.all([import("@/lib/settings/offsite"), import("@/lib/storage/offsite/schema")]);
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
    // Read back on the default request budget: the upload's allowance is for the transfer.
    const object = await readUploadedObject(new S3Client(offsiteConfig), offsiteKey, uploaded);
    await prisma.vpsBackupRecord.update({
      where: { id: record.id },
      data: {
        offsiteKey,
        offsiteDestination: offsiteDestination(offsiteConfig),
        offsiteVersionId: receiptVersionId(uploaded.versionId),
        offsiteUploadedAt: new Date(),
        offsiteSize: localStat.size.toString(),
        offsiteEtag: object?.etag ?? null,
        offsiteModifiedAt: object?.modifiedAt ?? null,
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
  return catchUpOffsiteUploads(
    input,
    page => prisma.vpsBackupRecord.findMany({ ...page, where: { ...page.where, localPath: { not: null } } }),
    id => uploadVpsBackupToOffsite(id, { alert: false, signal: input.signal }),
  );
}
