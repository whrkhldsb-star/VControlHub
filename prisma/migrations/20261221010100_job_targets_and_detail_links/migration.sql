-- Jobs and job details that releases before the target and link columns described only in a job's payload. The
-- hub resolved them from the payload at read time; it now reads the columns alone. Upgrades stop every hub process
-- before migrating, and current writers fill the columns in the transaction that enqueues the job, so after this no
-- row needs the payload. Raw updates leave updatedAt alone: it fences retries and pauses. Rerunning changes nothing.

-- Targets: a job naming an existing server in its payload. A job whose server was deleted keeps no target and stays
-- hidden from customer users.
UPDATE "jobs" AS j
SET "targetServerId" = s."id"
FROM "servers" AS s
WHERE j."targetServerId" IS NULL
    AND j."payload"->>'serverId' = s."id";

-- A remote Quick Service lifecycle job named its host by a trimmed serverId or, earlier, by its instance key. An
-- explicit null serverId or the hub instance key is work on the hub itself.
UPDATE "jobs" AS j
SET "targetServerId" = s."id"
FROM "servers" AS s
WHERE j."type" = 'quick_service.lifecycle'
    AND j."targetServerId" IS NULL
    AND s."id" = CASE
        WHEN j."payload"->'serverId' = 'null'::jsonb THEN NULL
        WHEN jsonb_typeof(j."payload"->'serverId') = 'string' AND btrim(j."payload"->>'serverId') <> '' THEN btrim(j."payload"->>'serverId')
        WHEN jsonb_typeof(j."payload"->'instanceKey') = 'string' AND btrim(j."payload"->>'instanceKey') NOT IN ('', 'hub-host')
            THEN btrim(j."payload"->>'instanceKey')
    END;

-- Every attempt of a download ran against its task's server, whichever customer each attempt was filed under.
UPDATE "jobs" AS j
SET "targetServerId" = dt."serverId"
FROM "download_tasks" AS dt
JOIN "servers" AS s ON s."id" = dt."serverId"
WHERE j."type" = 'download.execute'
    AND j."targetServerId" IS NULL
    AND j."payload"->>'taskId' = dt."id";

-- Links: each unlinked detail takes the executor the hub resolved from the payload, an attempt of the same type and
-- customer that names the detail and started after it. A detail retried by a release that did not link keeps its
-- active attempt, otherwise its newest one, as a current writer would have linked it.
UPDATE "download_tasks" AS d
SET "jobId" = pick."jobId"
FROM (
    SELECT DISTINCT ON (t."id") t."id", j."id" AS "jobId"
    FROM "download_tasks" AS t
    JOIN "jobs" AS j ON j."type" = 'download.execute' AND j."payload"->'taskId' = to_jsonb(t."id")
        AND j."teamId" IS NOT DISTINCT FROM t."teamId" AND j."createdAt" >= t."createdAt"
    WHERE t."jobId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "download_tasks" AS linked WHERE linked."jobId" = j."id")
    ORDER BY t."id", (j."status" IN ('PENDING', 'RUNNING')) DESC, j."createdAt" DESC, j."id" DESC
) AS pick
WHERE d."id" = pick."id" AND d."jobId" IS NULL;

UPDATE "backup_records" AS b
SET "jobId" = pick."jobId"
FROM (
    SELECT DISTINCT ON (r."id") r."id", j."id" AS "jobId"
    FROM "backup_records" AS r
    JOIN "jobs" AS j ON j."type" = 'backup.create' AND j."payload"->'backupId' = to_jsonb(r."id")
        AND j."teamId" IS NOT DISTINCT FROM r."teamId" AND j."createdAt" >= r."createdAt"
    WHERE r."jobId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "backup_records" AS linked WHERE linked."jobId" = j."id")
    ORDER BY r."id", (j."status" IN ('PENDING', 'RUNNING')) DESC, j."createdAt" DESC, j."id" DESC
) AS pick
WHERE b."id" = pick."id" AND b."jobId" IS NULL;

-- A VPS record has no customer of its own: the attempt belongs to its server's customer and targets that server.
UPDATE "vps_backup_records" AS v
SET "jobId" = pick."jobId"
FROM (
    SELECT DISTINCT ON (r."id") r."id", j."id" AS "jobId"
    FROM "vps_backup_records" AS r
    JOIN "servers" AS s ON s."id" = r."serverId"
    JOIN "jobs" AS j ON j."type" = 'vps-backup.create' AND j."payload"->'recordId' = to_jsonb(r."id")
        AND j."teamId" IS NOT DISTINCT FROM s."teamId" AND j."targetServerId" = r."serverId" AND j."createdAt" >= r."createdAt"
    WHERE r."jobId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "vps_backup_records" AS linked WHERE linked."jobId" = j."id")
    ORDER BY r."id", (j."status" IN ('PENDING', 'RUNNING')) DESC, j."createdAt" DESC, j."id" DESC
) AS pick
WHERE v."id" = pick."id" AND v."jobId" IS NULL;

-- Backup kinds: platform records an older writer stored with only the portable type string. A type the hub does
-- not recognize keeps no kind, as current writers store it.
UPDATE "backup_records"
SET "typeV2" = "type"::"BackupKind"
WHERE "typeV2" IS NULL AND "type" IN ('DATABASE', 'FILES', 'FULL');
