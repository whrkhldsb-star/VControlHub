/**
 * Storage service barrel.
 *
 * One import path for the storage service's functions and types, which live in
 * five cohesive sub-modules:
 *
 *   service-direct-access.ts   strategy / summary / row types
 *   service-nodes.ts           node CRUD + health + listing
 *   service-entries.ts         file-entry CRUD + soft-delete + restore + listing
 *   service-overview.ts        aggregated overview + directory summaries
 *   service-editable.ts        local-only online editor draft save / load
 */
export { buildDirectAccessStrategy } from "./service-direct-access";

export { checkStorageNodeHealth, createStorageNode, deleteStorageNode, listStorageNodes, updateStorageNode } from "./service-nodes";

export { createFileEntry, listDeletedFileEntries, listFileEntries, restoreFileEntry } from "./service-entries";

export { getStorageOverview } from "./service-overview";

export {
  getLocalEditableFileDraft,
  saveLocalEditableFileDraft,
} from "./service-editable";
