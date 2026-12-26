/** Browser-safe metadata and helpers, shared with server callers. */
export {
  DIRECT_ACCESS_ROUTE,
  findStorageDriverCapabilities,
  isStorageDriverName,
  storageDirectoryListing,
  storageDriverCapabilities,
  supportsLinkedStorageCopy,
  supportsStorageServerMode,
  usesFileShareBinding,
  usesLocalStorageRoot,
  type StorageDriverName,
} from "./drivers/capabilities";
export { pickPreferredStorageNode } from "./preferred-node";
export { guessMimeType, previewMimeType } from "./mime-inference";
export {
  ARCHIVE_MIME_SET,
  CSV_MIME_SET,
  EXTENDED_TEXT_MIME_SET,
  IMAGE_EXTENSIONS,
  MARKDOWN_MIME_SET,
  OFFICE_MIME_SET,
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
