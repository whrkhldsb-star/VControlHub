-- Who won a command request's cancellation, committed with the status by the call that won its compare-and-swap.
CREATE TYPE "CommandCancellationSource" AS ENUM ('OPERATOR', 'TIMEOUT');

ALTER TABLE "command_requests" ADD COLUMN "cancellationSource" "CommandCancellationSource";

-- A playbook step's timeout was recognised by the journal line its winning cancellation wrote after the commit.
-- Carry that exact line over, so the reader needs only the column. A cancellation whose line was never written,
-- or one by a person, stays unknown and is not retried automatically, as before.
UPDATE "command_requests" AS r
SET "cancellationSource" = 'TIMEOUT'
WHERE r."cancellationSource" IS NULL
  AND EXISTS (
    SELECT 1 FROM "execution_logs" AS l
    WHERE l."commandRequestId" = r."id"
      AND l."serverId" IS NULL
      AND starts_with(l."summary", 'Command cancellation requested by system:playbook-timeout;')
  );
