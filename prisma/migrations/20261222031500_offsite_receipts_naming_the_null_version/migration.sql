-- An offsite copy written while its bucket's versioning was off or suspended has no version of its own: the store
-- answers "x-amz-version-id: null". Releases before 2026-12-13 stored that literal (or an empty header) as the copy's
-- version id, in VPS backup records and in platform backup receipts (private "backup.offsiteReceipt.<record>"
-- settings rows); every writer since stores no version id for such a copy, and the readers mapped the old literal to
-- none. Those literals become no version here, so readers take a stored version id as it is. Rerunning changes nothing.
UPDATE "vps_backup_records" SET "offsiteVersionId" = NULL WHERE "offsiteVersionId" IN ('null', '');

UPDATE "settings"
SET "value" = jsonb_set("value"::jsonb, '{versionId}', 'null'::jsonb)::text
WHERE CASE WHEN starts_with("key", 'backup.offsiteReceipt.') THEN ("value"::jsonb ->> 'versionId') IN ('null', '') ELSE false END;
