-- A pending offsite deletion of an object version names the version it deletes. Earlier releases also recorded such
-- intents for the "null" version a bucket gives an object written without versioning, which names no particular
-- object: retention dropped each one when it met it, inside the configured prefix, and deleted nothing for it. Every
-- writer now records only real version ids, so the remaining ones are dropped here and retention reads the recorded
-- version alone. Rerunning changes nothing.
DELETE FROM "offsite_backup_pending_deletions" WHERE "versionId" IN ('', 'null');
