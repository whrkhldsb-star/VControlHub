-- Inbound ITSM receipts (src/lib/itsm/inbound-delivery.ts) are keyed by the sender's event id, except that an id
-- starting with "sha256:" is keyed by its own SHA-256 digest (src/lib/itsm/adapters.ts keeps that prefix for digests).
-- Releases before 2026-11-21 stored every id of up to 256 characters as sent, so a resend of such an event would no
-- longer find its receipt and would be applied a second time. This moves those receipts to the digest key.
--
-- Only an id whose digest is certain moves: shorter than 256 characters (one of exactly 256 may be the cut prefix of
-- a longer id, whose digest can no longer be computed), printable ASCII (JavaScript and PostgreSQL then count the
-- same length and hash the same bytes), and not already shaped like a digest (a moved receipt, or the receipt of a
-- long id, stays where it is, so running this again changes nothing). A receipt whose digest key is already taken on
-- its connection stays as it is: the receipt under the digest is the one a resend finds.
UPDATE "itsm_events" e
SET "externalId" = 'sha256:' || encode(sha256(convert_to(e."externalId", 'UTF8')), 'hex')
WHERE e."direction" = 'inbound'
  AND e."connectionId" IS NOT NULL
  AND e."externalId" LIKE 'sha256:%'
  AND e."externalId" !~ '^sha256:[0-9a-f]{64}$'
  AND e."externalId" ~ '^[ -~]+$'
  AND length(e."externalId") < 256
  AND NOT EXISTS (
    SELECT 1 FROM "itsm_events" d
    WHERE d."connectionId" = e."connectionId"
      AND d."externalId" = 'sha256:' || encode(sha256(convert_to(e."externalId", 'UTF8')), 'hex')
  );
