import { supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";
import { joinStoragePath } from "@/lib/storage/path-utils";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { apiCopy } from "@/lib/i18n/api-copy";
import * as crypto from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { UPLOAD_DIR } from "@/lib/image-bed/constants";
import { indexLinkedStorageImage } from "@/lib/image-bed/linked-storage";
import { publishLinkedCopy } from "@/lib/image-bed/linked-copy";
import {
  canonicalImageMime,
  extractMetadata,
  generateThumbnail,
  MAX_IMAGE_PIXELS,
} from "@/lib/image/service";
import { logError } from "@/lib/logging";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { seesAllCustomers, teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assembleMediaUploadChunks } from "@/lib/upload/service";
import { completeMediaUploadSession } from "@/lib/storage/upload-session";
import { cleanupMediaUploadTempDir } from "@/lib/storage/upload-chunks";
import { MediaUploadError } from "@/lib/storage/upload-types";
import { auditUserAction } from "@/lib/auth/audit-log";
import { beginUploadFinalization, recordFinalizationFailure } from "@/lib/storage/upload-lease";
import { UploadOutcomeUnknownError, ForbiddenError, ValidationError } from "@/lib/errors";
import { formatBytes } from "@/lib/format/bytes";
import { t } from "@/lib/i18n/service-translations";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/types";
import { lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import {
  storageFileNodeSelect,
  type StorageFileNode,
} from "@/lib/storage/file-content";
import type { SessionPayload } from "@/lib/auth/session";
import type { Locale } from "@/lib/i18n/core";

export async function completeImageUpload(session: SessionPayload, sessionId: string, locale: Locale) {
  if (!sessionHasPermission(session, "storage:write")) {
    throw new ForbiddenError(t("api.storage.writeDenied", locale));
  }
  // Reject legacy sessions created before the image-specific cap without
  // assembling their chunks into memory.
  const existing = await prisma.mediaUploadSession.findFirst({
    where: {
      id: sessionId,
      userId: session.userId,
      ...(seesAllCustomers(session) ? {} : { teamId: session.currentTeamId ?? null }),
      teamBound: true,
    },
    select: {
      teamId: true,
      filename: true,
      mimeType: true,
      totalSize: true,
      storageNodeId: true,
      relativePath: true,
      status: true,
      expiresAt: true,
      totalChunks: true,
      receivedChunks: true,
    },
  });
  if (!existing) {
    throw new ValidationError(apiCopy("apiCopy.upload.session.not.found.or.does.not.belong.to.the.current.user.134b524c"), {
      code: "session_not_found",
    });
  }
  if (existing.totalSize > BigInt(MAX_IMAGE_UPLOAD_BYTES)) {
    throw new ValidationError(
      apiCopy("apiCopy.image.upload.exceeds.bytes.fdabc347", { v0: formatBytes(MAX_IMAGE_UPLOAD_BYTES) }),
      { code: "total_size_too_large" },
    );
  }

  if (!["PENDING", "UPLOADING"].includes(existing.status) || existing.expiresAt.getTime() <= Date.now()) {
    throw new ValidationError(t("backend.storage.uploadSessionNotActive", locale), { code: "session_not_active" });
  }
  const received = new Set(existing.receivedChunks);
  if (received.size !== existing.totalChunks || Array.from({ length: existing.totalChunks }, (_, index) => index).some((index) => !received.has(index))) {
    throw new ValidationError(t("backend.storage.chunksMissing", locale), { code: "chunks_incomplete" });
  }
  // Freeze the chunks before reading or decoding them. This update and a
  // concurrent chunk replacement acquire the same PostgreSQL row lock.
  const lease = await beginUploadFinalization(sessionId, session.userId, existing.teamId ?? null);
  let resumedForRetry = false;
  let storageAccess: Awaited<ReturnType<typeof lockStorageWriteAccess>> | undefined;

  try {
    let assembled: Buffer;
    try {
      assembled = await assembleMediaUploadChunks(sessionId, session.userId, { requireFinalizing: true });
    } catch (err) {
      if (err instanceof MediaUploadError) {
        throw new ValidationError(err.message, { code: err.code });
      }
      throw err;
    }
    if (assembled.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
      throw new ValidationError(
        apiCopy("apiCopy.image.upload.exceeds.bytes.fdabc347", { v0: formatBytes(MAX_IMAGE_UPLOAD_BYTES) }),
        { code: "total_size_too_large" },
      );
    }

    const { filename } = existing;

    // Mirror the single-shot /api/images/upload/route.ts pipeline.
    const checksum = crypto
      .createHash("sha256")
      .update(assembled)
      .digest("hex");

    let imgWidth: number | null = null;
    let imgHeight: number | null = null;
    let detectedMime = "application/octet-stream";
    let detectedFormat: string;
    try {
      const meta = await extractMetadata(assembled);
      if (!meta.format || meta.format === "svg" || meta.width <= 0 || meta.height <= 0) throw new Error("Invalid image dimensions or format");
      // Decompression-bomb guard (see single-shot route). Reject gigapixel
      // dimensions with a clear message before running the variant encoders.
      if (meta.width * meta.height > MAX_IMAGE_PIXELS) {
        throw new ValidationError(t("api.image.dimensionsTooLarge", locale));
      }
      imgWidth = meta.width || null;
      imgHeight = meta.height || null;
      // Persist sharp's byte-sniffed MIME, not the session-declared type.
      detectedMime = canonicalImageMime(meta.format);
      detectedFormat = meta.format;
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      throw new ValidationError(t("api.image.invalidImage", locale));
    }

    // Match the direct upload path: variants must never overwrite the original.
    const storageKey = `${crypto.randomUUID()}.${detectedFormat}`;
    const ext = path.extname(storageKey).toLowerCase();
    const base = path.basename(storageKey, ext);
    const thumbName = `${base}_thumb.webp`;
    const originalPath = path.join(UPLOAD_DIR, storageKey);
    const thumbPath = path.join(UPLOAD_DIR, thumbName);

    let linkedStorageRelativePath: string | null = null;
    let linkedStorageNode: StorageFileNode | null = null;
    if (existing.storageNodeId) {
      // Sessions initialized before root directories were persisted use null here.
      const target = joinStoragePath(existing.relativePath ?? "", storageKey);
      if (!target.ok) throw new ValidationError(target.reason);
      linkedStorageRelativePath = target.path;
      try {
        storageAccess = await lockStorageWriteAccess({ session, storageNodeId: existing.storageNodeId, relativePath: target.path, operation: "write", writeBytes: assembled.byteLength });
      } catch (error) {
        resumedForRetry = await lease.resumeBeforePublication().catch(() => false);
        throw error;
      }
      if (!storageAccess.allowed) throw new ForbiddenError(storageAccessDeniedCopy(storageAccess.reason));
      const node = await prisma.storageNode.findFirst({ where: { id: existing.storageNodeId, ...teamWhere(session), teamId: existing.teamId }, select: storageFileNodeSelect });
      if (!node || !supportsLinkedStorageCopy(node.driver)) throw new ValidationError(apiCopy("apiCopy.storage.node.does.not.support.media.uploads.0d4e9d55"));
      await assertNotRecycled(node.id, target.path, "write", node.driver);
      linkedStorageNode = node;
    }
    await lease.beforeWrite({ kind: "image", storageKey, checksum, paths: [originalPath, thumbPath], storageNodeId: existing.storageNodeId, relativePath: linkedStorageRelativePath });
    await mkdir(UPLOAD_DIR, { recursive: true });

    {
      const [originalResult] = await Promise.allSettled([
        writeFile(originalPath, assembled),
        (async () => {
          try {
            const thumb = await generateThumbnail(assembled);
            await writeFile(thumbPath, thumb);
          } catch (err) {
            logError("media-upload:thumbnail-failed", err);
          }
        })(),
      ]);
      if (originalResult.status === "rejected") throw originalResult.reason;
    }

    let linkedVersion: string | null = null;
    if (linkedStorageNode && linkedStorageRelativePath) {
      await lease.assertActive();
      linkedVersion = await publishLinkedCopy(linkedStorageNode, linkedStorageRelativePath, originalPath);
    }

    await lease.assertActive();
    const result = await prisma.$transaction(async (tx) => {
      const image = await tx.imageUpload.create({
        data: {
          filename,
          storageKey,
          mimeType: detectedMime,
          sizeBytes: assembled.byteLength,
          width: imgWidth,
          height: imgHeight,
          checksum,
          isPublic: false,
          storageNodeId: linkedStorageRelativePath ? existing.storageNodeId : undefined,
          relativePath: linkedStorageRelativePath || undefined,
          userId: session.userId,
          teamId: existing.teamId,
        },
      });
      if (linkedStorageRelativePath && existing.storageNodeId) {
        await indexLinkedStorageImage({
          imageId: image.id,
          createdAt: image.createdAt,
          storageNodeId: existing.storageNodeId,
          relativePath: linkedStorageRelativePath,
          originalName: filename,
          mimeType: detectedMime,
          size: assembled.byteLength,
          checksum,
          storageVersion: linkedVersion,
        }, tx);
      }
      const view = await completeMediaUploadSession({
        sessionId,
        userId: session.userId,
        buffer: assembled,
        resultImageId: image.id,
        allowedStatuses: ["FINALIZING"],
        transaction: tx,
        finalizationToken: lease.token,
      });
      return { image, view };
    });

    const { image, view } = result;
    await cleanupMediaUploadTempDir(sessionId).catch((error) => {
      logError("media-upload:cleanup-failed", error);
    });

    await auditUserAction(
      session.userId,
      "media.upload.complete",
      {
        sessionId,
        imageId: image.id,
        sizeBytes: assembled.byteLength,
        filename,
        mimeType: detectedMime,
      },
      "INFO",
      session.currentTeamId,
    );

    return {
      session: view,
      image: {
        id: image.id,
        publicUrl: `/api/images/${image.id}/file`,
      },
    };
  } catch (error) {
    if (!resumedForRetry) {
      const failure = await recordFinalizationFailure(lease);
      if (failure.changed && !failure.review) await cleanupMediaUploadTempDir(sessionId).catch((err) => logError("media-upload:cleanup-failed", err));
      if (failure.review) throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
    }
    throw error;
  } finally {
    try {
      lease.stop();
    } finally {
      await releaseStorageQuotaGuard(storageAccess);
    }
  }
}
