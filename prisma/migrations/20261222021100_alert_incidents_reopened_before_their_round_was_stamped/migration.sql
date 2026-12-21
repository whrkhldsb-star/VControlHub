-- An incident's createdAt is the opening of its current round: since 2026-11-22 every opening and reopening stamps it,
-- and an escalation notice quotes it as the time the incident has been open since. Before then a reopening kept the
-- first opening's createdAt, so an incident unresolved since then can carry an earlier round's time. Where the hub
-- recorded the round's opening, it is copied: a level-1 incident's last notice was its opening, and an escalation since
-- then wrote the opening into the incident's delivery intent (the private settings row
-- "alerts.intent.<sha256 of the rule id>.<incident id>"). An incident escalated before then has no such record and
-- keeps its createdAt. Resolved incidents are left as they are. Rerunning changes nothing.
UPDATE "alert_incidents"
SET "createdAt" = "lastNotifiedAt"
WHERE "status" <> 'RESOLVED' AND "level" = 1 AND "lastNotifiedAt" > "createdAt";

WITH "recorded" AS (
    SELECT i."id", CASE WHEN s."value" LIKE '{%}' THEN s."value"::jsonb ->> 'openedAt' END AS "openedAt"
    FROM "alert_incidents" i
    JOIN "settings" s ON s."key" = 'alerts.intent.' || encode(sha256(convert_to(i."ruleId", 'UTF8')), 'hex') || '.' || i."id"
    WHERE i."status" <> 'RESOLVED' AND i."level" > 1
)
UPDATE "alert_incidents" i
SET "createdAt" = r."openedAt"::timestamptz AT TIME ZONE 'UTC'
FROM "recorded" r
WHERE i."id" = r."id"
  AND r."openedAt" IS NOT NULL
  AND (r."openedAt"::timestamptz AT TIME ZONE 'UTC') > i."createdAt";
