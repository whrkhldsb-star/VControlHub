import * as crypto from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { Prisma } from "@prisma/client";

import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { NotFoundError } from "@/lib/errors";
import { prisma } from "@/lib/db";
import { serializeBigInt } from "@/lib/format/bigint-json";
import { t } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { uploadTmpDir } from "@/lib/runtime/work-dirs";
import { assertStorageAccess } from "./access-control";
import { storageAccessDeniedCopy } from "./access-denied";
import { supportsLinkedStorageCopy } from "./drivers/capabilities";
import { getStorageFileNode } from "./file-content";
import { pathEquals } from "./path-filter";
import { isCaseInsensitiveStorageNode } from "./path-utils";
import { cleanupMediaUploadTempDir, sessionDir } from "./upload-chunks";
import { freeBytesOn, readStorageUploadMaxBytes, requiredUploadHeadroom, withUploadBudget } from "./upload-limits";
import { captureUploadTarget, type UploadTarget } from "./upload-target";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_SESSION_TTL_MS,
  MediaUploadError,
  type InitMediaUploadInput,
  type MediaUploadSessionView,
} from "./upload-types";

function ttlExpiry(ttlMs: number): Date {
  return new Date(Date.now() + ttlMs);
}

/** Convert a Prisma row to the public view shape, computing missingChunks. */
export function toUploadSessionView(row: {
  id: string;
  filename: string;
  mimeType: string;
  totalSize: bigint;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  storageNodeId: string | null;
  relativePath: string | null;
  status: string;
  resultImageId: string | null;
  checksum: string | null;
  errorMessage: string | null;
  recoveryRequired?: boolean;
  expiresAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): MediaUploadSessionView {
  const received = [...row.receivedChunks].sort((a, b) => a - b);
  const receivedSet = new Set(received);
  const missing: number[] = [];
  for (let i = 0; i < row.totalChunks; i++) {
    if (!receivedSet.has(i)) missing.push(i);
  }
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    totalSize: serializeBigInt(row.totalSize),
    chunkSize: row.chunkSize,
    totalChunks: row.totalChunks,
    receivedChunks: received,
    missingChunks: missing,
    storageNodeId: row.storageNodeId,
    relativePath: row.relativePath,
    status: row.status as MediaUploadSessionView["status"],
    resultImageId: row.resultImageId,
    checksum: row.checksum,
    errorMessage: row.errorMessage,
    recoveryRequired: row.recoveryRequired ?? false,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Initialise a new upload session. */
export async function initMediaUploadSession(
  input: InitMediaUploadInput,
): Promise<MediaUploadSessionView> {
  const chunkSize = input.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!Number.isSafeInteger(input.totalSize) || input.totalSize < 1) {
    throw new MediaUploadError("invalid_upload_size", t("backend.storage.invalidUploadSize"));
  }
  const maxBytes = await readStorageUploadMaxBytes();
  if (input.totalSize > maxBytes) {
    throw new MediaUploadError(
      "total_size_too_large",
      `totalSize ${input.totalSize} exceeds limit ${maxBytes}`,
    );
  }
  // Admission: refuse an upload the temp volume cannot hold instead of
  // failing it hours later with ENOSPC (and filling the disk on the way).
  await mkdir(uploadTmpDir(), { recursive: true, mode: 0o700 }).catch(() => undefined);
  const freeBytes = await freeBytesOn(uploadTmpDir());
  if (freeBytes !== null && freeBytes < requiredUploadHeadroom(input.totalSize)) {
    throw new MediaUploadError(
      "insufficient_storage",
      `Not enough free disk space for this upload (${freeBytes} bytes free)`,
    );
  }
  const totalChunks = Math.max(1, Math.ceil(input.totalSize / chunkSize));
  const expiresAt = ttlExpiry(input.ttlMs ?? DEFAULT_SESSION_TTL_MS);

  let storageTarget: UploadTarget | undefined;
  let effectiveTeamId = input.session?.currentTeamId ?? null;
  if (input.storageNodeId) {
    if (!input.session) {
      throw new MediaUploadError(
        "storage_acl_required",
        "storageNodeId requires an authenticated session for ACL checks",
      );
    }
    const linkedNode = await prisma.storageNode.findFirst({
      where: { id: input.storageNodeId, ...activeCustomerTeamWhere(input.session) },
      select: { id: true, teamId: true, driver: true },
    });
    if (!linkedNode) throw new NotFoundError(t("backend.storage.nodeNotFound"));
    // The image completion route keeps its storage copy on LOCAL/SFTP only. Refused there, the whole file
    // had already been sent in chunks; refuse before the first one.
    if (input.imageDestination && !supportsLinkedStorageCopy(linkedNode.driver)) {
      throw new MediaUploadError("storage_upload_not_supported", t("backend.storage.uploadNotSupported"));
    }
    effectiveTeamId = linkedNode.teamId ?? effectiveTeamId;
    const access = await assertStorageAccess({
      session: input.session,
      storageNodeId: input.storageNodeId,
      relativePath: input.relativePath ?? "",
      operation: "write",
      writeBytes: input.totalSize,
    });
    if (!access.allowed) {
      throw new MediaUploadError(
        "storage_access_denied",
        storageAccessDeniedCopy(access.reason),
      );
    }
    // No FileEntry yet — release any quota advisory lock immediately.
    if (access.releaseQuotaGuard) {
      await access.releaseQuotaGuard().catch(() => undefined);
    }
    if (input.relativePath && !input.imageDestination) {
      const node = await getStorageFileNode(input.storageNodeId, input.session);
      if (!node) throw new NotFoundError(t("backend.storage.nodeNotFound"));
      storageTarget = await captureUploadTarget(node, input.relativePath, true);
      // A file of that name in the recycle bin steps aside when the upload completes: the upload creates the file.
      if (storageTarget.version !== null && await prisma.fileEntry.findFirst({
        where: { storageNodeId: node.id, isDeleted: true, relativePath: pathEquals(input.relativePath, isCaseInsensitiveStorageNode(node)) },
        select: { id: true },
      })) storageTarget = { ...storageTarget, version: null };
    }
  }

  const row = await withUploadBudget(effectiveTeamId, input.totalSize, db => db.mediaUploadSession.create({
    data: {
      userId: input.userId,
      teamId: effectiveTeamId,
      teamBound: true,
      ...(storageTarget && { recoveryMetadata: { storageTarget } }),
      filename: input.filename,
      mimeType: input.mimeType,
      totalSize: BigInt(input.totalSize),
      chunkSize,
      totalChunks,
      receivedChunks: [],
      storageNodeId: input.storageNodeId ?? null,
      relativePath: input.relativePath ?? null,
      status: "PENDING",
      expiresAt,
    },
  }));

  // Create temp dir eagerly so the first chunk can be appended without
  // an extra round trip. Best-effort: failure to mkdir does not block
  // the session — append will retry.
  await mkdir(sessionDir(row.id), { recursive: true }).catch((err) => {
    logError("media-upload:mkdir-failed", err);
  });

  return toUploadSessionView(row);
}

/** Mark a session COMPLETED. Computes sha256 of the assembled buffer.
 *  Caller passes the buffer (already assembled) to avoid re-reading.
 *  Uses updateMany with userId in where for atomic ownership check. */
export async function completeMediaUploadSession(params: {
  sessionId: string;
  userId: string;
  buffer?: Buffer;
  checksum?: string;
  resultImageId?: string;
  allowedStatuses?: Array<"PENDING" | "UPLOADING" | "FINALIZING">;
  transaction?: Prisma.TransactionClient;
  finalizationToken?: string;
}): Promise<MediaUploadSessionView> {
  const { sessionId, userId, buffer, resultImageId } = params;
  const allowedStatuses = params.allowedStatuses ?? ["PENDING", "UPLOADING"];
  const checksum = buffer ? crypto.createHash("sha256").update(buffer).digest("hex") : params.checksum;
  if (!checksum || !/^[a-f0-9]{64}$/.test(checksum)) throw new MediaUploadError("invalid_checksum", "A SHA-256 checksum is required");
  const db = params.transaction ?? prisma;
  // Only active or explicitly claimed sessions may complete.
  const updateResult = await db.mediaUploadSession.updateMany({
    where: {
      id: sessionId,
      userId,
      status: { in: allowedStatuses },
      ...(params.finalizationToken ? { finalizationToken: params.finalizationToken, finalizationLeaseUntil: { gt: new Date() } } : {}),
    },
    data: {
      status: "COMPLETED",
      checksum,
      resultImageId: resultImageId ?? null,
      completedAt: new Date(),
    },
  });
  if (updateResult.count === 0) {
    const existing = await db.mediaUploadSession.findFirst({
      where: { id: sessionId, userId },
      select: { status: true },
    });
    if (!existing) {
      throw new MediaUploadError(
        "session_not_found",
        "Upload session not found or does not belong to the current user",
      );
    }
    throw new MediaUploadError(
      "session_not_active",
      `Session status is ${existing.status}; only PENDING/UPLOADING sessions can be completed`,
    );
  }
  const row = await db.mediaUploadSession.findUniqueOrThrow({
    where: { id: sessionId },
  });
  // Transaction callers clean up only after commit so rollback retains chunks.
  if (!params.transaction) await cleanupMediaUploadTempDir(sessionId).catch((err) => {
    logError("media-upload:cleanup-failed", err);
  });
  return toUploadSessionView(row);
}

/** Cancel a session. Cleans up the temp dir. */
export async function cancelMediaUploadSession(
  sessionId: string,
  userId: string,
  teamId: string | null = null,
  allowAllCustomers = false,
): Promise<MediaUploadSessionView> {
  // Only active sessions may cancel — refuse flipping COMPLETED/FAILED back.
  const scope = { id: sessionId, userId, ...(allowAllCustomers ? {} : { teamId }), teamBound: true };
  const updateResult = await prisma.mediaUploadSession.updateMany({
    where: {
      ...scope,
      status: { in: ["PENDING", "UPLOADING"] },
    },
    data: { status: "CANCELLED" },
  });
  if (updateResult.count === 0) {
    const existing = await prisma.mediaUploadSession.findFirst({
      where: scope,
      select: { status: true },
    });
    if (!existing) {
      throw new MediaUploadError(
        "session_not_found",
        "Upload session not found or does not belong to the current user",
      );
    }
    throw new MediaUploadError(
      "session_not_active",
      `Session status is ${existing.status}; only PENDING/UPLOADING sessions can be cancelled`,
    );
  }
  const row = await prisma.mediaUploadSession.findUniqueOrThrow({
    where: { id: sessionId },
  });
  await cleanupMediaUploadTempDir(sessionId).catch((err) => {
    logError("media-upload:cleanup-failed", err);
  });
  return toUploadSessionView(row);
}
