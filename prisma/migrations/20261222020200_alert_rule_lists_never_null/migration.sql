-- An alert rule's server and channel lists have been nullable since the first release, while every writer (rule
-- form, starter rules, configuration import) stores a list and the hub read NULL as the empty list: every server,
-- no channel. Rules that still hold NULL get that empty list, and both columns default to it and refuse NULL, like
-- the rule's other lists. Rerunning changes nothing.
UPDATE "alert_rules" SET "serverIds" = ARRAY[]::TEXT[] WHERE "serverIds" IS NULL;
UPDATE "alert_rules" SET "notifyChannels" = ARRAY[]::TEXT[] WHERE "notifyChannels" IS NULL;

ALTER TABLE "alert_rules"
  ALTER COLUMN "serverIds" SET DEFAULT ARRAY[]::TEXT[],
  ALTER COLUMN "serverIds" SET NOT NULL,
  ALTER COLUMN "notifyChannels" SET DEFAULT ARRAY[]::TEXT[],
  ALTER COLUMN "notifyChannels" SET NOT NULL;
