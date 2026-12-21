-- A platform backup's offsite receipt (a private "backup.offsiteReceipt.<record>" settings row) records when its copy
-- was verified, since 2026-12-20. Earlier receipts hold no such time. An unversioned one that carries the object's
-- ETag and modification time was nevertheless shown as verified at its upload: releases before then saved the
-- modification time only after reading back a matching object, and uploads still do. Those receipts get that time
-- now, so the backups page reads the recorded time alone. Rerunning changes nothing.
UPDATE "settings"
SET "value" = jsonb_set("value"::jsonb, '{verifiedAt}', "value"::jsonb -> 'uploadedAt')::text
WHERE starts_with("key", 'backup.offsiteReceipt.')
  AND "value"::jsonb ->> 'verifiedAt' IS NULL
  AND COALESCE("value"::jsonb ->> 'versionId', '') IN ('', 'null')
  AND COALESCE("value"::jsonb ->> 'etag', '') <> ''
  AND COALESCE("value"::jsonb ->> 'modifiedAt', '') <> '';
