-- Installs that ended before the trigger "forget_job_secrets" existed kept their template and notice. Their known secrets had
-- been blanked by name; a command or a variable with a name of its own had not. Writing the row again lets the trigger
-- forget them as it does for every install that ends now.
UPDATE "jobs" SET "payload" = "payload"
WHERE "type" = 'quick_service.lifecycle' AND "status" IN ('COMPLETED', 'FAILED', 'CANCELLED')
  AND "payload" ?| ARRAY['template', 'installNoticeCredentials', 'installNoticeNotes', 'secrets'];
