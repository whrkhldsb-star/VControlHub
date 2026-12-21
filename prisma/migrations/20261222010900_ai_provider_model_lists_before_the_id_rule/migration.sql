-- Provider model lists saved by releases before 2026-11-22 can hold entries the current id rule rejects (not a string,
-- blank or longer than 256 UTF-16 code units once trimmed), an id twice, or more than 10,000 ids, and a stored list may
-- not be a JSON array at all. The hub skipped such entries each time it read a list; it now reads a stored list as it
-- is, so each list stores what that reading gave: its valid ids, trimmed, each once, in their order, at most 10,000.
-- A text that is not a JSON array stores no ids (jsonb refuses a little that JSON allows, such as \u0000: such a list
-- loses its ids too, and the next save or model discovery writes a valid one). Rerunning changes nothing.
CREATE OR REPLACE FUNCTION pg_temp.jsonb_or_null(stored text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN stored::jsonb; EXCEPTION WHEN others THEN RETURN NULL; END $$;

WITH parsed AS (
    SELECT p."id", pg_temp.jsonb_or_null(p."availableModels") AS "list"
    FROM "ai_providers" AS p
), entries AS (
    SELECT parsed."id", e."ordinality",
        btrim(e."value" #>> '{}', E' \t\n\r\u000B\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF') AS "model"
    FROM parsed
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(parsed."list") = 'array' THEN parsed."list" ELSE '[]'::jsonb END)
        WITH ORDINALITY AS e("value", "ordinality")
    WHERE jsonb_typeof(e."value") = 'string'
), valid AS (
    -- A character beyond U+FFFF counts twice, as JavaScript counts a string's length.
    SELECT DISTINCT ON (entries."id", entries."model") entries."id", entries."model", entries."ordinality"
    FROM entries
    WHERE entries."model" <> ''
        AND char_length(entries."model") + char_length(regexp_replace(entries."model", '[\u0001-\uFFFF]', '', 'g')) <= 256
    ORDER BY entries."id", entries."model", entries."ordinality"
), kept AS (
    SELECT valid."id", valid."model", valid."ordinality",
        row_number() OVER (PARTITION BY valid."id" ORDER BY valid."ordinality") AS "position"
    FROM valid
), lists AS (
    SELECT parsed."id", parsed."list",
        COALESCE((SELECT '[' || string_agg(to_json(kept."model")::text, ',' ORDER BY kept."ordinality") || ']'
            FROM kept WHERE kept."id" = parsed."id" AND kept."position" <= 10000), '[]') AS "models"
    FROM parsed
)
UPDATE "ai_providers" AS p
SET "availableModels" = lists."models"
FROM lists
WHERE p."id" = lists."id" AND lists."list" IS DISTINCT FROM lists."models"::jsonb;

DROP FUNCTION pg_temp.jsonb_or_null(text);
