-- A quick-service replacement interrupted under a release before 2026-12-03 left a "replacement:v1:" journal in the
-- service's error, which does not record whether the original container was running. Reconciling it restored the
-- original without starting it. The journal is completed to the current form with the previous state "stopped",
-- which reconciles it exactly that way; the hub reads only the current form. Rerunning changes nothing.
UPDATE "quick_services"
SET "error" = 'replacement:v2:' || substring("error" FROM 16) || ':stopped'
WHERE "error" ~ '^replacement:v1:(preserving|replacing|accepted):[0-9a-f-]{36}:[0-9a-f]{64}$';
