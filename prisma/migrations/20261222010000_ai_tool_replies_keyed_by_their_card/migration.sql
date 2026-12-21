-- Tool replies of AI cards written by releases before 2026-11-21 were stored under an id of their own, the card named
-- only in their JSON envelope ({"actionId": ...}), and several could share a provider call id. The hub binds a reply to
-- its card by the reply's id alone, as it has stored every reply since, so each such reply is re-keyed here wherever
-- that keeps exactly what the conversation showed, and to whom: the first reply naming a card of its conversation under
-- the card's call id takes the card's id in place, and further identical copies of it within the same turn go. A reply
-- that stays under its own id is withheld from then on, as every reply no card binds already is: one naming a card of
-- another conversation or call, a card that has a reply under its id, copies that differ or lie in later turns (a
-- provider that reused call ids across turns), and knowledge searches (such a reply holds no hits, so the history
-- withheld it either way). A text jsonb refuses (such as one holding \u0000) is left alone. Rerunning changes nothing.
CREATE OR REPLACE FUNCTION pg_temp.jsonb_or_null(stored text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN stored::jsonb; EXCEPTION WHEN others THEN RETURN NULL; END $$;

WITH envelopes AS (
    SELECT m."id", m."conversationId", m."toolCallId", m."createdAt", m."content",
        CASE WHEN jsonb_typeof(parsed."json") = 'object' AND jsonb_typeof(parsed."json" -> 'actionId') = 'string'
            THEN parsed."json" ->> 'actionId' END AS "actionId"
    FROM "ai_messages" AS m
    CROSS JOIN LATERAL (SELECT pg_temp.jsonb_or_null(m."content") AS "json") AS parsed
    WHERE m."role" = 'tool' AND m."content" LIKE '%"actionId"%'
        AND NOT EXISTS (SELECT 1 FROM "ai_hosted_actions" AS own WHERE own."id" = m."id")
), linked AS (
    SELECT e."id", e."conversationId", e."createdAt", e."content", a."id" AS "actionId"
    FROM envelopes AS e
    JOIN "ai_hosted_actions" AS a ON a."id" = e."actionId" AND a."conversationId" = e."conversationId"
        AND a."toolCallId" IS NOT DISTINCT FROM e."toolCallId" AND a."actionType" <> 'search_knowledge'
    WHERE NOT EXISTS (SELECT 1 FROM "ai_messages" AS keyed WHERE keyed."id" = a."id")
), groups AS (
    SELECT linked."actionId", min(linked."conversationId") AS "conversationId", count(DISTINCT linked."content") AS "contents",
        (array_agg(linked."id" ORDER BY linked."createdAt", linked."id"))[1] AS "firstId",
        (array_agg(linked."createdAt" ORDER BY linked."createdAt", linked."id"))[1] AS "firstAt",
        (array_agg(linked."id" ORDER BY linked."createdAt" DESC, linked."id" DESC))[1] AS "lastId",
        (array_agg(linked."createdAt" ORDER BY linked."createdAt" DESC, linked."id" DESC))[1] AS "lastAt"
    FROM linked
    GROUP BY linked."actionId"
), copies AS (
    SELECT linked."id"
    FROM linked
    JOIN groups AS g ON g."actionId" = linked."actionId"
    WHERE linked."id" <> g."firstId" AND g."contents" = 1
        AND NOT EXISTS (
            SELECT 1 FROM "ai_messages" AS u
            WHERE u."conversationId" = g."conversationId" AND u."role" = 'user'
                AND (u."createdAt", u."id") > (g."firstAt", g."firstId") AND (u."createdAt", u."id") < (g."lastAt", g."lastId")
        )
), removed AS (
    DELETE FROM "ai_messages" AS m USING copies WHERE m."id" = copies."id" RETURNING m."id"
)
UPDATE "ai_messages" AS m
SET "id" = g."actionId"
FROM groups AS g
WHERE m."id" = g."firstId";

DROP FUNCTION pg_temp.jsonb_or_null(text);
