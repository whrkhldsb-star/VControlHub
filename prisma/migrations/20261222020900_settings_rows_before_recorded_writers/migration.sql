-- A settings row names who wrote its value (since 2026-10-20; null for a system write). For rows written before then
-- the settings page credited the "settings.update" audit entry naming the key that was written within the minute
-- after the row's last change: the newest such entry not later than that minute, and only if it was not written
-- before the change (an earlier entry belongs to an earlier edit). Such rows record that writer now, so the page
-- reads the row alone. Audit entries are only read. Rerunning changes nothing: a row that gets a writer has one.
WITH "credited" AS (
    SELECT DISTINCT ON (s."key") s."key", a."actorId", a."createdAt" AS "loggedAt", s."updatedAt"
    FROM "settings" s
    JOIN "audit_logs" a ON a."action" = 'settings.update'
        AND jsonb_typeof(a."detail" -> 'keys') = 'array'
        AND a."detail" -> 'keys' ? s."key"
        AND a."createdAt" <= s."updatedAt" + INTERVAL '60 seconds'
    WHERE s."updatedBy" IS NULL
    ORDER BY s."key", a."createdAt" DESC
)
UPDATE "settings" s
SET "updatedBy" = c."actorId"
FROM "credited" c
WHERE s."key" = c."key"
  AND s."updatedBy" IS NULL
  AND c."loggedAt" >= c."updatedAt"
  AND c."actorId" IS NOT NULL;
