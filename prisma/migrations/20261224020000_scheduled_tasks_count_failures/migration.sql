-- How many times in a row a scheduled task could not do its work. Adding a column with a constant default changes no row;
-- a release that does not know it leaves it as it is.
ALTER TABLE "scheduled_tasks" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;
