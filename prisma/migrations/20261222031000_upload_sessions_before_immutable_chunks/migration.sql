-- Upload sessions that a release before 2026-11-21 started kept each chunk under one file name, overwritten when the
-- browser sent the chunk again. Every chunk received since is stored under its own version and listed with its digest
-- in the session's chunk manifest, and the hub reads chunks only through that manifest. A chunk of an unfinished
-- session that the manifest does not list is marked missing again: when the upload resumes the browser sends it once
-- more, as it does for a chunk whose file was lost. Sessions expire after a day, so this concerns only an upload
-- started just before the upgrade. Rerunning changes nothing.
UPDATE "media_upload_sessions" AS s
SET "receivedChunks" = ARRAY(
    SELECT i FROM unnest(s."receivedChunks") AS i
    WHERE COALESCE((s."recoveryMetadata" -> 'chunkVersions') ? i::text, false)
    ORDER BY i)
WHERE s."status" IN ('PENDING', 'UPLOADING')
    AND EXISTS (
        SELECT 1 FROM unnest(s."receivedChunks") AS i
        WHERE NOT COALESCE((s."recoveryMetadata" -> 'chunkVersions') ? i::text, false));
