-- AI cards rejected by releases before 2026-12-01 recorded no completion time, and their reply was left to the
-- maintenance sweep, which completed such a card and wrote the rejection as its tool reply under the card's id. The hub
-- now completes a rejection in the claim that rejects it and the sweep no longer looks for such cards, so each one is
-- completed here as the sweep did it: the reply updated in place, or added at the end of the conversation when the card
-- had none. A card the page proposed has no tool call and no reply. Rerunning changes nothing.
WITH settled AS (
    UPDATE "ai_hosted_actions"
    SET "completedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "status" = 'REJECTED' AND "completedAt" IS NULL
    RETURNING "id", "conversationId", "toolCallId", "errorMessage"
)
INSERT INTO "ai_messages" ("id", "conversationId", "role", "content", "toolCallId", "createdAt")
SELECT settled."id", settled."conversationId", 'tool',
    '{"actionId":' || to_json(settled."id")::text || ',"success":false,"status":"REJECTED","error":'
        || COALESCE(to_json(settled."errorMessage")::text, 'null') || '}',
    settled."toolCallId", (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
FROM settled
WHERE settled."toolCallId" IS NOT NULL
ON CONFLICT ("id") DO UPDATE SET "content" = EXCLUDED."content";
