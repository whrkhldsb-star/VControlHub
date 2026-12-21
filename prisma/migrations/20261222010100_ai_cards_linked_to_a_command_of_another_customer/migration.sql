-- AI cards that named their command only in their result ({"commandRequestId": ...}), from before the link column
-- (2026-11-27). 20261221010300 linked every card whose command names it in its key within the card's customer. The cards
-- left are linked here where their command still exists in another customer (a card proposed before cards recorded
-- their customer): every reader that shows a card to the command's reviewers (the audit evidence chain, the config
-- review) or projects the command's outcome onto the card matches within one customer, so the link changes only what
-- the card's own page reads, the id the result already showed. A card whose command is gone, or whose command in its own
-- customer does not name it, stays unlinked, and shows as a card whose command is gone always has: linking it would show
-- the card to that command's reviewers. Rerunning changes nothing.
CREATE OR REPLACE FUNCTION pg_temp.jsonb_or_null(stored text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN stored::jsonb; EXCEPTION WHEN others THEN RETURN NULL; END $$;

UPDATE "ai_hosted_actions" AS a
SET "commandRequestId" = c."id"
FROM (
    SELECT h."id",
        CASE WHEN jsonb_typeof(r."json") = 'object' AND jsonb_typeof(r."json" -> 'commandRequestId') = 'string'
            THEN r."json" ->> 'commandRequestId' END AS "commandRequestId"
    FROM "ai_hosted_actions" AS h
    CROSS JOIN LATERAL (SELECT pg_temp.jsonb_or_null(h."result") AS "json") AS r
    WHERE h."commandRequestId" IS NULL AND h."result" LIKE '%"commandRequestId"%'
) AS receipt
JOIN "command_requests" AS c ON c."id" = receipt."commandRequestId"
WHERE a."id" = receipt."id" AND a."commandRequestId" IS NULL AND c."teamId" IS DISTINCT FROM a."teamId";

DROP FUNCTION pg_temp.jsonb_or_null(text);
