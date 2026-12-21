-- Retention ages a finished ITSM event (ok, ignored, or a failed delivery without a sender id, which is never retried)
-- from the moment it finished ("terminalAtMs" in its payload). Releases before 2026-11-21 recorded no such time, and a
-- failed delivery without a sender id was recorded without one until now. Every retention pass stamped such events
-- with the time it first saw them, so they would not be judged by their creation time; this does it once, at the
-- upgrade, and retention reads the recorded time alone. Rerunning changes nothing.
UPDATE "itsm_events"
SET "payload" = "payload" || jsonb_build_object('terminalAtMs', (extract(epoch FROM now()) * 1000)::bigint)
WHERE ("status" IN ('ok', 'ignored') OR ("status" = 'error' AND "externalId" IS NULL))
  AND jsonb_typeof("payload") = 'object' AND NOT ("payload" ? 'terminalAtMs');
