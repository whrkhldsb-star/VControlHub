/** Browser-safe metadata and helpers, shared with server callers. */
export {
  DIRECT_ACCESS_ROUTE,
  fileShareDrivers,
  findStorageDriverCapabilities,
  isStorageDriverName,
  sshBoundDrivers,
  storageDirectoryListing,
  storageDriverCapabilities,
  supportsLinkedStorageCopy,
  supportsStorageServerMode,
  usesFileShareBinding,
  usesLocalStorageRoot,
  type StorageDriverName,
} from "./drivers/capabilities";
export { pickPreferredStorageNode } from "./preferred-node";
export { MAX_STORAGE_PATH_BYTES } from "./path-limits";
export { guessMimeType, previewMimeType } from "./mime-inference";
export { isVideoRendition, type VideoRendition } from "./video-rendition";
export {
  ARCHIVE_MIME_SET,
  ARCHIVE_MIME_TYPES,
  classifyMediaKind,
  CSV_MIME_SET,
  CSV_MIME_TYPES,
  EXTENDED_TEXT_MIME_SET,
  EXTENDED_TEXT_MIME_TYPES,
  IMAGE_EXTENSIONS,
  MARKDOWN_MIME_SET,
  MARKDOWN_MIME_TYPES,
  OFFICE_MIME_SET,
  OFFICE_MIME_TYPES,
} from "./mime-constants";
export { readDelimitedPreview, tableDelimiter } from "./delimited-preview";
export { DEFAULT_CHUNK_SIZE, type MediaUploadSessionView } from "./upload-types";
export type { RecursiveIndexStopReason } from "./recursive-index";
export {
  buildFileAgentCommands,
  buildFileAgentConfig,
  fileAgentInstance,
  isAbsoluteAgentRoot,
  type FileAgentPlatform,
} from "./file-agent-setup";
