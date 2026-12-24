import { supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";
import { joinStoragePath } from "@/lib/storage/path-utils";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { rm } from "node:fs/promises";
import * as path from "node:path";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { indexLinkedStorageImage } from "@/lib/image-bed/linked-storage";
import { publishLinkedCopy, rollbackLinkedCopy } from "@/lib/image-bed/linked-copy";
import { bedPaths, decodeImage, writeBedFiles } from "@/lib/image-bed/ingest";
import { logError } from "@/lib/logging";
import { lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import {
  storageFileNodeSelect,
  type StorageFileNode,
} from "@/lib/storage/file-content";
import type { SessionPayload } from "@/lib/auth/session";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";

// image/* minus SVG: SVG served inline can execute script (stored XSS).
const ALLOWED_MIME_PREFIXES = ["image/"];
const BLOCKED_MIME_TYPES = new Set(["image/svg+xml", "image/svg"]);
const BLOCKED_EXTENSIONS = new Set([".svg", ".svgz"]);

type UploadFile = {
  arrayBuffer(): Promise<ArrayBuffer>;
  name?: string;
  type?: string;
  size?: number;
};

function isUploadFile(v: unknown): v is UploadFile {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as UploadFile).arrayBuffer === "function"
  );
}

export async function uploadImage(formData: FormData, session: SessionPayload, locale: Locale) {
  let storageAccess: Awaited<ReturnType<typeof lockStorageWriteAccess>> | undefined;
  try {
    const file = formData.get("file");
    const album = String(formData.get("album") ?? "").trim() || undefined;
    if (album && album.length > 128) {
      throw new ValidationError(t("api.image.invalidImage", locale));
    }
    const storageNodeId =
      String(formData.get("storageNodeId") ?? "").trim() || undefined;
    const relativePath = storageNodeId ? String(formData.get("relativePath") ?? "") : undefined;

    if (!isUploadFile(file)) {
      throw new ValidationError(t("api.storage.missingUploadFile", locale));
    }

    const mimeType = file.type || "application/octet-stream";
    const originalNameEarly = file.name || "upload.bin";
    const extEarly = path.extname(originalNameEarly).toLowerCase();
    if (
      BLOCKED_MIME_TYPES.has(mimeType.toLowerCase()) ||
      BLOCKED_EXTENSIONS.has(extEarly)
    ) {
      throw new ValidationError(t("api.image.svgBlocked", locale));
    }
    if (!ALLOWED_MIME_PREFIXES.some((p) => mimeType.startsWith(p))) {
      throw new ValidationError(t("api.image.onlyImages", locale));
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const originalName = file.name || "untitled.png";
    const decoded = await decodeImage(buffer, locale);
    const { checksum, mime: detectedMime } = decoded;
    const paths = bedPaths(decoded.format);
    const { storageKey, originalPath } = paths;
    const writtenPaths = await writeBedFiles(paths, buffer);

    let linkedStorageRelativePath: string | null = null;
    let linkedStorageNode: StorageFileNode | null = null;
    let linkedVersion: string | null = null;

    // If linked to a storage node, also copy there (cloud storage integration)
    if (storageNodeId && relativePath !== undefined) {
      try {
        const target = joinStoragePath(relativePath, storageKey);
        if (!target.ok) throw new ValidationError(target.reason);
        storageAccess = await lockStorageWriteAccess({
          session,
          storageNodeId,
          relativePath: target.path,
          operation: "write",
          writeBytes: buffer.byteLength,
        });
        if (!storageAccess.allowed) {
          throw new ForbiddenError(storageAccessDeniedCopy(storageAccess.reason, locale));
        }
        const storageNode = await prisma.storageNode.findFirst({
          where: { id: storageNodeId, ...activeCustomerTeamWhere(session) },
          select: storageFileNodeSelect,
        });
        if (!storageNode || !supportsLinkedStorageCopy(storageNode.driver)) {
          throw new ValidationError(t("backend.storage.uploadNotSupported", locale));
        }
        await assertNotRecycled(storageNodeId, target.path, "write", storageNode.driver);
        linkedStorageRelativePath = target.path;
        linkedStorageNode = storageNode;
        linkedVersion = await publishLinkedCopy(storageNode, linkedStorageRelativePath, originalPath);
      } catch (error) {
        logError("image-bed:cloud-copy-failed", error);
        await Promise.allSettled([
          ...writtenPaths.map((filePath) => rm(filePath, { force: true })),
        ]);
        throw error;
      }
    }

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
          album,
          isPublic: false,
          storageNodeId: linkedStorageRelativePath && storageNodeId ? storageNodeId : undefined,
          relativePath: linkedStorageRelativePath || undefined,
          userId: session.userId,
          teamId: linkedStorageNode?.teamId ?? session.currentTeamId ?? null,
        },
      });
      if (linkedStorageRelativePath && storageNodeId) {
        await indexLinkedStorageImage({
          imageId: image.id,
          createdAt: image.createdAt,
          storageNodeId,
          relativePath: linkedStorageRelativePath,
          originalName,
          mimeType: detectedMime,
          size: buffer.byteLength,
          checksum,
          storageVersion: linkedVersion,
        });
      }
    } catch (error) {
      await Promise.allSettled([
        image?.id
          ? prisma.imageUpload.delete({ where: { id: image.id } })
          : Promise.resolve(),
        ...writtenPaths.map((filePath) => rm(filePath, { force: true })),
        linkedStorageNode && linkedStorageRelativePath
          ? rollbackLinkedCopy(linkedStorageNode, linkedStorageRelativePath, linkedVersion).catch((cleanupErr) => {
              logError("image-bed:linked-storage-rollback-failed", cleanupErr);
            })
          : Promise.resolve(),
      ]);
      throw error;
    }

    const publicUrl = `/api/images/${image.id}/file`;

    return { ...image, publicUrl };
  } finally {
    // Quota readers must see the committed FileEntry, or completed rollback.
    if (storageAccess) await releaseStorageQuotaGuard(storageAccess);
  }
}
