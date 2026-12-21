-- Playbook workers before 2026-11-22 stored a webhook's request address, with its query string, in the failed run's
-- error and in the audit entry of the failure, and wrote step names unfiltered as heartbeat and progress text, which
-- anyone who may see the job reads. Workers since record a fixed text in their place; these are the same
-- replacements for what older workers left (the hub used to repeat them at every worker start). Rerunning changes
-- nothing.
UPDATE "audit_logs" SET "detail" = jsonb_set("detail", '{failedError}', to_jsonb('Webhook delivery failed'::text))
WHERE "action" = 'playbook.run.failed' AND "detail" ->> 'failedError' ~* 'https?://';

UPDATE "job_events" AS e SET "message" = 'Playbook step progress'
FROM "jobs" AS j
WHERE e."jobId" = j."id" AND j."type" = 'playbook.run' AND e."type" = 'heartbeat' AND e."message" ~* 'https?://';

UPDATE "jobs" SET "progress" = 'Playbook step progress'
WHERE "type" = 'playbook.run' AND "progress" ~* 'https?://';

UPDATE "playbook_runs" SET "errorMessage" = 'Webhook delivery failed'
WHERE "status" = 'failed' AND "errorMessage" ~* 'webhook.*https?://';
