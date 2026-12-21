-- Direct downloads still RUNNING that a launcher from before the private launch directory started: it kept the
-- download's exit and inode receipts in the host's shared /tmp, which the hub no longer reads. Every launch since
-- records receipt version 2 when it claims the task, so only such a task lacks one. Probed without those receipts,
-- a finished transfer would read as failed or unknown, so it fails here, saying why, in the platform's default
-- language as the worker words stored errors. Rerunning changes nothing.
UPDATE "download_tasks"
SET "status" = 'FAILED',
    "errorMessage" = CASE WHEN EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'platform.defaultLocale' AND "value" = 'en')
        THEN 'Started before the upgrade, so its outcome can no longer be confirmed; download it again'
        ELSE '下载在升级前启动，已无法确认结果，请重新下载' END,
    "updatedAt" = (now() AT TIME ZONE 'UTC')
WHERE "status" = 'RUNNING' AND "aria2Gid" IS NULL AND "relayMode" = false AND "agentStorageNodeId" IS NULL
    AND NOT COALESCE(
        jsonb_typeof("transferManifest") = 'object'
        AND jsonb_typeof("transferManifest"->'directEndpoint') = 'string'
        AND ("transferManifest"->'receiptVersion') IS NOT NULL
        AND "transferManifest"->'receiptVersion' <> '1'::jsonb,
    false);
