-- Typed tables for operational state that lived in "settings" under private key prefixes.
-- Additive only: the old rows stay in place, so a rolled-back release still finds them, and the
-- application ignores and removes them as it touches each record.

-- CreateTable
CREATE TABLE "agent_install_slots" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_install_slots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_file_write_fences" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "shareId" TEXT,
    "callId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_file_write_fences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "offsite_backup_pending_deletions" (
    "id" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "intentKey" TEXT NOT NULL,
    "backupRecordId" TEXT,
    "objectKey" TEXT NOT NULL,
    "versionId" TEXT,
    "sizeBytes" BIGINT,
    "etag" TEXT,
    "lastModified" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "offsite_backup_pending_deletions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "agent_install_slots_expiresAt_idx" ON "agent_install_slots"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "agent_install_slots_serverId_purpose_key" ON "agent_install_slots"("serverId", "purpose");

-- CreateIndex
CREATE INDEX "agent_file_write_fences_serverId_shareId_idx" ON "agent_file_write_fences"("serverId", "shareId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_file_write_fences_serverId_callId_key" ON "agent_file_write_fences"("serverId", "callId");

-- CreateIndex
CREATE UNIQUE INDEX "offsite_backup_pending_deletions_intentKey_key" ON "offsite_backup_pending_deletions"("intentKey");

-- CreateIndex
CREATE INDEX "offsite_backup_pending_deletions_destination_versionId_idx" ON "offsite_backup_pending_deletions"("destination", "versionId");

-- AddForeignKey
ALTER TABLE "agent_install_slots" ADD CONSTRAINT "agent_install_slots_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_file_write_fences" ADD CONSTRAINT "agent_file_write_fences_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: an unexpired unified handover proof ("<expires ms>.<hmac>.unified") of an existing server.
-- Script-install proofs live for under two minutes inside the process that staged them and are not copied.
INSERT INTO "agent_install_slots" ("id", "serverId", "purpose", "payload", "expiresAt", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, s."id", 'unified', jsonb_build_object('proof', slot."proof"), slot."expiresAt", slot."updatedAt", slot."updatedAt"
FROM (
    SELECT substring(st."key" FROM 15) AS "serverId", split_part(st."value", '.', 2) AS "proof", st."updatedAt",
        CASE WHEN st."value" ~ '^[0-9]{1,15}\.[a-f0-9]{64}\.unified$'
            THEN to_timestamp(split_part(st."value", '.', 1)::bigint / 1000.0) AT TIME ZONE 'UTC' END AS "expiresAt"
    FROM "settings" st
    WHERE st."key" LIKE 'agent.install.%'
) AS slot
JOIN "servers" s ON s."id" = slot."serverId"
WHERE slot."expiresAt" > (now() AT TIME ZONE 'UTC')
ON CONFLICT ("serverId", "purpose") DO NOTHING;

-- Backfill: every write fence ("file-agent-write:<server>:<call>") of an existing server. The owner is either
-- "share:<share>:<token hash>" or, from older releases, the bare token hash.
INSERT INTO "agent_file_write_fences" ("id", "serverId", "shareId", "callId", "tokenHash", "createdAt")
SELECT gen_random_uuid()::text, s."id", fence."shareId", fence."callId", fence."tokenHash", fence."updatedAt"
FROM (
    SELECT split_part(st."key", ':', 2) AS "serverId", split_part(st."key", ':', 3) AS "callId", st."updatedAt",
        CASE WHEN st."value" LIKE 'share:%' THEN NULLIF(split_part(st."value", ':', 2), '') END AS "shareId",
        CASE WHEN st."value" LIKE 'share:%' THEN split_part(st."value", ':', 3) ELSE st."value" END AS "tokenHash"
    FROM "settings" st
    WHERE st."key" LIKE 'file-agent-write:%'
) AS fence
JOIN "servers" s ON s."id" = fence."serverId"
WHERE fence."callId" <> '' AND fence."tokenHash" <> ''
ON CONFLICT ("serverId", "callId") DO NOTHING;

-- Backfill: pending unversioned offsite deletions ("backup-prune.pending.<destination>.<key digest>") whose
-- marker records the object identity. The pattern admits only the exact JSON the hub wrote, so the cast cannot
-- fail; markers holding just a key could never authorize a retry and are not copied.
INSERT INTO "offsite_backup_pending_deletions" ("id", "destination", "intentKey", "objectKey", "sizeBytes", "etag", "lastModified", "createdAt")
SELECT gen_random_uuid()::text, marker."destination", marker."intentKey", marker."identity"->>'key',
    (marker."identity"->>'size')::bigint, marker."identity"->>'etag',
    to_timestamp((marker."identity"->>'modified')::bigint / 1000.0) AT TIME ZONE 'UTC', marker."updatedAt"
FROM (
    SELECT substring(st."key" FROM 22 FOR 64) AS "destination", substring(st."key" FROM 22) AS "intentKey",
        substring(st."key" FROM 87) AS "keyDigest", st."updatedAt",
        CASE WHEN st."value" ~ '^\{"key":"(?:[^"\\]|\\.)*","size":[0-9]{1,18},"etag":"(?:[^"\\]|\\.)*","modified":[0-9]{1,15}\}$'
            THEN st."value"::jsonb END AS "identity"
    FROM "settings" st
    WHERE st."key" ~ '^backup-prune\.pending\.[a-f0-9]{64}\.[a-f0-9]{64}$'
) AS marker
WHERE marker."identity" IS NOT NULL
    AND marker."keyDigest" = encode(sha256(convert_to(marker."identity"->>'key', 'UTF8')), 'hex')
ON CONFLICT ("intentKey") DO NOTHING;
