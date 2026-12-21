-- Alert rules keep one match start per server in "matchState" (src/lib/health/alert-match-state.ts), and
-- "lastMatchedAt" only mirrors the latest of them: no server matching, no stamp. A rule that a release before
-- per-server match state (2026-07-17) stamped, and that no evaluation has written since (disabled, or none of its
-- servers reported a value), still holds that single rule-wide stamp with no per-server state. It says nothing about
-- which server matched or whether any still does, so it goes: such a rule waits out its duration again for each
-- server that crosses the threshold, and an incident that is open is still refreshed or resolved by its own
-- fingerprint. Running this again changes nothing.
UPDATE "alert_rules"
SET "lastMatchedAt" = NULL
WHERE "lastMatchedAt" IS NOT NULL
  AND ("matchState" IS NULL OR jsonb_typeof("matchState") <> 'object' OR "matchState" = '{}'::jsonb);
