-- Astra audit: persist reviewed endpoint fingerprints and definition revision on scheduled_tasks.

ALTER TABLE "scheduled_tasks" ADD COLUMN IF NOT EXISTS "expectedEndpointFingerprints" JSONB;
ALTER TABLE "scheduled_tasks" ADD COLUMN IF NOT EXISTS "definitionVersion" INTEGER NOT NULL DEFAULT 1;
