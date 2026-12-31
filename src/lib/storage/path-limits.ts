// A btree index entry holds 2704 bytes at most, and (storageNodeId, relativePath) is unique: a longer path
// can make the index write fail for an entire batch.
export const MAX_STORAGE_PATH_BYTES = 2000;
