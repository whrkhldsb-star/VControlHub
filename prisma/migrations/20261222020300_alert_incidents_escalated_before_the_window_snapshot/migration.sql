-- An escalated incident records the escalation window that triggered it (since 2026-10-14), and a notice re-sent to a
-- channel that missed the escalation quotes that window. Incidents escalated before then and still unresolved hold
-- none, and the re-sent notice quoted their rule's current window instead. They get exactly that window now (at least
-- one minute, as an escalation records it), so the re-sent notice reads the incident alone. Rerunning changes nothing.
UPDATE "alert_incidents" i
SET "escalationMinutes" = GREATEST(1, r."escalationMinutes")
FROM "alert_rules" r
WHERE r.id = i."ruleId"
  AND i.level > 1
  AND i.status <> 'RESOLVED'
  AND i."escalationMinutes" IS NULL;
