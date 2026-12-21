-- An alert rule keeps one match start per server in "matchState". "lastMatchedAt" only mirrored the latest of them
-- (20261221030100 cleared the stamps that no per-server state backed), and no evaluation, page, API or export read
-- it, so the column and its writes go. A configuration package of an earlier release that names it still imports:
-- the import ignores fields it does not know.
ALTER TABLE "alert_rules" DROP COLUMN "lastMatchedAt";
