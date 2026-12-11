-- SQL-only partial index; the all-entries unique index still enforces identity.
CREATE INDEX "file_entries_recycled_paths_idx" ON "file_entries" ("storageNodeId", "relativePath") WHERE "isDeleted";
