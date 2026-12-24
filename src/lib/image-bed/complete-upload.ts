import { supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";
import { joinStoragePath } from "@/lib/storage/path-utils";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { apiCopy } from "@/lib/i18n/api-copy";
import { bedPaths, decodeImage, writeBedFiles } from "@/lib/image-bed/ingest";
import { indexLinkedStorageImage } from "@/lib/image-bed/linked-storage";
import { publishLinkedCopy } from "@/lib/image-bed/linked-copy";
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

    const decoded = await decodeImage(assembled, locale);
    const { checksum, mime: detectedMime } = decoded;
    const paths = bedPaths(decoded.format);
    const { storageKey, originalPath, thumbPath } = paths;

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
    await writeBedFiles(paths, assembled);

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
          width: decoded.width,
          height: decoded.height,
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
