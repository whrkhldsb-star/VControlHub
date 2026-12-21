-- Every command request records the origin it was filed from: request creation, the one writer, always sets it, and
-- 20261221050100 gave the requests filed before the column the origin they were shown with. The demonstration seed
-- still filed its sample request without one, so the same statement runs first for whatever an installation wrote
-- between the two (rerunning it changes nothing). The command body's owner, the ticket link picker and the requests
-- page read the column as it is, so it no longer accepts a request without one.
UPDATE "command_requests"
SET "origin" = (CASE
        WHEN starts_with("idempotencyKey", 'deployment-rollback:') THEN 'DEPLOYMENT_ROLLBACK'
        WHEN starts_with("idempotencyKey", 'deployment:') THEN 'DEPLOYMENT'
        WHEN starts_with("idempotencyKey", 'ai-hosted-action:') THEN 'AI_CHAT'
        WHEN starts_with("idempotencyKey", 'ai-automation:') THEN 'AI_AUTOMATION'
        WHEN starts_with("idempotencyKey", 'scheduled-task:') THEN 'SCHEDULED_TASK'
        WHEN starts_with("idempotencyKey", 'playbook:') THEN 'PLAYBOOK'
        WHEN starts_with("idempotencyKey", 'api:') THEN 'API'
        WHEN "initiatedByType" = 'ASSISTANT' THEN 'AI_CHAT'
        ELSE 'USER_UI'
    END)::"CommandOrigin"
WHERE "origin" IS NULL;

ALTER TABLE "command_requests" ALTER COLUMN "origin" SET NOT NULL;
