-- The previous release must still find its data after a rollback. A generation belongs to the
-- web process that started it and ends with that process, so its lease must not be carried over.
ALTER TABLE "ai_messages"
    ADD COLUMN IF NOT EXISTS "generationLease" TEXT,
    ADD COLUMN IF NOT EXISTS "attachments" JSONB,
    ADD COLUMN IF NOT EXISTS "disclosure" TEXT;

-- A claim looks for a lease in one conversation. At startup only outstanding leases need clearing.
CREATE INDEX IF NOT EXISTS "ai_messages_active_generation_idx"
    ON "ai_messages" ("conversationId") WHERE "generationLease" IS NOT NULL;

CREATE OR REPLACE FUNCTION pg_temp.jsonb_or_null(stored text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN stored::jsonb; EXCEPTION WHEN others THEN RETURN NULL; END $$;

WITH metadata AS MATERIALIZED (
    SELECT "id", pg_temp.jsonb_or_null("toolCalls") AS value
    FROM "ai_messages"
    WHERE "role" = 'user' AND "attachments" IS NULL AND "toolCalls" <> '[]'
)
UPDATE "ai_messages" AS m SET "attachments" = metadata.value
FROM metadata
WHERE m."id" = metadata."id" AND jsonb_typeof(metadata.value) = 'object';

DROP FUNCTION pg_temp.jsonb_or_null(text);

-- Keep the exact input to the disclosure decoder, including malformed envelopes and escapes
-- PostgreSQL jsonb cannot represent. An empty image list recorded no sources.
UPDATE "ai_messages" SET "disclosure" = "imageUrls"
WHERE "role" = 'assistant' AND "disclosure" IS NULL AND "imageUrls" <> '[]';
