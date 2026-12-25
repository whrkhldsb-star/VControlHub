/**
 * 备份 → 异地 S3 上传 pipeline。
 *
 * 目标: 走完 "backup 完成 → (可选 gzip 压缩) → S3 putObject → 写 offsiteKey/offsiteUploadedAt/offsiteSize"
 * 整条链, 同时 best-effort: offsite 失败不影响 backup 本体的 COMPLETED 状态,
 * 只把失败原因写到 BackupRecord.errorMessage 让 UI / 日志可查。
 *
 * 设计要点:
 *   - 不引新依赖, 复用 M03 S3Client (s3-compatible 通用, 同样适用于 B2/R2/MinIO)
 *   - 走 Node 22 内置 zlib 压缩, 失败回退到原文件 PUT
 *   - 失败不抛 — 返 OffsiteUploadResult 让 caller 决定写日志还是改 DB
 *   - S3 key 规则: `${pathPrefix}${YYYY-MM-DD}/${backupId}-${type}${ext}`
 *     其中 ext = `.gz` 走压缩, `` 不压缩; pathPrefix 默认 `vcontrolhub-backups/`
 */
import { t } from "@/lib/i18n/service-translations";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { appTimeZoneDateKey } from "@/lib/datetime/time-zone";
import { createHash } from "node:crypto";
import { ChecksumMismatchError, verifyRecordedChecksum } from "@/lib/crypto/sha256-file";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { config as appConfig } from "@/lib/config/env";
import { runtimeTempRoot } from "@/lib/runtime/platform-paths";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { getSetting } from "@/lib/settings/service";
import { sendEmail } from "@/lib/notification/email";

import { readUploadedObject, receiptVersionId, S3Client, type S3ClientConfig, S3Error, validateOffsiteConfigForUse } from "@/lib/offsite";
import { loadOffsiteConfig } from "@/lib/settings/offsite";

import { compressBuffer, compressFileToGz } from "./compress";
import { offsiteFailure } from "./offsite-status";
import { catchUpOffsiteUploads, offsiteSkipReason } from "./offsite-catch-up";
import { resolveBackupPath, platformOffsiteDestination } from "./service-types";
import { PLATFORM_RECEIPT_PREFIX } from "@/lib/settings/internal-keys";

const logger = createLogger("backup-offsite-uploader");

export async function sendOffsiteFailureAlert(input: {
  recipient?: string | null;
  backupLabel: string;
  error: string;
}) {
  const recipient = input.recipient?.trim();
  if (!recipient) return false;
  try {
    const backup = localizeStoredSentence(input.backupLabel);
    await sendEmail({
      to: recipient,
      subject: t("backend.stored.offsiteMailSubject", { backup }),
      text: t("backend.stored.offsiteMailBody", { backup, error: localizeStoredSentence(input.error) }),
    });
    return true;
  } catch (error) {
    logger.warn("offsite failure alert delivery failed", {
      backupLabel: localizeStoredSentence(input.backupLabel, "en"),
      error: formatError(error),
    });
    return false;
  }
}

export type OffsiteUploadResult =
  | {
      ok: true;
      skipped: false;
      key: string;
      etag: string;
      originalSize: number;
      compressedSize: number;
      compressed: boolean;
      ratio: number;
      uploadedAt: Date;
    }
  | {
      ok: true;
      skipped: true;
      reason: "offsite_disabled" | "backup_not_completed" | "offsite_expired" | "already_uploaded" | "backup_busy";
    }
  | {
      ok: false;
      skipped: false;
      error: string;
      code: string;
    };

/**
 * 把指定 backup 推到 offsite S3 (best-effort)。
 * 不抛 — 返 OffsiteUploadResult 让 caller 决定怎么处理。
 */
type PlatformUpload = {
  backupId: string;
  projectRoot?: string;
  /**
   * Email the failure alert for this backup (default). The catch-up sweep
   * turns it off and sends one summary instead: per-record alerts from a
   * sweep meant one email per pending backup per attempt.
   */
  alert?: boolean;
  /** Optional lease-abort signal from a durable backup worker. */
  signal?: AbortSignal;
};

export async function uploadBackupToOffsite(input: PlatformUpload): Promise<OffsiteUploadResult> {
  if (input.signal?.aborted) {
    throw input.signal.reason ?? new Error("Offsite upload aborted");
  }
  let release;
  try {
    release = await tryAcquireAdvisoryLock("platform-backup-artifact", input.backupId);
    if (!release) return { ok: true, skipped: true, reason: "backup_busy" };
    input.signal?.throwIfAborted();
    return await uploadLocked(input);
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return { ok: false, skipped: false, code: "UploadError", error: "Offsite upload failed" };
  } finally {
    await release?.();
  }
}

/** Read back on the default request budget. A version ID alone only proves a PUT. */
async function readUploadMetadata(config: S3ClientConfig, key: string, put: { etag: string; versionId?: string }, size: number) {
  const reader = new S3Client({ ...config, timeoutMs: undefined });
  const versionId = receiptVersionId(put.versionId);
  if (!versionId) {
    const object = await readUploadedObject(reader, key, put);
    return { versionId, verified: !!object, modifiedAt: object?.modifiedAt };
  }
  const head = await reader.headObject(key, versionId).catch(() => null);
  const verified = !!head && head.versionId === versionId && !!put.etag && head.etag === put.etag && head.size === size;
  return { versionId, verified, modifiedAt: undefined };
}

async function uploadLocked(input: PlatformUpload): Promise<OffsiteUploadResult> {
  const projectRoot = input.projectRoot || appConfig.app.appDir || process.cwd();
  const alertOn = input.alert !== false;
  // Load the record first so every actionable failure can be persisted.
  const record = await prisma.backupRecord.findUnique({ where: { id: input.backupId } });
  if (!record) {
    return { ok: false, skipped: false, error: `Backup record ${input.backupId} does not exist`, code: "BackupNotFound" };
  }
  const reason = offsiteSkipReason(record);
  if (reason) return { ok: true, skipped: true, reason };

  let config;
  try {
    config = await loadOffsiteConfig();
  } catch (err) {
    return recordOffsiteFailure({
      record,
      code: "ConfigError",
      error: `Configuration load failed: ${formatError(err)}`,
    });
  }
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: "offsite_disabled" };
  }
  const issues = validateOffsiteConfigForUse(config);
  if (issues.length > 0) {
    return recordOffsiteFailure({
      record,
      recipient: alertOn ? config.failureAlertRecipient : null,
      code: "ConfigInvalid",
      error: `Offsite configuration invalid: ${issues.join("; ")}`,
    });
  }
  let fullPath: string;
  try {
    fullPath = resolveBackupPath(projectRoot, record.filePath);
  } catch (err) {
    return recordOffsiteFailure({
      record,
      recipient: alertOn ? config.failureAlertRecipient : null,
      code: "InvalidPath",
      error: `Invalid backup path: ${formatError(err)}`,
    });
  }
  let fileStat;
  try {
    fileStat = await stat(fullPath);
    if (!fileStat.isFile()) {
      return recordOffsiteFailure({
        record,
        recipient: alertOn ? config.failureAlertRecipient : null,
        code: "FileMissing",
        error: "Backup artifact is missing or is not a file",
      });
    }
  } catch (_err) {
    return recordOffsiteFailure({
      record,
      recipient: alertOn ? config.failureAlertRecipient : null,
      code: "FileMissing",
      error: "Backup artifact is missing or cannot be read",
    });
  }
  let compressSetting: string;
  try {
    compressSetting = (await getSetting("offsite.compress")) || "true";
  } catch (err) {
    return recordOffsiteFailure({
      record,
      recipient: alertOn ? config.failureAlertRecipient : null,
      code: "SettingError",
      error: `Compression setting load failed: ${formatError(err)}`,
    });
  }
  const shouldCompress = compressSetting !== "false" && !record.filePath.endsWith(".gz");
  // Prefer streaming gzip for larger artifacts to avoid full-file double buffering.
  const STREAM_COMPRESS_THRESHOLD_BYTES = 8 * 1024 * 1024;
  let body: Buffer | null = null;
  let uploadPath: string | null = null;
  let originalSize = fileStat.size;
  let compressedSize = fileStat.size;
  let ratio = 1;
  let compressed = false;
  let tempGzPath: string | null = null;
  try {
    input.signal?.throwIfAborted();
    if (shouldCompress && fileStat.size >= STREAM_COMPRESS_THRESHOLD_BYTES) {
      const tempDir = await mkdtemp(path.join(runtimeTempRoot(), "vch-offsite-"));
      tempGzPath = path.join(tempDir, `${record.id}.gz`);
      const result = await compressFileToGz(fullPath, tempGzPath);
      verifyRecordedChecksum(result.checksumSha256, record.checksumSha256);
      uploadPath = tempGzPath;
      originalSize = result.originalSize;
      compressedSize = result.compressedSize;
      ratio = result.ratio;
      compressed = true;
    } else if (!shouldCompress && fileStat.size >= STREAM_COMPRESS_THRESHOLD_BYTES) {
      uploadPath = fullPath;
    } else {
      const rawBuf = await readFile(fullPath);
      input.signal?.throwIfAborted();
      verifyRecordedChecksum(createHash("sha256").update(rawBuf).digest("hex"), record.checksumSha256);
      if (shouldCompress) {
        const result = compressBuffer(rawBuf);
        body = result.data;
        originalSize = result.originalSize;
        compressedSize = result.compressedSize;
        ratio = result.ratio;
        compressed = true;
      } else {
        body = rawBuf;
      }
    }
  } catch (err) {
    if (tempGzPath) {
      await rm(path.dirname(tempGzPath), { recursive: true, force: true }).catch(() => {});
    }
    if (input.signal?.aborted) throw err;
    return recordOffsiteFailure({
      record,
      recipient: alertOn ? config.failureAlertRecipient : null,
      code: err instanceof ChecksumMismatchError ? "ChecksumMismatch" : "CompressError",
      error: `Prepare upload body failed: ${formatError(err)}`,
    });
  }
  const ext = compressed ? ".gz" : "";
  const contentType = compressed ? "application/gzip" : "application/octet-stream";
  const dateStr = appTimeZoneDateKey(new Date());
  const prefix = (config.pathPrefix || "vcontrolhub-backups/").replace(/\/+$/, "") + "/";
  const key = `${prefix}${dateStr}/${record.id}-${record.type.toLowerCase()}${ext}`;
  const clientConfig: S3ClientConfig = {
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    timeoutMs: 30 * 60 * 1000,
  };
  try {
    input.signal?.throwIfAborted();
    const client = new S3Client(clientConfig);
    const put = uploadPath
      ? await client.putFile(key, uploadPath, contentType, compressed ? undefined : record.checksumSha256, ...(input.signal ? [input.signal] : []))
      : await client.putObject(key, body!, contentType, ...(input.signal ? [input.signal] : []));
    const { etag } = put;
    const { versionId, verified, modifiedAt } = await readUploadMetadata(clientConfig, key, put, compressedSize);
    // 7. 写 DB (always persist receipt once the remote object upload succeeded)
    const uploadedAt = new Date();
    const receiptKey = PLATFORM_RECEIPT_PREFIX + record.id;
    const receipt = JSON.stringify({
      destination: platformOffsiteDestination(config), key, versionId, type: record.type,
      uploadedAt, etag, modifiedAt, verifiedAt: verified ? uploadedAt : undefined,
    });
    await prisma.$transaction([
      prisma.setting.upsert({
        where: { key: receiptKey },
        create: { key: receiptKey, value: receipt },
        update: { value: receipt },
      }),
      prisma.backupRecord.update({
        where: { id: record.id, status: "COMPLETED", offsiteKey: null, offsiteSize: null },
        data: {
          offsiteKey: key,
          offsiteUploadedAt: uploadedAt,
          offsiteSize: String(compressedSize),
          errorMessage: null,
        },
      }),
    ]);
    const metrics = { key, etag, originalSize, compressedSize, ratio };
    logger.info("offsite upload ok", { backupId: record.id, ...metrics });
    return { ok: true, skipped: false, ...metrics, compressed, uploadedAt };
  } catch (err) {
    if (input.signal?.aborted) throw err;
    const message = formatError(err);
    const code = err instanceof ChecksumMismatchError ? "ChecksumMismatch" : err instanceof S3Error ? err.code : "UploadError";
    return recordOffsiteFailure({
      record,
      recipient: alertOn ? config.failureAlertRecipient : null,
      code,
      error: message,
    });
  } finally {
    if (tempGzPath) {
      await rm(path.dirname(tempGzPath), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function retryPendingOffsiteUploads(input: {
  projectRoot?: string;
  limit?: number;
  signal?: AbortSignal;
} = {}) {
  return catchUpOffsiteUploads(
    input,
    page => prisma.backupRecord.findMany(page),
    backupId => uploadBackupToOffsite({ backupId, projectRoot: input.projectRoot, alert: false, signal: input.signal }),
  );
}

async function recordOffsiteFailure(input: {
  record: { id: string; type: string };
  recipient?: string | null;
  code: string;
  error: string;
}): Promise<OffsiteUploadResult> {
  const failMessage = offsiteFailure(`${input.code}: ${input.error}`);
  await prisma.backupRecord.update({
    where: { id: input.record.id },
    data: { errorMessage: failMessage },
  }).catch((dbErr) => {
    logger.warn("offsite upload: failed to record error message", {
      backupId: input.record.id,
      error: formatError(dbErr),
    });
  });
  logger.error("offsite upload failed", {
    backupId: input.record.id,
    code: input.code,
    error: input.error,
  });
  await sendOffsiteFailureAlert({
    recipient: input.recipient,
    backupLabel: `${input.record.type} ${input.record.id}`,
    error: `${input.code}: ${input.error}`,
  });
  return { ok: false, skipped: false, error: input.error, code: input.code };
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
