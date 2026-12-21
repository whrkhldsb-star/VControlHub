-- Command requests, deployment runs and AI hosted actions that releases before December wrote in an older form.
-- The hub now reads only the current one. Upgrades stop every hub process before migrating. Rerunning changes
-- nothing.

-- Public submissions from before reserved command keys (2026-11-21) kept the key the client sent. The hub files a
-- public key as "api:" + sha256 of the JSON [customer, requester, key] and looks up no other form. Such a request
-- predates the origin column: it keeps the origin it is shown with. A key that another request already holds in the
-- current form stays as it is, and nothing reads it.
UPDATE "command_requests" AS c
SET "idempotencyKey" = k."key",
    "origin" = COALESCE(c."origin", CASE WHEN c."initiatedByType" = 'ASSISTANT' THEN 'AI_CHAT' ELSE 'USER_UI' END::"CommandOrigin")
FROM (
    SELECT r."id", 'api:' || encode(sha256(convert_to(
        '[' || COALESCE(to_json(r."teamId")::text, 'null') || ',' || to_json(r."requesterId")::text || ',' || to_json(r."idempotencyKey")::text || ']',
        'UTF8')), 'hex') AS "key"
    FROM "command_requests" AS r
    WHERE r."idempotencyKey" !~ '^(api|playbook|scheduled-task|deployment|deployment-rollback|ai-hosted-action|ai-automation):'
) AS k
WHERE c."id" = k."id"
    AND NOT EXISTS (SELECT 1 FROM "command_requests" AS taken WHERE taken."idempotencyKey" = k."key");

-- Deployment runs from before their keys were hashed kept "<scope>:<key>", the scope being "team:<id>" or
-- "user:<id>". The hub files "v2:" + sha256 of the JSON [scope, key] and looks up no other form.
UPDATE "deployment_runs" AS d
SET "idempotencyKey" = k."key"
FROM (
    SELECT r."id", 'v2:' || encode(sha256(convert_to(
        '[' || to_json(p."scope")::text || ',' || to_json(substring(r."idempotencyKey" FROM length(p."scope") + 2))::text || ']',
        'UTF8')), 'hex') AS "key"
    FROM "deployment_runs" AS r
    CROSS JOIN LATERAL (SELECT substring(r."idempotencyKey" FROM '^((?:team|user):[^:]*):') AS "scope") AS p
    WHERE p."scope" IS NOT NULL
) AS k
WHERE d."id" = k."id"
    AND NOT EXISTS (SELECT 1 FROM "deployment_runs" AS taken WHERE taken."idempotencyKey" = k."key");

-- AI hosted actions from before their command was linked by id (2026-11-28): the command names the action in its
-- key, "ai-hosted-action:<id>" or "ai-automation:<id>", within the action's customer. The newest such command wins,
-- as it is the one whose outcome the card shows.
UPDATE "ai_hosted_actions" AS a
SET "commandRequestId" = pick."commandRequestId"
FROM (
    SELECT DISTINCT ON (h."id") h."id", c."id" AS "commandRequestId"
    FROM "ai_hosted_actions" AS h
    JOIN "command_requests" AS c ON c."idempotencyKey" IN ('ai-hosted-action:' || h."id", 'ai-automation:' || h."id")
        AND c."teamId" IS NOT DISTINCT FROM h."teamId"
    WHERE h."commandRequestId" IS NULL
    ORDER BY h."id", c."createdAt" DESC, c."id" DESC
) AS pick
WHERE a."id" = pick."id" AND a."commandRequestId" IS NULL;

-- Manual runs of a scheduled task requested before the key recorded who started them (2026-11-22). Their approver
-- may be that person, so separation of duties cannot be checked: a run still waiting for approval is withdrawn the
-- way an expired occurrence is (its run settled as superseded, not failed), saying why, in the platform's default
-- language. It can be started again.
WITH withdrawn AS (
    UPDATE "command_requests" AS c
    SET "status" = 'CANCELLED', "workerId" = NULL, "workerHeartbeatAt" = NULL, "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE c."status" = 'PENDING_APPROVAL'
        AND (c."idempotencyKey" IS NULL OR c."idempotencyKey" !~ '^scheduled-task:retry:[^:]*:')
        AND EXISTS (SELECT 1 FROM "scheduled_task_runs" AS run WHERE run."commandRequestId" = c."id" AND run."manual")
    RETURNING c."id"
), reason AS (
    SELECT CASE WHEN EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'platform.defaultLocale' AND "value" = 'en')
        THEN 'Withdrawn at the upgrade: this manual run does not record who started it, so its approval cannot be checked; start it again'
        ELSE '升级时已撤回：此手动运行未记录发起人，无法核对审批人，请重新运行' END AS "text"
), targets AS (
    UPDATE "command_targets" AS t
    SET "status" = 'CANCELLED', "stderr" = (SELECT "text" FROM reason), "exitCode" = 130, "finishedAt" = (now() AT TIME ZONE 'UTC')
    FROM withdrawn AS w
    WHERE t."commandRequestId" = w."id" AND t."status" = 'PENDING_APPROVAL'
    RETURNING t."id"
), runs AS (
    UPDATE "scheduled_task_runs" AS r
    SET "status" = 'SUPERSEDED', "result" = (SELECT "text" FROM reason), "completedAt" = (now() AT TIME ZONE 'UTC')
    FROM withdrawn AS w
    WHERE r."commandRequestId" = w."id" AND r."status" = 'DISPATCHED'
    RETURNING r."id"
)
INSERT INTO "execution_logs" ("id", "commandRequestId", "serverId", "summary", "createdAt")
SELECT gen_random_uuid()::text, w."id", NULL, (SELECT "text" FROM reason), (now() AT TIME ZONE 'UTC')
FROM withdrawn AS w;
