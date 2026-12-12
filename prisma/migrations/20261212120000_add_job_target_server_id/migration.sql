ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "targetServerId" TEXT;

CREATE INDEX IF NOT EXISTS "jobs_targetServerId_idx" ON "jobs" ("targetServerId");

ALTER TABLE "jobs" ADD CONSTRAINT "jobs_targetServerId_fkey"
  FOREIGN KEY ("targetServerId") REFERENCES "servers"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

UPDATE "jobs" AS j
SET "targetServerId" = s."id"
FROM "servers" AS s
WHERE j."targetServerId" IS NULL
  AND j."payload"->>'serverId' = s."id";
