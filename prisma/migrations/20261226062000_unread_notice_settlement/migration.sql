-- Settlement is per incident or request across recipients. Its lookup has no leading user or team.
CREATE INDEX IF NOT EXISTS "notifications_unread_settlement_idx" ON "notifications" ("type")
WHERE NOT "isRead" AND "type" IN ('command_pending', 'command_approved', 'server_alert', 'command_completed', 'alert_resolved');
