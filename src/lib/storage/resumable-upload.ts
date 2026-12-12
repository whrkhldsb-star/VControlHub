import { pathEquals } from "./path-filter";
import { isCaseInsensitiveStorageNode } from "./path-utils";
import { captureUploadTarget } from "./upload-target";
import { assertCanonicalWritePath, assertNotRecycled, releaseStaleRecycleHold } from "@/lib/storage/archive-access";
import { apiCopy } from "@/lib/i18n/api-copy";
import { lstat, rm } from "node:fs/promises";
import path from "node:path";

import { prisma } from "@/lib/db";
import { BusinessError, UploadFinalizationBusyError, UploadOutcomeUnknownError, ConflictError, ForbiddenError, ValidationError } from "@/lib/errors";
import { isRecord } from "@/lib/type-guards";
import { assertStorageAccess, lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import {
  getStorageFileNode,
  writeStorageFileFromLocalPath,
} from "@/lib/storage/file-content";
import { normalizeStorageRelativePath, resolveStoragePathWithinBase } from "@/lib/storage/path-utils";
import { createRemoteStorageClient } from "@/lib/storage/agent-file-client";
import {
  MediaUploadError,
  assembleMediaUploadToFile,
  assertUploadDiskReserve,
  initMediaUploadSession,
  cancelMediaUploadSession,
  completeMediaUploadSession,
  cleanupMediaUploadTempDir,
} from "@/lib/upload/service";
import { snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import type { InitMediaUploadInput, MediaUploadSessionView } from "@/lib/upload/types";
import type { SessionPayload } from "@/lib/auth/session";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { t } from "@/lib/i18n/service-translations";
import { beginUploadFinalization, recordFinalizationFailure, type FinalizationLease } from "@/lib/upload/finalization-lease";
import { logError } from "@/lib/logging";
import { readStorageUploadMaxBytes } from "@/lib/upload/limits";

export type CompleteStorageUploadResult = {
  session: MediaUploadSessionView;
  relativePath: string;
  size: number;
  storageNodeId: string;
};

function targetExists(relativePath: string) {
  return new ConflictError(t("backend.storageHardening.upload.targetExists", { path: `/${relativePath}` }), { targetExists: true });
}

/** Bind create-only intent before handing the session id to the client. */
export async function initStorageFileUpload(input: InitMediaUploadInput & {
  session: SessionPayload; storageNodeId: string; relativePath: string; refuseExisting?: boolean;
}) {
  const { refuseExisting, ...params } = input;
  const view = await initMediaUploadSession(params);
  if (!refuseExisting) return view;
  const { userId, storageNodeId, relativePath, session } = params;
  const where = { id: view.id, userId, teamBound: true, storageNodeId, relativePath, status: "PENDING" as const };
  try {
    const row = await prisma.mediaUploadSession.findUniqueOrThrow({
      where,
      select: { recoveryMetadata: true, storageNode: { select: {
        driver: true, basePath: true, server: { select: { operatingSystem: true } },
      } } },
    });
    const journal = row.recoveryMetadata;
    if (!row.storageNode || !isRecord(journal) || !isRecord(journal.storageTarget)) {
      throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    }
    if (journal.storageTarget.version !== null || await prisma.fileEntry.findFirst({
      where: { storageNodeId, relativePath: pathEquals(relativePath, isCaseInsensitiveStorageNode(row.storageNode)) },
      select: { id: true },
    })) throw targetExists(relativePath);
    await prisma.mediaUploadSession.update({ where, data: { recoveryMetadata: { ...journal, refuseExisting: true } } });
    return view;
  } catch (error) {
    await cancelMediaUploadSession(view.id, userId, session.currentTeamId, seesAllCustomers(session))
      .catch(err => logError("storage-upload:init-cleanup-failed", err));
    throw error;
  }
}

function checkFinalizationStatus(row: { status: string; recoveryRequired: boolean; finalizationLeaseUntil: Date | null }) {
  if (row.recoveryRequired || row.status === "FINALIZING" &&
      (!row.finalizationLeaseUntil || row.finalizationLeaseUntil.getTime() <= Date.now())) {
    throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
  }
  if (row.status === "FINALIZING") throw new UploadFinalizationBusyError(t("backend.storage.finalizationBusy"));
}

// Bound disk and transport work per process; each stream uses a 64 KiB window.
let activeFinalizations = 0;
const finalizationsByUser = new Set<string>();
const finalizationsByNode = new Map<string, number>();
function acquireFinalizationSlot(userId: string, nodeId: string): () => void {
  const nodeCount = finalizationsByNode.get(nodeId) ?? 0;
  if (activeFinalizations >= 4 || finalizationsByUser.has(userId) || nodeCount >= 2) {
    throw new UploadFinalizationBusyError(t("backend.storage.finalizationBusy"));
  }
  activeFinalizations += 1;
  finalizationsByUser.add(userId);
  finalizationsByNode.set(nodeId, nodeCount + 1);
  return () => {
    activeFinalizations -= 1;
    finalizationsByUser.delete(userId);
    const count = (finalizationsByNode.get(nodeId) ?? 1) - 1;
    if (count === 0) finalizationsByNode.delete(nodeId); else finalizationsByNode.set(nodeId, count);
  };
}

const REFUSED_LOCAL_WRITE_CODES = new Set(["ENAMETOOLONG", "ENOSPC", "EDQUOT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "EROFS", "ENOENT", "EMFILE"]);

/** An errno from the local copy/rename: the target is as it was. */
function isRefusedLocalWrite(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
  return typeof code === "string" && REFUSED_LOCAL_WRITE_CODES.has(code);
}

async function assertUploadTargetIsNotFolder(
  node: { driver: string; basePath?: string | null } & Parameters<typeof createRemoteStorageClient>[0],
  relativePath: string,
  indexedAsFolder: boolean,
): Promise<void> {
  const conflict = () => new ConflictError(t("backend.storage.targetIsDirectory"));
  if (indexedAsFolder) throw conflict();
  if (node.driver === "LOCAL" && node.basePath) {
    const resolved = resolveStoragePathWithinBase(node.basePath, relativePath);
    if (resolved.ok && (await lstat(resolved.path).catch(() => null))?.isDirectory()) throw conflict();
  } else if (node.driver === "WEBDAV" || node.driver === "AGENT") {
    if ((await createRemoteStorageClient(node).stat(relativePath, true))?.isDirectory) throw conflict();
  }
}

export async function completeStorageFileUpload(params: {
  sessionId: string;
  session: SessionPayload;
}): Promise<CompleteStorageUploadResult> {
  const { sessionId, session } = params;

  let lease: FinalizationLease | undefined;
  const where = {
    id: sessionId,
    userId: session.userId,
    ...(seesAllCustomers(session) ? {} : { teamId: session.currentTeamId ?? null }),
    teamBound: true,
  };
  const existing = await prisma.mediaUploadSession.findFirst({
    where,
    select: {
      teamId: true,
      filename: true,
      mimeType: true,
      storageNodeId: true,
      relativePath: true,
      status: true,
      finalizationLeaseUntil: true,
      recoveryRequired: true,
      totalSize: true,
      totalChunks: true,
      receivedChunks: true,
      expiresAt: true,
      createdAt: true,
      recoveryMetadata: true,
    },
  });
  if (!existing) {
    throw new ValidationError(apiCopy("apiCopy.upload.session.not.found.or.does.not.belong.to.the.current.user.134b524c"), {
      code: "session_not_found",
    });
  }
  if (!existing.storageNodeId || !existing.relativePath) {
    throw new ValidationError(apiCopy("apiCopy.storage.upload.session.is.missing.storagenodeid.relativepath.352d0848"), {
      code: "storage_target_missing",
    });
  }

  checkFinalizationStatus(existing);
  if (!["PENDING", "UPLOADING"].includes(existing.status) || existing.expiresAt.getTime() <= Date.now()) {
    throw new ValidationError(t("backend.storage.uploadSessionNotActive"), { code: "session_not_active" });
  }
  const byteSize = Number(existing.totalSize);
  const received = new Set(existing.receivedChunks);
  if (received.size !== existing.totalChunks || Array.from({ length: existing.totalChunks }, (_, i) => i).some((i) => !received.has(i))) {
    throw new ValidationError(t("backend.storage.chunksMissing"), { code: "chunks_incomplete" });
  }
  if (!Number.isSafeInteger(byteSize) || byteSize < 0 || byteSize > (await readStorageUploadMaxBytes())) throw new ValidationError(t("backend.storage.invalidUploadSize"));

  const normalized = normalizeStorageRelativePath(existing.relativePath);
  if (normalized.ok !== true) {
    throw new ValidationError(normalized.reason);
  }
  const normalizedRelativePath = normalized.path;

  // Permission first, without the quota guard: the node-wide quota lock must
  // not be held while the chunks are being assembled. The quota check
  // itself (which takes the lock) runs once the body is ready to be written.
  const permitted = await assertStorageAccess({
    session,
    storageNodeId: existing.storageNodeId,
    relativePath: normalizedRelativePath,
    operation: "write",
  });
  if (!permitted.allowed) {
    throw new ForbiddenError(storageAccessDeniedCopy(permitted.reason));
  }

  let access: Awaited<ReturnType<typeof lockStorageWriteAccess>> | null = null;
  let releaseFinalization: (() => void) | undefined;
  let assembledPath: string | undefined;
  let agentStaging = false;
  try {
  let storageNode = await getStorageFileNode(existing.storageNodeId, session);
  if (!storageNode || !["LOCAL", "SFTP", "WEBDAV", "AGENT"].includes(storageNode.driver)) {
    throw new ValidationError(t("backend.storage.uploadNotSupported"));
  }

  // Check temporary disk space before claiming, while all chunks can still be resumed.
  await assertUploadDiskReserve(byteSize).catch((error: unknown) => {
    if (error instanceof MediaUploadError && error.code === "insufficient_storage") {
      throw new BusinessError(t("backend.storage.uploadTempSpaceLow"), { code: error.code }, 507);
    }
    throw error;
  });

  releaseFinalization = acquireFinalizationSlot(session.userId, existing.storageNodeId);
  try {
    lease = await beginUploadFinalization(sessionId, session.userId, existing.teamId ?? null);
  } catch (error) {
    // Another process can claim the same session between our read and the fenced update.
    if (error instanceof ConflictError) {
      const latest = await prisma.mediaUploadSession.findFirst({
        where, select: { status: true, finalizationLeaseUntil: true, recoveryRequired: true },
      });
      if (latest) checkFinalizationStatus(latest);
    }
    throw error;
  }
  const assembled = await assembleMediaUploadToFile(sessionId, session.userId);
  assembledPath = assembled.path;

  // One connection serializes quota admission and publication of this path.
  access = await lockStorageWriteAccess({
    session,
    storageNodeId: existing.storageNodeId,
    relativePath: normalizedRelativePath,
    operation: "write",
    writeBytes: byteSize,
  });
  if (!access.allowed) {
    throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
  }
  const guard = access;
  // The root edit holds the exclusive ancestor lock. Re-read the node after acquisition.
  storageNode = await getStorageFileNode(existing.storageNodeId, session);
  if (!storageNode) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
  const journal = existing.recoveryMetadata;
  const binding = isRecord(journal) && journal.storageTarget;
  const refuseExisting = isRecord(journal) && journal.refuseExisting === true;
  const current = await captureUploadTarget(storageNode, normalizedRelativePath);
  if (refuseExisting && current.version !== null) throw targetExists(normalizedRelativePath);
  if (!isRecord(binding) || binding.root !== current.root || binding.version !== current.version) {
    throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
  }
  // Snapshot existing body before overwrite when index already exists.
  const caseInsensitive = isCaseInsensitiveStorageNode(storageNode);
  const targetNodeId = existing.storageNodeId;
  const findIndexedEntry = () => prisma.fileEntry.findFirst({
    where: {
      storageNodeId: targetNodeId,
      relativePath: pathEquals(normalizedRelativePath, caseInsensitive),
    },
    select: { id: true, entryType: true, isDeleted: true, updatedAt: true },
  });
  let existingEntry = await findIndexedEntry();
  guard.assertHeld();
  if (refuseExisting && existingEntry) throw targetExists(normalizedRelativePath);
  // A recycle-bin row an old directory sync left for a file that was already gone holds nothing: it is let
  // go, so the name can be uploaded again. A file deleted in the hub still has its bytes and stays held.
  if (existingEntry?.isDeleted && await releaseStaleRecycleHold(targetNodeId, normalizedRelativePath, caseInsensitive, guard.assertHeld)) {
    existingEntry = await findIndexedEntry();
  }
  await assertNotRecycled(existing.storageNodeId, normalizedRelativePath, "write", storageNode.driver, caseInsensitive, guard.assertHeld);
  await assertCanonicalWritePath(existing.storageNodeId, normalizedRelativePath, storageNode.driver, caseInsensitive);
  // The upload would replace a folder, and for WebDAV (MOVE with Overwrite) that deletes everything in it.
  // Refused before anything is written, so the session stays a plain failure the user can fix and retry.
  await assertUploadTargetIsNotFolder(storageNode, normalizedRelativePath, existingEntry?.entryType === "DIRECTORY");
  if (existingEntry?.isDeleted) throw new ConflictError(t("backend.webdav.destinationHeldByRecycleBin", { path: `/${normalizedRelativePath}` }));
  if (existingEntry && existingEntry.updatedAt >= existing.createdAt) {
    throw new ConflictError(t("backend.storage.pathAlreadyExists", { path: normalizedRelativePath }));
  }
  if (existingEntry) {
    guard.assertHeld();
    await snapshotFileVersionBeforeOverwrite({
      assertHeld: guard.assertHeld,
      fileEntryId: existingEntry.id,
      userId: session.userId,
      reason: "UPLOAD",
      note: "Before resumable upload overwrite",
    });
  }

  if (assembled.size !== byteSize) throw new ValidationError(t("backend.storage.assembledSizeChanged"));
  let storageVersion: string | null = null;
  const activeLease = lease;
  let published = false;
  const beforePublish = async () => {
    guard.assertHeld();
    if (refuseExisting && await findIndexedEntry()) throw targetExists(normalizedRelativePath);
    guard.assertHeld();
    // Keep the original binding if ownership is lost while journalling and
    // the same session returns to UPLOADING.
    await activeLease.beforeWrite({
      kind: "storage", storageNodeId: targetNodeId, relativePath: normalizedRelativePath,
      checksum: assembled.checksum, size: assembled.size, storageTarget: current, refuseExisting,
    });
    guard.assertHeld();
  };
  guard.assertHeld();
  try {
    await writeStorageFileFromLocalPath({ ...storageNode, expectedRoot: storageNode.agentFileShare?.rootIdentity ?? undefined }, normalizedRelativePath, assembled.path, {
      guard,
      onPublished: () => { published = true; },
      expectedVersion: current.version,
      checksum: assembled.checksum, beforePublish, onVersion: version => { storageVersion = version; },
    });
  } catch (error) {
    agentStaging = storageNode.driver === "AGENT";
    // Only a synchronous publication gate can throw the lock's exact reason.
    // A transport error after handoff may conceal a successful remote write.
    const refusedByGuard = guard.signal.aborted && error === guard.signal.reason;
    const localConflict = error instanceof ConflictError && !(isRecord(error.details) && error.details.recoveryRequired);
    const refusedLocally = storageNode.driver === "LOCAL" && (isRefusedLocalWrite(error) || localConflict);
    if (!published && (refusedByGuard || refusedLocally)) activeLease.writeRefused();
    throw error;
  }

  const indexData = {
    name: path.posix.basename(normalizedRelativePath),
    entryType: "FILE" as const,
    mimeType: existing.mimeType || null,
    size: BigInt(byteSize),
    checksumSha256: assembled.checksum,
    storageVersion,
  };

  guard.assertHeld();
  await activeLease.assertActive();
  const finalizationToken = activeLease.token;
  const view = await prisma.$transaction(async (tx) => {
    const target = { storageNodeId: existing.storageNodeId!, relativePath: normalizedRelativePath };
    guard.assertHeld();
    if (existingEntry) {
      await tx.fileEntry.update({
        where: { ...target, id: existingEntry.id, updatedAt: existingEntry.updatedAt, isDeleted: false },
        data: indexData,
      });
    } else {
      await tx.fileEntry.create({ data: { ...target, ...indexData } });
    }
    guard.assertHeld();
    const completed = await completeMediaUploadSession({ sessionId, userId: session.userId, checksum: assembled.checksum, allowedStatuses: ["FINALIZING"], finalizationToken, transaction: tx });
    guard.assertHeld();
    return completed;
  });
  await cleanupMediaUploadTempDir(sessionId).catch((error) => logError("storage-upload:cleanup-failed", error));

  return {
    session: view,
    relativePath: normalizedRelativePath,
    size: byteSize,
    storageNodeId: existing.storageNodeId,
  };
  } catch (error) {
    const lost = access?.allowed && access.signal.aborted;
    if (lease && assembledPath && (!access || lost || agentStaging) && await lease.resumeBeforePublication()) {
      await rm(assembledPath, { force: true }).catch(err => logError("storage-upload:assembly-cleanup-failed", err));
    } else if (lease) {
      const failure = await recordFinalizationFailure(lease);
      if (failure.changed && !failure.review) await cleanupMediaUploadTempDir(sessionId).catch((err) => logError("storage-upload:cleanup-failed", err));
      if (failure.review) throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
    }
    if (access?.allowed) access.assertHeld();
    throw error;
  } finally {
    lease?.stop();
    releaseFinalization?.();
    if (access) await releaseStorageQuotaGuard(access);
  }
}
