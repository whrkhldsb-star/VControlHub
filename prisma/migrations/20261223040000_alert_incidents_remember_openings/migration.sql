-- When an incident opened within the last day, and whether this opening pushes outside the site: an alert that keeps
-- coming back stops reaching mail, Telegram, WeChat and QQ after a few openings. Existing rows start with none counted.
ALTER TABLE "alert_incidents" ADD COLUMN "recentOpenings" TIMESTAMP(3)[] NOT NULL DEFAULT ARRAY[]::TIMESTAMP(3)[],
  ADD COLUMN "pushesHeld" BOOLEAN NOT NULL DEFAULT false;
