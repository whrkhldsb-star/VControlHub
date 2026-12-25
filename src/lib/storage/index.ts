/** Server operations. Browser callers use @/lib/storage/client. */
export {
  assertStorageAccess,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  getStorageAccessUsage,
  getStorageWriteCapacity,
  largestAllowedWrite,
  lockStorageWriteAccess,
  releaseStorageQuotaGuard,
  type StorageAccessDecision,
} from "./access-control";
export { sessionHasQuotaGrantsOnNode } from "./access-grants";
export { RetryWithQuotaLockError } from "./access-quota";
export { storageAccessDeniedCopy } from "./access-denied";
export {
  getReadableStorageScope,
  readableStoragePath,
  readableStorageScopeSql,
  readableStorageScopeWhere,
  type ReadableStorageScope,
} from "./readable-scope";
export {
  assertCanonicalWritePath,
  assertNotRecycled,
  noRecycledAncestorForNodes,
  recycledAround,
  releaseStaleRecycleHold,
} from "./archive-access";

export { listStorageNodes } from "./service-nodes";
export { checkStorageNodeHealth } from "./node-health";
export { createFileEntry, listFileEntries, resolveLocalAbsolutePath, restoreFileEntry } from "./service-entries";
export { getStorageOverview, summarizeStorageNodes } from "./service-overview";
export { getFileIndexStatistics, getFileIndexStatisticsCached, queryFolderCounts, queryListingCounts } from "./service-statistics";
export { readDirectoryIndex } from "./directory-index";
export { directorySyncFor, indexStorageTree } from "./recursive-index";
export { syncLocalDirectoryEntries } from "./local-sync";
export { contentDownloadQuerySchema, validateStorageFileIndex } from "./schema";
export { indexPublishedFile, writeFileIndex, type PublishedContent } from "./file-write-index";
export { findAffectedShareIds, moveSharePaths } from "./share-paths";

// Callers authorize the node and path before accessing the backing store.
export { getStorageDriver, getStorageDriverCapabilities, type StorageDriver, type StorageFileNode } from "./drivers";
export { createAgentFileClient, createRemoteStorageClient } from "./agent-file-client";
export { copyStorageFile, getStorageFileNode, storageFileNodeSelect, streamStorageFile, writeStorageFileFromLocalPath } from "./file-content";
export {
  createManagedFolder,
  deleteBackingObject,
  moveBackingObject,
  renameBackingObject,
  resolveManagedLocalEntryPath,
  statBackingObject,
} from "./fs-backend";
export { localObjectVersion, localPathVersion, localRootIdentity } from "./local-identity";
export { openManagedLocalFile, pinLocalArchiveDirectory, pinWindowsArchivePath } from "./open-local-file";
export { openRemoteRead } from "./remote-read";
export { parseStorageRange, storageStreamResponse } from "./streaming";
export { getSftpNodeConnection } from "./sftp-node";
export { respondWithStorageThumbnail } from "./thumbnail-response";
export { WebDavHttpError } from "./webdav-client";

export { lockStorageFileOverwrite } from "./file-overwrite-lock";
export { lockStorageMove, lockStorageWrite } from "./mutation-lock";
export { lockStorageOperation, STORAGE_OPERATION_JOB_WAIT_MS } from "./operation-lock";
export { FileOperationUncertainError, storageResult } from "./operation-result";
export { copyVersion, rollbackPublishedCopy } from "./copy-rollback";
export { purgeFileEntryVersionDirectories, snapshotFileVersionBeforeOverwrite } from "./file-versions";
export { moveMeasurement } from "./move-capacity";
export { publishLocalFile } from "./publish-local-file";
export { deleteRecycledBackingObjects } from "./recycled-backing";
export { recycledDisplayPaths, returnParkedEntry, type ParkedReturn } from "./recycled-parking";
export { assertUploadDiskReserve, reserveUploadAssembly } from "./upload-chunks";
export { freeBytesOn, readStorageUploadMaxBytes, UPLOAD_DISK_RESERVE_BYTES } from "./upload-limits";
export { MediaUploadError } from "./upload-types";

export { indexedAncestors, normalizeIndexedPath } from "./indexed-path";
export { outsideDeleteBatchWhere, pathEquals, pathStartsWith } from "./path-filter";
export {
  expandStorageBasePath,
  hasCaseInsensitiveLocalPaths,
  isCaseInsensitiveStorageNode,
  isWindowsStorageBasePath,
  joinStoragePath,
  MAX_STORAGE_PATH_BYTES,
  normalizeStorageEntryName,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
  resolveStoragePathWithinBase,
  sanitizeArchiveEntries,
} from "./path-utils";
export { assertRemotePathContained, openContainedSftpRead, resolveStorageRemotePath } from "./remote-containment";
export { normalizeRemotePath, normalizeRemoteRelativePath, normalizeRemoteTargetPath, toClientStorageError } from "./remote-path";
export { isStorageStagingPath, storageStagingPathRegex, storageStagingPatterns, TRANSFER_STAGING_PREFIX, WEBDAV_STAGE_PREFIX } from "./staging-paths";

export { archiveErrorCopy, externalArchiveErrorCopy } from "./archive-error-copy";
export { ExternalArchiveError, listExternalArchive } from "./archive-external-list";
export { ArchiveExtractError, archiveKindOf, extractArchive, listArchive, planExtraction, type ExtractionResult } from "./archive-extract";
export { countGunzipOutput, GunzipOutputLimiter, MAX_GUNZIP_OUTPUT_BYTES } from "./gunzip-limiter";
export { streamArchiveHandle } from "./tar-reader";
