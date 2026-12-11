import { joinStoragePath } from "@/lib/storage/path-utils";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * TR-009 55c: POST /api/images/upload/[id]/complete — finalize a chunked
 * upload session.
 *
 * URL params: id = MediaUploadSession.id
 * Body: empty (we assemble from disk).
 *
 * Behaviour:
 *   1. assembleMediaUploadChunks() reads all chunks from disk
 *   2. extract metadata + generate thumbnail + WebP + AVIF variants
 *   3. persist original + variants to UPLOAD_DIR + create ImageUpload row
 *   4. mark session COMPLETED with the new imageId as resultImageId
 *
 * Returns: { session: MediaUploadSessionView, image: { id, publicUrl } }
 * Permission: image:write and storage:write (session-based, owner-scoped via service).
 */
import * as crypto from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { NextResponse } from "next/server";

import { withApiRoute } from "@/lib/http/api-guard";
import { IMAGE_UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";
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
import {
  assembleMediaUploadChunks,
  completeMediaUploadSession,
  cleanupMediaUploadTempDir,
  MediaUploadError,
} from "@/lib/upload/service";
import { auditUserAction } from "@/lib/audit/service";
import { beginUploadFinalization, recordFinalizationFailure } from "@/lib/upload/finalization-lease";
import { UploadOutcomeUnknownError, ForbiddenError, ValidationError } from "@/lib/errors";
import { getServerLocale } from "@/lib/i18n/translations";
import { t } from "@/lib/i18n/service-translations";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/types";
import { lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import {
  storageFileNodeSelect,
  type StorageFileNode,
} from "@/lib/storage/file-content";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params;
  const locale = await getServerLocale();
  let storageAccess: Awaited<ReturnType<typeof lockStorageWriteAccess>> | undefined;
  return withApiRoute(
    request,
    {
      // Completing makes the image: image:write, and storage:write below. A
      // session opened by the storage uploader (storage:write only) could
      // otherwise be finished here as an image.
      permission: "image:write",
      optionalTokenPermissions: ["storage:write"],
      rateLimit: IMAGE_UPLOAD_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.complete.upload.session.dae9f71c"),
    },
    async ({ session }) => {
      if (!sessionHasPermission(session, "storage:write")) {
        throw new ForbiddenError(t("api.storage.writeDenied", await getServerLocale()));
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
      if (Number(existing.totalSize) > MAX_IMAGE_UPLOAD_BYTES) {
        throw new ValidationError(
          apiCopy("apiCopy.image.upload.exceeds.bytes.fdabc347", { v0: String(MAX_IMAGE_UPLOAD_BYTES) }),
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
          apiCopy("apiCopy.image.upload.exceeds.bytes.fdabc347", { v0: String(MAX_IMAGE_UPLOAD_BYTES) }),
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
        if (!node || (node.driver !== "LOCAL" && node.driver !== "SFTP")) throw new ValidationError(apiCopy("apiCopy.storage.node.does.not.support.media.uploads.0d4e9d55"));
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

      return NextResponse.json({
        session: view,
        image: {
          id: image.id,
          publicUrl: `/api/images/${image.id}/file`,
        },
      });
      } catch (error) {
        if (!resumedForRetry) {
          const failure = await recordFinalizationFailure(lease);
          if (failure.changed && !failure.review) await cleanupMediaUploadTempDir(sessionId).catch((err) => logError("media-upload:cleanup-failed", err));
          if (failure.review) throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
        }
        throw error;
      } finally {
        lease.stop();
      }
    },
  ).finally(async () => {
    await releaseStorageQuotaGuard(storageAccess);
  });
}
