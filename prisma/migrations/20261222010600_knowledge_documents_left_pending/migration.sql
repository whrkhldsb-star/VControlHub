-- Releases before 2026-11-21 stored an upload in two commits, the document PENDING first and its index second; an
-- upload cut off between them left a document that retrieval never used, which the AI worker indexed at its next
-- start. The hub now stores a document and its index in one commit and indexes nothing at start, so each such
-- document is marked FAILED: the knowledge page asks for it to be deleted and uploaded again. Rerunning changes
-- nothing.
UPDATE "knowledge_documents"
SET "status" = 'FAILED', "errorMessage" = 'The upload was interrupted before it was indexed',
    "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
WHERE "status" = 'PENDING';
