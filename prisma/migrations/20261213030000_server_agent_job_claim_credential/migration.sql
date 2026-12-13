-- The credential that claimed an Agent job is the only one its receipt can come over.
ALTER TABLE "server_agent_jobs"
  ADD COLUMN "claimTokenHash" TEXT,
  ADD COLUMN "outcomeResolvedAt" TIMESTAMP(3);

-- SSH edits reset connection evidence independently of Agent credentials. Keep every
-- outstanding claim unless the switch explicitly retired it or the credential is gone.
UPDATE "server_agent_jobs" AS j
SET "claimTokenHash" = s."agentTokenHash"
FROM "servers" AS s
WHERE s.id = j."serverId"
  AND j."claimTokenHash" IS NULL
  AND j."outcomeResolvedAt" IS NULL
  AND j."completedAt" IS NULL
  AND j.status IN ('CLAIMED', 'CANCELLED')
  AND s."managementMode" = 'AGENT'
  AND s."agentTokenHash" IS NOT NULL
  AND j.stderr IS DISTINCT FROM 'Management mode changed after dispatch; remote outcome unknown';

-- A retired claim with no historical digest must never be attributed to a future credential.
UPDATE "server_agent_jobs"
SET "outcomeResolvedAt" = "updatedAt"
WHERE status IN ('CLAIMED', 'CANCELLED') AND "completedAt" IS NULL AND "claimTokenHash" IS NULL;

-- compat(remove by 2027-06-30): a rolled-back hub can still write claims without a digest.
-- Bind those jobs to the outgoing credential while the switch holds the server lock.
CREATE FUNCTION vch_bind_retiring_agent_claims() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE server_agent_jobs
  SET "claimTokenHash" = OLD."agentTokenHash"
  WHERE "serverId" = OLD.id AND status IN ('CLAIMED', 'CANCELLED')
    AND "completedAt" IS NULL AND "outcomeResolvedAt" IS NULL AND "claimTokenHash" IS NULL;
  RETURN NULL;
END $$;

CREATE TRIGGER bind_retiring_agent_claims AFTER UPDATE OF "agentTokenHash", "managementMode" ON servers
FOR EACH ROW WHEN (OLD."agentTokenHash" IS NOT NULL AND
  (NEW."agentTokenHash" IS DISTINCT FROM OLD."agentTokenHash" OR NEW."managementMode" <> 'AGENT'))
EXECUTE FUNCTION vch_bind_retiring_agent_claims();
