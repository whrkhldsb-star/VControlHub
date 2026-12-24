import { supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";
import { bedPaths, decodeImage, writeBedFiles } from "@/lib/image-bed/ingest";
import { apiCopy } from "@/lib/i18n/api-copy";
import { rm } from "node:fs/promises";
import * as path from "node:path";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { statBackingObject } from "@/lib/storage/fs-backend";
import { normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import { readStorageFileBuffer, storageFileNodeSelect } from "@/lib/storage/file-content";
import { IMAGE_EXTENSIONS } from "@/lib/storage/mime-constants";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/types";
import { t } from "@/lib/i18n/service-translations";
import type { SessionPayload } from "@/lib/auth/session";
import type { Locale } from "@/lib/i18n/core";
import { storageResult } from "@/lib/storage/operation-result";
import type { z } from "zod";
import type { publishImageSchema } from "@/lib/image-bed/schema";

const BLOCKED_IMAGE_EXTENSIONS = new Set([".svg", ".svgz"]);

export async function publishImageFromStorage(session: SessionPayload, body: z.infer<typeof publishImageSchema>, locale: Locale) {
  const { storageNodeId, filename, album } = body;

  // Verify the storage node exists, is in team scope, and is a supported driver.
  const storageNode = await prisma.storageNode.findFirst({
    where: { id: storageNodeId, ...activeCustomerTeamWhere(session) },
    select: storageFileNodeSelect,
  });
  if (!storageNode) {
    return storageResult({ error: apiCopy("apiCopy.storage.node.not.found.3b3ec488") }, 404);
  }
  if (!supportsLinkedStorageCopy(storageNode.driver)) {
    return storageResult({ error: apiCopy("apiCopy.only.local.or.sftp.storage.nodes.are.supported.9b2a16c9") }, 400);
  }

  const normalized = normalizeStorageRelativePath(body.relativePath);
  if (!normalized.ok) throw new ValidationError(normalized.reason);
  const relativePath = normalized.path;
  const ext = path.extname(relativePath).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext) || BLOCKED_IMAGE_EXTENSIONS.has(ext))
    return storageResult({ error: apiCopy("apiCopy.unsupported.file.type.c24bdea9") }, 400);

  const readAccess = await assertStorageAccess({
    session,
    storageNodeId,
    relativePath,
    operation: "read",
  });
  if (!readAccess.allowed) {
    // The reason is a code ("no_access"); it was sent to the client as the message.
    throw new ForbiddenError(storageAccessDeniedCopy(readAccess.reason));
  }
  // A file in the recycle bin keeps its bytes at its path: publishing it handed a teammate's deleted image
  // a new, possibly public, life on the image bed.
  await assertNotRecycled(storageNodeId, relativePath, "read", storageNode.driver);

  // Size pre-check BEFORE buffering the file: reading a multi-GB storage
  // object into memory only to reject it over the cap would OOM the route.
  // statBackingObject is metadata-only (fs.stat / sftp.stat).
  const sourceStat = await statBackingObject({
    storageNode,
    relativePath,
  });
  if (sourceStat && sourceStat.size > MAX_IMAGE_UPLOAD_BYTES) {
    throw new ValidationError(t("api.image.fileTooLarge", locale));
  }

  // Read file from storage after the exact storage path has been authorized.
  const buffer = await readStorageFileBuffer(storageNode, relativePath, MAX_IMAGE_UPLOAD_BYTES);
  const decoded = await decodeImage(buffer, locale);
  const { checksum, mime: detectedMime } = decoded;
  const originalName = filename || path.basename(relativePath);

  const effectiveTeamId = storageNode.teamId ?? session.currentTeamId ?? null;
  const release = await acquireAdvisoryLock("image-publish", JSON.stringify([effectiveTeamId, session.userId, checksum]));
  try {
    // Check for duplicate within the caller's tenant only (never leak other teams' rows), and only among images
    // the caller may see: their own, or public ones — another member's private image is not theirs to reuse.
    const existing = await prisma.imageUpload.findFirst({
      where: {
        checksum,
        ...(effectiveTeamId
          ? { teamId: effectiveTeamId, OR: [{ userId: session.userId }, { isPublic: true }] }
          : { teamId: null, userId: session.userId }),
      },
    });
    if (existing) {
      // Do not expose another member's private storageNodeId/relativePath/album
      // metadata when deduplicating against a teammate's public image.
      const owned = existing.userId === session.userId;
      const imagePayload = owned && body.makePublic && !existing.isPublic
        ? await prisma.imageUpload.update({
            where: { id: existing.id, userId: session.userId, teamId: effectiveTeamId, checksum },
            data: { isPublic: true },
          })
        : owned ? existing : { id: existing.id, isPublic: existing.isPublic, publicUrl: `/api/images/${existing.id}/file` };
      return storageResult({
        image: imagePayload,
        publicUrl: `/api/images/${existing.id}/file`,
        message: apiCopy("apiCopy.file.already.exists.checksum.matched.skipping.upload.e8e53f41"),
      });
    }

    // Written before the index row. If the DB write fails, they are removed again so the API cannot report a failed
    // upload while leaving an orphan public object.
    const paths = bedPaths(decoded.format);
    const { storageKey } = paths;
    const written = await writeBedFiles(paths, buffer);

    // Create DB record
    let image;
    try {
      image = await prisma.imageUpload.create({
        data: {
          filename: originalName,
          storageKey,
          mimeType: detectedMime,
          sizeBytes: buffer.byteLength,
          width: decoded.width,
          height: decoded.height,
          checksum,
          album: album?.trim() || undefined,
          isPublic: body.makePublic === true,
          storageNodeId,
          relativePath,
          userId: session.userId,
          teamId: effectiveTeamId,
        },
      });
    } catch (error) {
      await Promise.all(written.map((file) =>
        rm(file, { force: true }).catch((cleanupError) => {
          logError("image-bed:publish-from-storage-cleanup", cleanupError);
        }),
      ));
      throw error;
    }

    return storageResult({
      image,
      publicUrl: `/api/images/${image.id}/file`,
    }, 201);
  } finally { await release(); }
}
