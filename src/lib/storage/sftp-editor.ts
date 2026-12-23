import { createHash } from "node:crypto";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { SessionPayload } from "@/lib/auth/session";
import { isUniqueViolation, prisma } from "@/lib/db";
import { isMissingBackingObjectError, readBackingObject, statBackingObject, writeBackingObject } from "@/lib/storage/fs-backend";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import type { getSftpNodeConnection } from "@/lib/storage/sftp-node";
import { previousFileIndexFields, writeFileIndex } from "@/lib/storage/file-write-index";
import { reconcileBufferWrite } from "@/lib/storage/reconcile-buffer-write";
import { guessContentType } from "@/lib/http/mime-types";
import { MAX_EDITABLE_FILE_SIZE_BYTES, MAX_INLINE_REMOTE_READ_BYTES } from "@/lib/storage/mime-constants";
import { validateStorageFileIndex, type SftpOpsBody } from "@/lib/storage/schema";
import { ConflictError, isAppError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import { storageResult } from "@/lib/storage/operation-result";
import { sftpPathEquals } from "./sftp-index";
import { serializeBigInt } from "@/lib/format/bigint-json";
import { formatBytes } from "@/lib/format/bytes";

type SftpConnection = Awaited<ReturnType<typeof getSftpNodeConnection>>;

export async function readSftpFile(node: SftpConnection["node"], normalizedRelativePath: string, windowsSftp: boolean) {
  await assertNotRecycled(node.id, normalizedRelativePath, "read", node.driver, windowsSftp);
  const indexedEntry = await prisma.fileEntry.findFirst({
    where: {
      storageNodeId: node.id,
      relativePath: normalizedRelativePath,
      isDeleted: false,
    },
    select: { size: true },
  });
  const indexedSize = indexedEntry?.size ?? null;
  if (indexedSize !== null && indexedSize > BigInt(MAX_INLINE_REMOTE_READ_BYTES)) {
    return storageResult({
      error: apiCopy("apiCopy.file.exceeds.1.mb.online.reading.is.temporarily.unsupported.plea.01cb31d7"),
      maxInlineBytes: MAX_INLINE_REMOTE_READ_BYTES,
      size: serializeBigInt(indexedSize),
    }, 413);
  }

  // Pass the cap into the backend so an UNINDEXED remote file (indexedSize
  // null → the pre-check above is skipped) can never be buffered whole
  // into memory. The stream aborts once it crosses the limit.
  const probe = () => statBackingObject({ storageNode: node, relativePath: normalizedRelativePath });
  const beforeRead = await probe();
  let buffer: Buffer;
  try {
    buffer = await readBackingObject({
      storageNode: node,
      relativePath: normalizedRelativePath,
      maxBytes: MAX_INLINE_REMOTE_READ_BYTES,
    });
  } catch (readError) {
    // The backend aborts oversized reads with a typed error; surface it as
    // a 413 (not the generic 502 from the outer catch) so the client shows
    // the correct "too large, use download" hint.
    if (isAppError(readError) && readError.status === 422) {
      return storageResult({
        error: apiCopy("apiCopy.file.exceeds.1.mb.online.reading.is.temporarily.unsupported.plea.01cb31d7"),
        maxInlineBytes: MAX_INLINE_REMOTE_READ_BYTES,
      }, 413);
    }
    throw readError;
  }

  if (buffer.byteLength > MAX_INLINE_REMOTE_READ_BYTES) {
    return storageResult({
      error: apiCopy("apiCopy.file.exceeds.1.mb.online.reading.is.temporarily.unsupported.plea.01cb31d7"),
      maxInlineBytes: MAX_INLINE_REMOTE_READ_BYTES,
      size: buffer.byteLength,
    }, 413);
  }

  // Try to decode as UTF-8 text; if it fails, fall back to base64
  let content: string;
  let encoding: "text" | "base64";
  try {
    content = buffer.toString("utf-8");
    // Validate that it's actually valid UTF-8 by re-encoding and comparing
    // This catches cases where binary data was decoded with replacement chars
    const reEncoded = Buffer.from(content, "utf-8");
    if (reEncoded.equals(buffer)) {
      encoding = "text";
    } else {
      content = buffer.toString("base64");
      encoding = "base64";
    }
  } catch {
    // UTF-8 decode/validation failed (binary content) — fall back to base64.
    content = buffer.toString("base64");
    encoding = "base64";
  }

  // The editor saves against the digest of these exact bytes. A file that changed while it was read could hand it a
  // mix of two versions, so that read is refused.
  const readStat = await probe();
  if (beforeRead?.lastModifiedMs !== readStat?.lastModifiedMs || beforeRead?.size !== readStat?.size) {
    throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
  }
  return storageResult({
    content,
    encoding,
    size: buffer.length,
    contentVersion: createHash("sha256").update(buffer).digest("hex"),
    lastModifiedMs: readStat?.lastModifiedMs ?? null,
  });
}

export async function writeSftpFile(
  node: SftpConnection["node"],
  normalizedRelativePath: string,
  windowsSftp: boolean,
  body: SftpOpsBody,
  session: SessionPayload,
) {
  if (body.content === undefined || body.content === null) {
    return storageResult({ error: apiCopy("apiCopy.missing.content.parameter.23941f39") }, 400);
  }
  // A save that names only the modification time comes from an editor page loaded before saves carried the digest of
  // what was loaded. A time proves nothing about the bytes, so the page is asked to reload instead.
  if (!body.expectedContentVersion && body.expectedLastModifiedMs !== undefined) {
    throw new ConflictError(t("backend.storage.editorPageOutdated"));
  }
  const writeBytes = Buffer.byteLength(body.content);
  if (writeBytes > MAX_EDITABLE_FILE_SIZE_BYTES) {
    return storageResult({
      error: apiCopy("apiCopy.file.exceeds.bytes.online.editing.is.temporarily.unsupported.4686f955", { v0: formatBytes(MAX_EDITABLE_FILE_SIZE_BYTES) }),
      maxInlineBytes: MAX_EDITABLE_FILE_SIZE_BYTES,
      size: writeBytes,
    }, 413);
  }
  const index = validateStorageFileIndex({
    storageNodeId: node.id, relativePath: normalizedRelativePath,
    size: writeBytes, mimeType: guessContentType(normalizedRelativePath),
  });
  // The editor returns the digest of the bytes it loaded; without one the write is blind (non-editor callers).
  // Path + quota locks are already held on a single connection via lockStorageWriteAccess above.
  await assertNotRecycled(node.id, normalizedRelativePath, "write", node.driver, windowsSftp);
  const previousStat = await statBackingObject({
    storageNode: node,
    relativePath: normalizedRelativePath,
  });
  if (body.expectedContentVersion) {
    if (!previousStat || previousStat.isDirectory || previousStat.size > MAX_INLINE_REMOTE_READ_BYTES) {
      throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    }
    const current = await readBackingObject({
      storageNode: node, relativePath: normalizedRelativePath, maxBytes: MAX_INLINE_REMOTE_READ_BYTES,
    }).catch(error => {
      if (isMissingBackingObjectError(error)) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
      throw error;
    });
    if (createHash("sha256").update(current).digest("hex") !== body.expectedContentVersion) {
      throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    }
  }
  const indexed = await prisma.fileEntry.findFirst({
    where: {
      storageNodeId: node.id,
      relativePath: sftpPathEquals(normalizedRelativePath, windowsSftp),
    },
    select: { ...previousFileIndexFields, relativePath: true },
  });
  if (previousStat?.isDirectory || indexed?.entryType === "DIRECTORY") {
    throw new ConflictError(t("backend.webdav.cannotOverwriteACollectionWithAFile"));
  }
  // A recycle-bin file keeps its bytes at its path. Writing over it destroyed what a restore would bring back,
  // and the upsert revived the row half-way; every other upload path refuses this.
  if (indexed?.isDeleted) {
    throw new ConflictError(t("backend.webdav.destinationHeldByRecycleBin", { path: `/${normalizedRelativePath}` }));
  }
  // The editor saves SFTP files here: like the LOCAL editor (and the
  // version panel's promise), keep the previous body as a version first.
  // Without it an online edit of an SFTP file left no history.
  const originalVersion = indexed && !indexed.isDeleted
    ? await snapshotFileVersionBeforeOverwrite({
      fileEntryId: indexed.id,
      userId: session.userId,
      reason: "EDIT",
      note: "Before text editor save",
    }).catch(() => undefined) : null;
  let originalChecksum = body.expectedContentVersion ?? originalVersion?.checksumSha256;
  // Edits without a saved version still need proof for same-size replacements.
  if (!originalChecksum && previousStat && previousStat.size === writeBytes) {
    const previous = await readBackingObject({ storageNode: node, relativePath: normalizedRelativePath, maxBytes: writeBytes });
    originalChecksum = createHash("sha256").update(previous).digest("hex");
  }
  let rollback: Awaited<ReturnType<typeof writeFileIndex>>;
  try {
    rollback = await writeFileIndex(indexed?.relativePath ? { ...index, relativePath: indexed.relativePath } : index, indexed);
  } catch (error) {
    if (isUniqueViolation(error) || (error as NodeJS.ErrnoException)?.code === "P2025") {
      throw new ConflictError(t("backend.storage.editableFileUpdatedByOther"));
    }
    throw error;
  }
  try {
    await writeBackingObject({ storageNode: node, relativePath: normalizedRelativePath, content: body.content });
  } catch (error) {
    await reconcileBufferWrite({ storageNode: node, relativePath: normalizedRelativePath, content: Buffer.from(body.content), wasAbsent: previousStat === null,
      original: previousStat && { ...previousStat, checksum: originalChecksum }, error, rollback });
  }
  // Hand back the digest of what was written, so the editor's *next* save
  // carries a token matching what is now on the remote, and the post-write
  // modification time as the remote reports it.
  const afterWriteStat = await statBackingObject({
    storageNode: node,
    relativePath: normalizedRelativePath,
  });
  return storageResult({
    success: true,
    byteSize: writeBytes,
    contentVersion: createHash("sha256").update(body.content).digest("hex"),
    lastModifiedMs: afterWriteStat?.lastModifiedMs ?? null,
  });
}
