-- A Windows server reaches its OpenSSH endpoint through its bound SFTP drive. Profiles saved before 2026-11-22 kept
-- the host-key pin verified there only on the drive; a profile has recorded it on the server too since. The pin is
-- copied to the server where the drive is bound to the server's own host, so the terminal reads it from the server
-- like any profile saved since. The drive's storage, which recognises a Windows OpenSSH drive by the server's pin,
-- then treats it as such, as it does every Windows drive saved since. A drive pointing at another host is left
-- alone: its pin names another machine. Rerunning changes nothing.
UPDATE "servers" AS s
SET "hostKeySha256" = n."hostKeySha256"
FROM "StorageNode" AS n
WHERE n."serverId" = s."id" AND n."driver" = 'SFTP' AND s."operatingSystem" = 'WINDOWS'
    AND s."hostKeySha256" IS NULL AND n."hostKeySha256" IS NOT NULL
    AND (n."host" IS NULL OR lower(n."host") = lower(s."host"));
