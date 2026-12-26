import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { matchTargetMode } from "@/lib/storage/local-permissions";
import { assertCanonicalWritePath, assertNotRecycled } from "@/lib/storage/archive-access";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SessionPayload } from "@/lib/auth/session";
import { isUniqueViolation, prisma } from "@/lib/db";
import { lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { logError } from "@/lib/logging";
import { uploadTmpDir } from "@/lib/runtime/work-dirs";
import { TRANSFER_STAGING_PREFIX } from "./staging-paths";
import { reserveUploadAssembly } from "./upload-chunks";
import { publishLocalFile } from "./publish-local-file";
import { managedSftpWriteRoot, readBackingObject, statBackingObject } from "@/lib/storage/fs-backend";
import { validateStorageFileIndex } from "@/lib/storage/schema";
import { previousFileIndexFields, writeFileIndex } from "@/lib/storage/file-write-index";
import { reconcileBufferWrite } from "@/lib/storage/reconcile-buffer-write";
import { pathEquals } from "@/lib/storage/path-filter";
import { snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import { resolveManagedLocalPath } from "@/lib/storage/managed-path";
import { isCaseInsensitiveStorageNode, normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import {
  createRemoteDirectory,
  writeRemoteFile,
} from "@/lib/ssh/client";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { normalizeRemoteTargetPath } from "@/lib/storage/remote-path";
import { assertRemotePathContained } from "@/lib/storage/remote-containment";
import { ConflictError, isAppError, NotFoundError, ValidationError } from "@/lib/errors";
import { describeFailure, getErrorMessage } from "@/lib/http/error-message";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { getStorageFileNode, writeStorageFileBuffer, writeStorageFileFromLocalPath } from "@/lib/storage/file-content";
import { FileOperationUncertainError, storageResult } from "@/lib/storage/operation-result";

type UploadLike = {
  arrayBuffer(): Promise<ArrayBuffer>;
  name?: string;
  type?: string;
  size?: number;
};

function isUploadLike(value: unknown): value is UploadLike {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as UploadLike).arrayBuffer === "function"
  );
}

/** Stage beside a local target, or in the upload volume for a conditional remote publication. */
async function stageUpload(content: Buffer, absolutePath: string | null) {
  const parent = absolutePath ? path.dirname(absolutePath) : uploadTmpDir();
  await mkdir(parent, absolutePath ? { recursive: true } : { recursive: true, mode: 0o700 });
  const name = absolutePath ? `.vch-upload-${randomBytes(6).toString("hex")}.tmp` : TRANSFER_STAGING_PREFIX + randomUUID();
  const stage = path.join(parent, name);
  const release = absolutePath ? undefined : await reserveUploadAssembly(content.byteLength);
  try {
    await writeFile(stage, content, { flag: "wx", mode: 0o600 });
    return stage;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") await unlink(stage).catch(() => undefined);
    throw error;
  } finally {
    release?.();
  }
}

async function prepareStorageUpload(
  formData: FormData,
  session: SessionPayload,
  locale: Locale,
  maxUploadBytes: number,
) {
  const storageNodeId = String(formData.get("storageNodeId") ?? "").trim();
  const relativePath = String(formData.get("relativePath") ?? "");
  const file = formData.get("file");
  // "fail": the caller believes the name is free. A file that is there after all is not replaced without
  // being asked about; the caller sends the upload again without it once the person chose to replace.
  const refuseExisting = String(formData.get("ifExists") ?? "") === "fail";

  if (!storageNodeId) {
    return storageResult({ error: t("api.storage.missingStorageNodeId", locale) }, 400);
  }

  if (!relativePath) {
    return storageResult({ error: t("api.storage.missingRelativePath", locale) }, 400);
  }

  const normalizedUploadPath = normalizeStorageRelativePath(relativePath);
  if (!normalizedUploadPath.ok) {
    return storageResult({ error: normalizedUploadPath.reason }, 400);
  }

  if (!isUploadLike(file)) {
    throw new ValidationError(t("api.storage.missingUploadFile", locale));
  }

  const declaredFileSize =
    typeof file.size === "number" && Number.isFinite(file.size) && file.size >= 0
      ? file.size
      : null;
  if (declaredFileSize !== null && declaredFileSize > maxUploadBytes) {
    return storageResult({
      error: t("api.storage.uploadTooLarge", locale),
      maxUploadBytes: maxUploadBytes,
      size: declaredFileSize,
    }, 413);
  }

  const storageNode = await getStorageFileNode(storageNodeId, session);

  if (!storageNode) throw new NotFoundError(t("backend.storage.nodeNotFound", locale));
  const transport = findStorageDriverCapabilities(storageNode.driver)?.transport;
  if (!transport) {
    return storageResult({ error: t("api.storage.unsupportedUploadNode", locale) }, 400);
  }

  let normalizedRelativePath: string;
  let absolutePath: string | null = null;
  let remotePath: string | null = null;

  try {
    if (transport === "filesystem") {
      ({ normalizedRelativePath, absolutePath } = resolveManagedLocalPath(
        storageNode.basePath,
        normalizedUploadPath.path,
      ));
    } else if (transport === "webdav" || transport === "file-agent") {
      normalizedRelativePath = normalizedUploadPath.path;
    } else {
      normalizedRelativePath = normalizedUploadPath.path;
      remotePath = normalizeRemoteTargetPath(
        storageNode.basePath,
        normalizedRelativePath,
      );
    }
  } catch (error) {
    return storageResult({ error: getErrorMessage(error, t("api.storage.invalidPath", locale)) }, 400);
  }

  const fileBuffer = Buffer.from(await file.arrayBuffer());
  if (fileBuffer.byteLength > maxUploadBytes) {
    return storageResult({
      error: t("api.storage.uploadTooLarge", locale),
      maxUploadBytes: maxUploadBytes,
      size: fileBuffer.byteLength,
    }, 413);
  }
  return { storageNodeId, storageNode, transport, normalizedRelativePath, absolutePath, remotePath, fileBuffer, file, refuseExisting };
}

export async function uploadStorageFile(
  formData: FormData,
  session: SessionPayload,
  locale: Locale,
  maxUploadBytes: number,
) {
  const prepared = await prepareStorageUpload(formData, session, locale, maxUploadBytes);
  if ("status" in prepared) return prepared;
  const { storageNodeId, transport, normalizedRelativePath, absolutePath, fileBuffer, file, refuseExisting } = prepared;
  let { remotePath } = prepared;
  const targetExists = () => storageResult({ error: t("backend.storageHardening.upload.targetExists", { path: `/${normalizedRelativePath}` }), code: "CONFLICT", targetExists: true }, 409);

  // Always charge quota against the real body length — never trust client-declared size.
  // Acquire quota admission and path overwrite lock on ONE connection.
  const byteSize = fileBuffer.byteLength;
  const accessDecision = await lockStorageWriteAccess({
    session,
    storageNodeId,
    relativePath: normalizedRelativePath,
    operation: "write",
    writeBytes: byteSize,
  });
  if (!accessDecision.allowed) {
    return storageResult({ error: storageAccessDeniedCopy(accessDecision.reason, locale) }, 403);
  }
  try {
    // The node may have been rebound while we read the body or waited for the path lock.
    const current = await getStorageFileNode(storageNodeId, session);
    accessDecision.assertHeld();
    if (!current || !isDeepStrictEqual(current, prepared.storageNode)) {
      throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    }
    const storageNode = { ...current, expectedRoot: current.agentFileShare?.rootIdentity ?? undefined };
    const index = validateStorageFileIndex({
      storageNodeId, relativePath: normalizedRelativePath, mimeType: file.type, size: byteSize,
    });
    const caseInsensitive = isCaseInsensitiveStorageNode(storageNode);
    const findIndexedEntry = () => prisma.fileEntry.findFirst({
      where: {
        storageNodeId,
        relativePath: pathEquals(normalizedRelativePath, caseInsensitive),
      },
      select: previousFileIndexFields,
    });
    let existingEntryForVersion = await findIndexedEntry();
    // A file or folder of that name in the recycle bin steps aside for the upload.
    const stepAside = () => assertNotRecycled(storageNodeId, normalizedRelativePath, "create", storageNode.driver, caseInsensitive, accessDecision.assertHeld);
    if (existingEntryForVersion?.isDeleted) {
      await stepAside();
      existingEntryForVersion = await findIndexedEntry();
    }
    // A folder of that name is in the way: writing would turn its row into a file's and the move into place fail
    // on the real folder.
    if (existingEntryForVersion?.entryType === "DIRECTORY") {
      return storageResult({ error: t("api.storage.targetIsDirectory", locale) }, 409);
    }
    if (refuseExisting && existingEntryForVersion) return targetExists();
    // A recycled folder above the target refuses it; a stale row an old directory sync left is let go.
    await stepAside();
    await assertCanonicalWritePath(storageNodeId, normalizedRelativePath, storageNode.driver, caseInsensitive);
    const originalVersion = existingEntryForVersion
      ? await snapshotFileVersionBeforeOverwrite({
        assertHeld: accessDecision.assertHeld,
        fileEntryId: existingEntryForVersion.id,
        userId: session.userId,
        reason: "UPLOAD",
        note: "Before single-shot upload overwrite",
      }) : null;

    // Resolve remote containment and check for a collection before recording the new metadata.
    let sftpCredentials: ReturnType<typeof resolveStorageSshCredentials> | undefined;
    if (transport === "ssh" && remotePath) {
      try {
        sftpCredentials = resolveStorageSshCredentials(storageNode);
      } catch (error) {
        return storageResult({ error: getErrorMessage(error, t("api.storage.connectionCredentialsUnavailable", locale)) }, 400);
      }
      try {
        remotePath = await assertRemotePathContained(sftpCredentials, storageNode.basePath, remotePath);
      } catch (error) {
        if (error instanceof ValidationError) return storageResult({ error: error.message }, 400);
        throw error;
      }
    }
    const backing = await statBackingObject({ storageNode, relativePath: normalizedRelativePath });
    if (backing?.isDirectory) {
      return storageResult({ error: t("api.storage.targetIsDirectory", locale) }, 409);
    }
    // On the node but not listed yet: still a file the upload would replace.
    if (refuseExisting && backing) return targetExists();

    let stagedLocalPath: string | undefined;
    let originalChecksum = originalVersion?.checksumSha256;
    if (!absolutePath && !originalChecksum && backing?.size === fileBuffer.length) {
      const previous = await readBackingObject({ storageNode, relativePath: normalizedRelativePath, maxBytes: fileBuffer.length });
      originalChecksum = createHash("sha256").update(previous).digest("hex");
    }
    try {
      accessDecision.assertHeld();
      if (absolutePath || refuseExisting) {
        stagedLocalPath = await stageUpload(fileBuffer, absolutePath);
        if (absolutePath) await matchTargetMode(stagedLocalPath, absolutePath);
      }

      let rollback: Awaited<ReturnType<typeof writeFileIndex>>;
      try {
        rollback = await writeFileIndex(index, existingEntryForVersion, { refuseExisting, assertHeld: accessDecision.assertHeld });
      } catch (error) {
        if (refuseExisting && isUniqueViolation(error)) return targetExists();
        if (error instanceof ConflictError) throw error;
        if ((error as NodeJS.ErrnoException)?.code === "P2025") {
          throw new ConflictError(t("backend.storage.editableFileUpdatedByOther"));
        }
        logError("[/api/storage/local] upload index error:", error);
        return storageResult({ error: t("api.storage.writeIndexFailed", locale, { message: getErrorMessage(error, "Unknown error") }) }, 500);
      }
      let remoteWriteAttempted = false;
      try {
        accessDecision.assertHeld();
        if (absolutePath && stagedLocalPath) {
          if (refuseExisting) {
            await publishLocalFile(stagedLocalPath, absolutePath, normalizedRelativePath);
          } else {
            await rename(stagedLocalPath, absolutePath);
            stagedLocalPath = undefined;
          }
        } else if (stagedLocalPath) {
          await writeStorageFileFromLocalPath(storageNode, normalizedRelativePath, stagedLocalPath, {
            guard: accessDecision,
            expectedVersion: null,
            beforePublish: async () => {
              accessDecision.assertHeld();
              remoteWriteAttempted = true;
            },
          });
        } else if (remotePath && sftpCredentials) {
          await createRemoteDirectory({ ...sftpCredentials, remotePath: path.posix.dirname(remotePath), recursive: true });
          const checked = await assertRemotePathContained(sftpCredentials, storageNode.basePath, normalizeRemoteTargetPath(storageNode.basePath, normalizedRelativePath));
          if (checked !== remotePath) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
          accessDecision.assertHeld();
          remoteWriteAttempted = true;
          await writeRemoteFile({ ...sftpCredentials, remotePath, content: fileBuffer,
            root: managedSftpWriteRoot(remotePath, normalizedRelativePath, sftpCredentials.windowsOpenSsh) });
        } else {
          remoteWriteAttempted = true;
          await writeStorageFileBuffer(storageNode, normalizedRelativePath, fileBuffer, accessDecision.assertHeld);
        }
      } catch (error) {
        const refusedByServer = (failure: unknown) =>
          storageResult({ error: describeFailure(t("api.storage.remoteUploadFailed", locale), failure) }, 502);
        const exists = (error as NodeJS.ErrnoException)?.code === "EEXIST" || (error as { status?: number })?.status === 412;
        const refused = refuseExisting && !accessDecision.signal.aborted && (error instanceof ConflictError || exists);
        if (!remoteWriteAttempted || refused) {
          await rollback();
          // A remote conflict can also mean the node is draining. Only ask to replace an occupied name.
          if (refused && (absolutePath || exists || await statBackingObject({ storageNode, relativePath: normalizedRelativePath }).catch(() => null))) {
            return targetExists();
          }
          // The server did not take the folder: said with its reason, not as a failure of this site.
          if (transport === "ssh" && !isAppError(error)) return refusedByServer(error);
          throw error;
        }
        try {
          await reconcileBufferWrite({ storageNode, relativePath: normalizedRelativePath, content: fileBuffer, wasAbsent: backing === null,
            original: backing && { ...backing, checksum: originalChecksum }, error, rollback });
        } catch (failure) {
          logError("[/api/storage/local] remote upload error:", failure);
          if (failure instanceof FileOperationUncertainError) return storageResult({ error: failure.message, code: "FILE_OPERATION_UNCERTAIN" }, 500);
          if (transport === "ssh") return refusedByServer(failure);
          throw failure;
        }
      }
    } finally {
      if (stagedLocalPath) await unlink(stagedLocalPath).catch(() => undefined);
    }

    if (accessDecision.signal.aborted) {
      // The bytes may already be visible. Never compensate a confirmed publication after losing ownership.
      return storageResult({ error: t("backend.storage.uploadOutcomeUnknown"), code: "FILE_OPERATION_UNCERTAIN" }, 500);
    }
    return storageResult({
      ok: true,
      storageNodeId,
      relativePath: normalizedRelativePath,
      size: byteSize,
    });
  } finally {
    await releaseStorageQuotaGuard(accessDecision);
  }
}
