-- Media rows that the library scan wrote before 2026-11-21 name their file by node and path only; the scan has linked
-- every row to its file entry since, and the library follows only that link. Each such row is linked to the file
-- entry at its node and path, as the scan would have. Where another media row already holds that link (a later scan
-- added it beside the old row), the old row's favorite and tags are merged into it. In both cases one row per file
-- remains, keeping what the person marked on either.
WITH paired AS (
    SELECT m."id", m."favorite", m."tags", m."createdAt", f."id" AS "entryId"
    FROM "media_items" AS m
    JOIN "file_entries" AS f ON f."storageNodeId" = m."storageNodeId" AND f."relativePath" = m."relativePath"
        AND f."entryType" = 'FILE'
    WHERE m."fileEntryId" IS NULL
), keeper AS (
    SELECT p."entryId",
        COALESCE(
            (SELECT l."id" FROM "media_items" AS l WHERE l."fileEntryId" = p."entryId"),
            (SELECT first."id" FROM paired AS first WHERE first."entryId" = p."entryId" ORDER BY first."createdAt", first."id" LIMIT 1)
        ) AS "id",
        bool_or(p."favorite") AS "favorite",
        array_agg(t.tag ORDER BY p."createdAt", p."id", t.position) FILTER (WHERE t.tag IS NOT NULL) AS "tags"
    FROM paired AS p
    LEFT JOIN LATERAL unnest(p."tags") WITH ORDINALITY AS t(tag, position) ON true
    GROUP BY p."entryId"
)
UPDATE "media_items" AS m
SET "fileEntryId" = k."entryId",
    "favorite" = m."favorite" OR k."favorite",
    "tags" = ARRAY(
        SELECT merged.tag FROM unnest(m."tags" || COALESCE(k."tags", ARRAY[]::text[])) WITH ORDINALITY AS merged(tag, position)
        GROUP BY merged.tag ORDER BY min(merged.position))
FROM keeper AS k
WHERE m."id" = k."id";

-- What is left without a link is a row merged above, or a row whose file entry is gone: the file was deleted for good,
-- renamed or moved since that scan. The library drops a linked row whose entry is gone, when it is opened and at the
-- next scan; the same holds for these. Rerunning changes nothing: every remaining row is linked.
DELETE FROM "media_items" WHERE "fileEntryId" IS NULL;
