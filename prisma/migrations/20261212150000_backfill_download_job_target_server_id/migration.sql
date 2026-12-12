-- A retry replaces download_tasks."jobId", but every attempt retains its task ID.
UPDATE "jobs" AS j
SET "targetServerId" = dt."serverId"
FROM "download_tasks" AS dt
JOIN "servers" AS s ON s."id" = dt."serverId"
WHERE j."type" = 'download.execute'
  AND j."targetServerId" IS NULL
  AND j."payload"->>'taskId' = dt."id"
  AND dt."teamId" IS NOT DISTINCT FROM j."teamId";
