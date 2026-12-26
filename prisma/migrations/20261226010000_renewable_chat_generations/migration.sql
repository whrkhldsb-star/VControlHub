-- A process that restarts can only reclaim expired generations. Existing
-- tokens keep their original lifetime until their writer finishes.
ALTER TABLE "ai_messages" ADD COLUMN IF NOT EXISTS "generationExpiresAt" TIMESTAMP(3);
