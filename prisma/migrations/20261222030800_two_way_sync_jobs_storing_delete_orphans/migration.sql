-- A two-way sync never deletes: it merges, newest wins. Releases before 2026-12-10 still stored the "delete files
-- missing from the source" choice on two-way jobs, which nothing has acted on; jobs saved since store false. The
-- stored value is cleared, so the sync page shows and edits exactly what such a job does. Rerunning changes nothing.
UPDATE "sync_jobs"
SET "deleteOrphans" = false
WHERE upper("syncType") = 'BIDIRECTIONAL' AND "deleteOrphans";
