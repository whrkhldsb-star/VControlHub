-- Releases before 2026-07-28 queued quick-service work under the type "quick-service.lifecycle"; the worker has run
-- only "quick_service.lifecycle" since, so such a row was never claimed afterwards. It takes the current type, so the
-- history pruning and the operation pages treat it like the rest. One still queued is cancelled, saying why: renamed
-- as it is, the worker would run a months-old install. As on every terminal quick-service transition, its install
-- secrets are redacted (the notice credentials, the initial password, and environment values whose names mark a
-- secret). Rerunning changes nothing.
UPDATE "jobs" AS j
SET "type" = 'quick_service.lifecycle',
    "status" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN 'CANCELLED'::"JobStatus" ELSE j."status" END,
    "cancelledAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN (now() AT TIME ZONE 'UTC') ELSE j."cancelledAt" END,
    "completedAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN (now() AT TIME ZONE 'UTC') ELSE j."completedAt" END,
    "errorMessage" = CASE WHEN j."status" IN ('PENDING', 'RUNNING')
        THEN 'Cancelled at the upgrade: queued under a job type no worker has run since 2026-07-28' ELSE j."errorMessage" END,
    "workerId" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN NULL ELSE j."workerId" END,
    "workerHeartbeatAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN NULL ELSE j."workerHeartbeatAt" END,
    "leaseExpiresAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN NULL ELSE j."leaseExpiresAt" END,
    "updatedAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN (now() AT TIME ZONE 'UTC') ELSE j."updatedAt" END,
    "payload" = CASE WHEN jsonb_typeof(j."payload") IS DISTINCT FROM 'object' THEN j."payload" ELSE
        (j."payload" - 'installNoticeCredentials')
        || CASE WHEN jsonb_typeof(j."payload" -> 'template') IS DISTINCT FROM 'object' THEN '{}'::jsonb ELSE jsonb_build_object('template',
            (j."payload" -> 'template')
            || CASE WHEN jsonb_typeof(j."payload" -> 'template' -> 'envJson') IS DISTINCT FROM 'object' THEN '{}'::jsonb ELSE jsonb_build_object('envJson', (
                SELECT COALESCE(jsonb_object_agg(e."key", CASE
                    WHEN e."key" !~* '^(PUID|PGID|UMASK|DB_HOSTNAME|PGSSLMODE|DOCKER_ENABLE_SECURITY)$'
                        AND e."key" ~* '(PASSWORD|PASSWD|(?<!BY)PASS|PWD|TOKEN|SECRET|KEY|CREDENTIALS?)$'
                    THEN to_jsonb('[redacted]'::text) ELSE e."value" END), '{}'::jsonb)
                FROM jsonb_each(j."payload" -> 'template' -> 'envJson') AS e)) END
            || CASE WHEN jsonb_typeof(j."payload" -> 'template' -> 'initialPassword') = 'string'
                THEN jsonb_build_object('initialPassword', '[redacted]') ELSE '{}'::jsonb END) END
    END
WHERE j."type" = 'quick-service.lifecycle';
