-- File write fences that releases before shares were recorded named only the token of the pairing that claimed the
-- write, and 20261221010000 moved them from settings rows into this table without a share. The hub matched such a
-- fence to its server's share holding that token; each now records that share. A fence whose token no share holds
-- keeps none: its share is gone, and it waits for the orphaned-write recovery as before. Rerunning changes nothing.
UPDATE "agent_file_write_fences" AS f
SET "shareId" = sh."id"
FROM "agent_file_shares" AS sh
WHERE f."shareId" IS NULL AND sh."serverId" = f."serverId" AND sh."tokenHash" = f."tokenHash";
