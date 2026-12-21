-- Deployment runs that a release before 2026-12-01 left PENDING without the command they submitted: those releases
-- created the command first and wrote the run's link afterwards, so an interrupted request left the command
-- findable only by its key. The key was "deployment:" + the run's id, or, before 2026-11-21, "deployment:" + the run's
-- own "<scope>:<key>", which 20261221010300 has since rewritten on the run to "v2:" + sha256 of [scope, key]. The hub
-- now links a run in its command's transaction and looks for no command by key. Each such run is linked here under the
-- checks the hub applied when it recovered one: the run's customer, an assistant request by the run's creator with
-- the run's command text and target set, and no other run or rollback linked to that command (the oldest such command
-- if several match). It takes PENDING while the command awaits approval and RUNNING otherwise; listing the runs
-- settles a finished command as for any linked run. A run with no such command keeps waiting for the listing to fail
-- it as never submitted, as before. Rerunning changes nothing.
WITH keyed AS (
    SELECT c."id", c."status", c."createdAt", c."teamId", c."initiatedByType", c."requesterId", c."command", k."suffix",
        CASE WHEN p."scope" IS NULL THEN NULL ELSE 'v2:' || encode(sha256(convert_to(
            '[' || to_json(p."scope")::text || ',' || to_json(substring(k."suffix" FROM length(p."scope") + 2))::text || ']',
            'UTF8')), 'hex') END AS "hashedKey"
    FROM "command_requests" AS c
    CROSS JOIN LATERAL (SELECT substring(c."idempotencyKey" FROM 12) AS "suffix") AS k
    CROSS JOIN LATERAL (SELECT substring(k."suffix" FROM '^((?:team|user):[^:]*):') AS "scope") AS p
    WHERE c."idempotencyKey" LIKE 'deployment:%'
), candidates AS (
    SELECT DISTINCT ON (r."id") r."id" AS "runId", k."id" AS "commandId", k."status" AS "commandStatus"
    FROM "deployment_runs" AS r
    JOIN keyed AS k ON k."suffix" = r."id" OR k."suffix" = r."idempotencyKey" OR k."hashedKey" = r."idempotencyKey"
    WHERE r."status" = 'PENDING' AND r."commandRequestId" IS NULL
        AND k."teamId" IS NOT DISTINCT FROM r."teamId" AND k."initiatedByType" = 'ASSISTANT'
        AND k."requesterId" = r."createdBy" AND k."command" = r."renderedCommand"
        AND NOT EXISTS (SELECT 1 FROM "deployment_runs" AS other WHERE other."commandRequestId" = k."id")
        AND NOT EXISTS (SELECT 1 FROM "deployment_rollback_runs" AS rollback WHERE rollback."commandRequestId" = k."id")
        AND (SELECT array_agg(DISTINCT t."serverId" ORDER BY t."serverId") FROM "command_targets" AS t WHERE t."commandRequestId" = k."id")
            = (SELECT array_agg(DISTINCT s ORDER BY s) FROM unnest(r."serverIds") AS s)
    ORDER BY r."id", k."createdAt", k."id"
), unique_commands AS (
    SELECT * FROM candidates AS c
    WHERE NOT EXISTS (SELECT 1 FROM candidates AS twin WHERE twin."commandId" = c."commandId" AND twin."runId" <> c."runId")
)
UPDATE "deployment_runs" AS d
SET "commandRequestId" = u."commandId",
    "status" = CASE WHEN u."commandStatus" = 'PENDING_APPROVAL' THEN 'PENDING' ELSE 'RUNNING' END,
    "completedAt" = NULL,
    "errorMessage" = NULL
FROM unique_commands AS u
WHERE d."id" = u."runId" AND d."commandRequestId" IS NULL AND d."status" = 'PENDING';
