-- Servers an alert rule leaves out: a machine that is meant to be busy need not be reported by the rule for all the others.
ALTER TABLE "alert_rules" ADD COLUMN "excludedServerIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
