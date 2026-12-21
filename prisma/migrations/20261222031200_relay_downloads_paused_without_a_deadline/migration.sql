-- A relay download the user pauses goes back to PENDING with its aria2 gid and records when it is given up
-- ("pausedUntil", a day after the pause). Pauses written before 2026-11-21 recorded no such deadline, and neither did
-- a pause that landed while its relay's launch was being recorded: that write replaced the pause's receipt. The hub
-- then took the deadline from the task's last write. Such a task gets that deadline here, so the hub reads the recorded
-- one alone. Rerunning changes nothing.
UPDATE "download_tasks"
SET "transferManifest" = CASE WHEN jsonb_typeof("transferManifest") = 'object' THEN "transferManifest" ELSE '{}'::jsonb END
    || jsonb_build_object('pausedUntil', floor(extract(epoch FROM "updatedAt") * 1000)::bigint + 86400000)
WHERE "status" = 'PENDING' AND "aria2Gid" IS NOT NULL
  AND jsonb_typeof("transferManifest" -> 'pausedUntil') IS DISTINCT FROM 'number';
