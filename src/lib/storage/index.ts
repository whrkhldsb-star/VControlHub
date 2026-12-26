/** Server operations. Browser callers use @/lib/storage/client. */
export {
  assertStorageAccess,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  getStorageAccessUsage,
  getStorageWriteCapacity,
  largestAllowedWrite,
  lockStorageWriteAccess,
  parseNullableBigIntInput,
  releaseStorageQuotaGuard,
  STORAGE_ACCESS_DENIED_REASONS,
  type StorageAccessDecision,
  type StorageWriteCapacity,
} from "./access-control";
export { sessionHasQuotaGrantsOnNode } from "./access-grants";
export { RetryWithQuotaLockError } from "./access-quota";
export { storageAccessDeniedCopy } from "./access-denied";
export { quotaGrantPolicy } from "./quota-policy";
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
  noRecycledAncestorSql,
  openManagedArchive,
  recycledAround,
  releaseStaleRecycleHold,
} from "./archive-access";

export { checkStorageNodeHealth, createStorageNode, deleteStorageNode, listStorageNodes, updateStorageNode } from "./service-nodes";
export { scheduleStorageNodeHealthProbe } from "./health";
export { revokeInheritedSftpShares, revokeNodeShares, sameStorageRoot, storageRootSelect, type StorageRoot } from "./node-root";
export { buildDirectAccessStrategy } from "./service-direct-access";
export { getLocalEditableFileDraft, saveLocalEditableFileDraft } from "./service-editable";
export { createFileEntry, listDeletedFileEntries, listFileEntries, restoreFileEntry } from "./service-entries";
export { serializeEntrySize } from "./serialize-bigint";
export { getStorageOverview, summarizeStorageNodes } from "./service-overview";
export { getFileIndexStatistics, getFileIndexStatisticsCached, queryFolderCounts, queryListingCounts } from "./service-statistics";
export { readDirectoryIndex } from "./directory-index";
export {
  createRecursiveIndexBudget,
  directorySyncFor,
  emptyRecursiveIndexResult,
  indexStorageNodes,
  indexStorageTree,
  mergeRecursiveIndexResults,
  type RecursiveIndexLimits,
  type RecursiveIndexResult,
} from "./recursive-index";
export { syncLocalDirectoryEntries } from "./local-sync";
export { syncWebDavDirectoryEntries } from "./webdav-sync";
export {
  contentDownloadQuerySchema,
  createStorageNodeSchema,
  directAccessDownloadQuerySchema,
  directAccessInputSchema,
  sftpListQuerySchema,
  sftpOpsBodySchema,
  sftpStaleInventoryBodySchema,
  sftpSyncBodySchema,
  sftpWaitQuerySchema,
  storageFileQuerySchema,
  updateStorageNodeSchema,
  validateStorageFileIndex,
} from "./schema";
export { indexPublishedFile, writeFileIndex, type PublishedContent } from "./file-write-index";
export { findAffectedShareIds, moveSharePaths } from "./share-paths";

// Callers authorize the node and path before accessing the backing store.
export { getStorageDriver, getStorageDriverCapabilities, type StorageDriver, type StorageFileNode } from "./drivers";
export { createAgentFileClient, createRemoteStorageClient } from "./agent-file-client";
export {
  agentPublishGuard,
  countLostFileWrites,
  hasRunningFileWrite,
  pairFileShare,
  parseFileCredential,
  pollFileAgent,
  resolveLostFileWrites,
  resolveOrphanedFileWrites,
  sweepExpiredFileAgentCalls,
} from "./agent-file-queue";
export { copyStorageFile, getStorageFileNode, readStorageFileBuffer, storageFileNodeSelect, streamStorageFile, writeStorageFileFromLocalPath } from "./file-content";
export {
  createManagedFolder,
  deleteBackingObject,
  moveBackingObject,
  renameBackingObject,
  resolveManagedLocalEntryPath,
  statBackingObject,
} from "./fs-backend";
export { localObjectVersion, localPathVersion, localRootIdentity, removeLocalVersion } from "./local-identity";
export { matchTargetMode } from "./local-permissions";
export { openManagedLocalFile, pinLocalArchiveDirectory, pinWindowsArchivePath } from "./open-local-file";
export { openRemoteRead } from "./remote-read";
export { buildStorageStreamHeaders, parseStorageRange, storageStreamResponse } from "./streaming";
export { downloadDirectoryArchive } from "./archive-download";
export { downloadLocalFile } from "./local-download";
export { resolveDirectAccessPayload } from "./direct-download";
export { getSftpNodeConnection } from "./sftp-node";
export { listSftpDirectory } from "./sftp-list";
export { runSftpOperation } from "./sftp-operations";
export { linkedSftpVersion } from "./linked-sftp-version";
export { getSftpSyncNode, syncSftpDirectoryEntries } from "./sftp-sync";
export { sftpJobScope } from "./sftp-job-scope";
export { SFTP_SYNC_JOB_TYPE, startSftpSyncJobWorker, stopSftpSyncJobWorkerForTests } from "./sftp-sync-job";
export { detectAndPruneSftpStaleInventory, findSftpNodeForStaleInventory, listSftpNodesForStaleInventory } from "./sftp-stale-inventory";
export {
  SFTP_STALE_INVENTORY_JOB_TYPE,
  startSftpStaleInventoryWorker,
  stopSftpStaleInventoryWorkerForTests,
} from "./sftp-stale-inventory-job";
export { respondWithStorageThumbnail } from "./thumbnail-response";
export { WebDavHttpError } from "./webdav-client";

export { lockStorageFileOverwrite } from "./file-overwrite-lock";
export { lockStorageMove, lockStorageWrite } from "./mutation-lock";
export { lockStorageOperation, STORAGE_OPERATION_JOB_WAIT_MS } from "./operation-lock";
export { FileOperationUncertainError, storageResult } from "./operation-result";
export { copyVersion, rollbackPublishedCopy } from "./copy-rollback";
export {
  createManualFileVersion,
  getFileVersionForDownload,
  listFileVersions,
  purgeFileEntryVersionDirectories,
  restoreFileVersion,
  snapshotFileVersionBeforeOverwrite,
} from "./file-versions";
export { moveMeasurement } from "./move-capacity";
export { publishLocalFile } from "./publish-local-file";
export { deleteRecycledBackingObjects } from "./recycled-backing";
export { recycledDisplayPaths, returnParkedEntry, type ParkedReturn } from "./recycled-parking";
export { assertUploadDiskReserve, chunkVersions, cleanupMediaUploadTempDir, reserveUploadAssembly, sessionDir, storedChunkPath } from "./upload-chunks";
export { beginUploadFinalization, recordFinalizationFailure, UPLOAD_REVIEW_MESSAGE } from "./upload-lease";
export { cancelMediaUploadSession, completeMediaUploadSession, initMediaUploadSession, toUploadSessionView } from "./upload-session";
export { completeStorageFileUpload, initStorageFileUpload } from "./resumable-upload";
export { uploadStorageFile } from "./single-upload";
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
  localBasePathBelongsToTenant,
  MAX_STORAGE_PATH_BYTES,
  normalizeStorageEntryName,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
  resolveLocalAbsolutePath,
  resolveStoragePathWithinBase,
  sanitizeArchiveEntries,
  tenantStorageBasePath,
} from "./path-utils";
export { assertRemotePathContained, openContainedSftpRead, resolveRemoteContainment, resolveStorageRemotePath } from "./remote-containment";
export { normalizeRemotePath, normalizeRemoteRelativePath, normalizeRemoteTargetPath, toClientStorageError } from "./remote-path";
export { isStorageStagingPath, storageStagingPathRegex, storageStagingPatterns, TRANSFER_STAGING_PREFIX, WEBDAV_STAGE_PREFIX } from "./staging-paths";

export { archiveErrorCopy, externalArchiveErrorCopy } from "./archive-error-copy";
export { ExternalArchiveError, listExternalArchive } from "./archive-external-list";
export { ArchiveExtractError, archiveKindOf, extractArchive, listArchive, planExtraction, type ExtractionResult } from "./archive-extract";
export { countGunzipOutput, GunzipOutputLimiter, MAX_GUNZIP_OUTPUT_BYTES } from "./gunzip-limiter";
export { streamArchiveHandle } from "./tar-reader";
export {
  archiveStreamResponse,
  buildArchiveHeaders,
  closeSshClientOnStreamEnd,
  safeArchiveName,
  streamLocalTarGz,
  streamRemoteTarGz,
  supportsRemoteTar,
} from "./archive-stream";
