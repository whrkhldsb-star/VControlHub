-- Operational state that releases before 20261213010000_typed_operational_state_tables kept as private "settings"
-- rows. That migration copied what the typed tables could use and left the rows in place; the hub has since kept
-- every new record in its typed table, read the rows only as a fallback and wrote fences to both stores. Upgrades
-- stop every hub process before migrating, so no older writer remains: copy what the hub could still use from a
-- row, the way the hub read it, and remove the rows. Rerunning copies and removes nothing.

-- Agent install slots ("agent.install.<server>"): the hub read the row only for a server without a typed slot,
-- and only an unexpired unified handover proof ("<expires ms>.<hmac>.unified") could still verify. A script
-- install's row was signed over its raw token, which no hub verifies any more, and expired within two minutes.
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
    AND NOT EXISTS (SELECT 1 FROM "agent_install_slots" typed WHERE typed."serverId" = s."id")
ON CONFLICT ("serverId", "purpose") DO NOTHING;

DELETE FROM "settings" WHERE "key" LIKE 'agent.install.%';

-- File write fences ("file-agent-write:<server>:<call>"), owned by "share:<share>:<token hash>" or, from older
-- releases, the bare token hash. The hub counted a row and its typed twin as one unresolved write; a fence of a
-- deleted server fences nothing.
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

DELETE FROM "settings" WHERE "key" LIKE 'file-agent-write:%';

-- Pending offsite deletions ("backup-prune.pending.<destination>.<key digest>"): the hub dropped these rows at the
-- next prune of their destination and listed the object again. Rows of a destination no longer pruned go too.
DELETE FROM "settings" WHERE "key" LIKE 'backup-prune.pending.%';
