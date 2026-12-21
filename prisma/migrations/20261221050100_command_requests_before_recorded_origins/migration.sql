-- Command requests filed before the origin column (2026-11-27) hold no origin, and the hub inferred one when it read
-- them. It now reads the column as it is, so each such request stores the origin it was shown with: the one its key's
-- prefix names (deployments, rollbacks, AI actions, scheduled tasks, playbooks and the public API file such keys), or
-- else the assistant's or a person's, by who initiated it. Rerunning changes nothing.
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
