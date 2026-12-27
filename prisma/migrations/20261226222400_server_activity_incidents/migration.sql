-- Server history seeks the newest incidents for a single server across all states.
CREATE INDEX IF NOT EXISTS "alert_incidents_serverId_createdAt_id_idx"
ON "alert_incidents" ("serverId", "createdAt" DESC, "id" DESC);
