-- Budget alert receipts (src/lib/cost/budget-deliveries.ts) that releases before the ledger recorded only as
-- inbox notices. Every installation path applies the migrations, so the receipts are adopted once, here, and
-- before users can delete those notices. Only notices sent after the budget last changed count: an edit of
-- what the budget alerts on clears the period's receipts, and the notices of the condition it replaced must
-- not restore them. Rerunning adds nothing: an existing receipt stays as it is.

-- Every budget period starts on the first of a month.
INSERT INTO "cost_budget_alert_deliveries" ("budget_id", "period_start", "user_id")
SELECT b.id, link.parts[2]::date, n."userId"
FROM "notifications" n
CROSS JOIN LATERAL regexp_matches(n."actionUrl",
    '^/cost-summary[?]budget=([^&]+)&periodStart=((?!0000)[0-9]{4}-(?:0[1-9]|1[0-2])-01)$') AS link(parts)
JOIN "cost_budgets" b ON b.id = link.parts[1] AND b."teamId" IS NOT DISTINCT FROM n."teamId"
WHERE n.type = 'system' AND (n."messageCode" = 'costBudgetAlert' OR n."messageCode" IS NULL)
    AND n."createdAt" > b."updatedAt"
ON CONFLICT DO NOTHING;

-- The over-limit notices, filed under the second of the month like their receipts.
INSERT INTO "cost_budget_alert_deliveries" ("budget_id", "period_start", "user_id")
SELECT b.id, link.parts[2]::date + 1, n."userId"
FROM "notifications" n
CROSS JOIN LATERAL regexp_matches(n."actionUrl",
    '^/cost-summary[?]budget=([^&]+)&periodStart=((?!0000)[0-9]{4}-(?:0[1-9]|1[0-2])-01)&stage=exhausted$') AS link(parts)
JOIN "cost_budgets" b ON b.id = link.parts[1] AND b."teamId" IS NOT DISTINCT FROM n."teamId"
WHERE n.type = 'system' AND n."messageCode" = 'costBudgetExhausted'
    AND n."createdAt" > b."updatedAt"
ON CONFLICT DO NOTHING;
