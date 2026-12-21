-- Releases before 2026-11-21 could record a temporary file proxy as stopped although its SSH stop had failed, leaving
-- the process id or a live access token in the row. The hub now writes "stopped" only once the stop is confirmed, and
-- clears both with it. Such a row is marked "error", a proxy that may still run: the next status check, start or stop
-- stops its process over SSH before recording it stopped, and the server cannot be deleted meanwhile. Rerunning
-- changes nothing.
UPDATE "server_file_proxies"
SET "status" = 'error'
WHERE "status" = 'stopped'
    AND ("pid" IS NOT NULL
        OR ("accessToken" IS NOT NULL AND ("expiresAt" IS NULL OR "expiresAt" > (now() AT TIME ZONE 'UTC'))));
