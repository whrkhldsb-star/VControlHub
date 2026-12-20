-- Snippet ownership moves out of the id. Server-generated ids carried it as a prefix:
-- "sn-platform-<uuid>" for the platform and "sn-team-<sha256 hex of the customer id>-<uuid>" for a customer.
-- Ids are immutable, so the prefixes stay readable and this backfill can be repeated.
CREATE TYPE "SnippetScope" AS ENUM ('UNSCOPED', 'PLATFORM', 'CUSTOMER');

ALTER TABLE "snippets"
    ADD COLUMN "scope" "SnippetScope" NOT NULL DEFAULT 'UNSCOPED',
    ADD COLUMN "teamId" TEXT;

UPDATE "snippets" SET "scope" = 'PLATFORM' WHERE starts_with("id", 'sn-platform-');

-- A customer snippet whose customer row no longer exists keeps the scope and a null customer.
UPDATE "snippets" SET "scope" = 'CUSTOMER' WHERE starts_with("id", 'sn-team-');

UPDATE "snippets" AS s
SET "teamId" = t."id"
FROM "teams" AS t
WHERE s."scope" = 'CUSTOMER'
  AND substr(s."id", 9, 65) = encode(sha256(convert_to(t."id", 'UTF8')), 'hex') || '-';

CREATE INDEX "snippets_teamId_updatedAt_idx" ON "snippets"("teamId", "updatedAt");

-- Only a customer snippet names a customer.
ALTER TABLE "snippets" ADD CONSTRAINT "snippets_customer_scope_check" CHECK ("teamId" IS NULL OR "scope" = 'CUSTOMER');

ALTER TABLE "snippets" ADD CONSTRAINT "snippets_teamId_fkey"
    FOREIGN KEY ("teamId") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;
