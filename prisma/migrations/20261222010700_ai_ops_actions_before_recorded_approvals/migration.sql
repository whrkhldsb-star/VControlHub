-- AI Ops actions written by workers before 2026-11-22. A recommendation they claimed for execution lost its approval
-- metadata (requiresApproval, who approved it and when), and none of their claims recorded a lease id, so an action they
-- left in progress was never finished. The hub rebuilt that approval from the audit log on every read, and settled such
-- a claim for manual review when it was retried, never dispatching it again. Both happen here once, as they did: the
-- approval comes from the newest successful approval event of that action, an action whose approval cannot be rebuilt
-- stays marked for review, an interrupted one says so, and every claim without a lease id is settled for manual review.
-- The notice is in the platform's default language, as the hub wrote it. Rerunning changes nothing.
WITH notice AS (
    SELECT CASE WHEN EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'platform.defaultLocale' AND "value" = 'en')
        THEN 'The service restarted while this action was running; whether it took effect is unknown. Check the target before retrying.'
        ELSE '执行过程中服务重启，操作被中断；无法确认是否已生效，请检查目标后再重试。' END AS "text"
), elements AS (
    SELECT l."id" AS "logId", l."mode", e."value" AS "action", e."ordinality"
    FROM "ai_ops_logs" AS l
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(l."actions") = 'array' THEN l."actions" ELSE '[]'::jsonb END)
        WITH ORDINALITY AS e("value", "ordinality")
), approvals AS (
    SELECT el."logId", el."ordinality", (
        SELECT jsonb_build_object('approved', true, 'approvedBy', g."actorId",
            'approvedAt', to_char(g."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'approvalNeedsReview', false)
        FROM "audit_logs" AS g
        WHERE g."actorType" = 'USER' AND g."actorId" IS NOT NULL AND g."action" = 'ai.ops.recommendation.approve'
            AND g."detail" -> 'ok' = 'true'::jsonb AND g."detail" -> 'logId' = to_jsonb(el."logId")
            AND g."detail" -> 'actionId' = el."action" -> 'id'
        ORDER BY g."createdAt" DESC, g."id" DESC
        LIMIT 1
    ) AS "approval"
    FROM elements AS el
    WHERE el."mode" = 'recommendation' AND jsonb_typeof(el."action") = 'object'
        AND ((el."action" ->> 'result' = 'in_progress' AND NOT (el."action" ? 'requiresApproval'))
            OR el."action" -> 'approvalNeedsReview' = 'true'::jsonb)
), rebuilt AS (
    SELECT el."logId", el."ordinality", CASE WHEN a."logId" IS NULL THEN el."action" ELSE el."action"
        || CASE WHEN el."action" ? 'requiresApproval' THEN '{}'::jsonb ELSE '{"requiresApproval": true}'::jsonb END
        || COALESCE(a."approval", '{"approvalNeedsReview": true}'::jsonb)
        || CASE WHEN (NOT (el."action" ? 'reason') OR el."action" -> 'reason' = 'null'::jsonb)
                AND CASE WHEN el."action" ->> 'executedAt' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$'
                    THEN (el."action" ->> 'executedAt')::timestamptz <= CURRENT_TIMESTAMP - interval '10 minutes' ELSE false END
            THEN jsonb_build_object('reason', notice."text") ELSE '{}'::jsonb END
        END AS "action"
    FROM elements AS el
    LEFT JOIN approvals AS a ON a."logId" = el."logId" AND a."ordinality" = el."ordinality"
    CROSS JOIN notice
), settled AS (
    SELECT r."logId", r."ordinality", CASE
        WHEN jsonb_typeof(r."action") = 'object' AND COALESCE(r."action" ->> 'executedAt', '') <> ''
            AND COALESCE(r."action" ->> 'leaseId', '') = ''
            AND (r."action" ->> 'result' = 'in_progress'
                OR (r."action" -> 'executed' = 'false'::jsonb AND COALESCE(r."action" ->> 'errorMessage', '') = ''))
        THEN r."action" || jsonb_build_object('result', 'needs_manual_review', 'errorMessage', notice."text")
        ELSE r."action" END AS "action"
    FROM rebuilt AS r
    CROSS JOIN notice
), lists AS (
    SELECT settled."logId", jsonb_agg(settled."action" ORDER BY settled."ordinality") AS "actions"
    FROM settled
    GROUP BY settled."logId"
)
UPDATE "ai_ops_logs" AS l
SET "actions" = lists."actions", "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
FROM lists
WHERE l."id" = lists."logId" AND l."actions" IS DISTINCT FROM lists."actions";
