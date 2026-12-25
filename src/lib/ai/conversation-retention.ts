import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { UNTITLED_CONVERSATION_TITLES } from "./conversation-title";

const UNUSED_CONVERSATION_DAYS = 7;
const BATCH = 500;

/**
 * Starting a conversation stores it at once, so every start that led to no question left an empty entry in the list.
 * Those go after a week. One that was named, set up (instructions, pinned servers) or used is kept, and so is one
 * that gets its first message meanwhile: the row locks make that message wait, and the second look sees it.
 */
export async function removeUnusedConversations(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - UNUSED_CONVERSATION_DAYS * 86_400_000);
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT c.id FROM ai_conversations c
      WHERE c.title IN (${Prisma.join(UNTITLED_CONVERSATION_TITLES)}) AND c."updatedAt" < ${before}
      AND NULLIF(btrim(c."systemPrompt"), '') IS NULL AND cardinality(c."pinnedServerIds") = 0
      AND NOT EXISTS (SELECT 1 FROM ai_messages m WHERE m."conversationId" = c.id)
      AND NOT EXISTS (SELECT 1 FROM ai_hosted_actions a WHERE a."conversationId" = c.id)
      ORDER BY c."updatedAt" LIMIT ${BATCH} FOR UPDATE OF c SKIP LOCKED`;
    if (rows.length === 0) return 0;
    const { count } = await tx.aiConversation.deleteMany({
      where: { id: { in: rows.map((row) => row.id) }, messages: { none: {} }, hostedActions: { none: {} } },
    });
    return count;
  });
}
