CREATE INDEX "alert_incidents_status_level_createdAt_id_idx" ON "alert_incidents" ("status", "level" DESC, "createdAt" DESC, "id");
DROP INDEX "alert_incidents_status_level_createdAt_idx";
