import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { UNTITLED_CONVERSATION_TITLES } from "./conversation-title";

/**
 * The question being answered holds its conversation: `ai:generating:<epoch ms>:<uuid>` on the user's message. Each answer
 * has a token of its own, so that a late one cannot release the next. Clearing the history deletes it.
 */
const ACTIVE_GENERATION = "ai:generating";
const GENERATION_EXPIRY_MS = 90 * 60_000;

function generationStartedAt(marker: string | null, fallbackCreatedAt: Date): number {
  const started = Number(marker?.split(":")[2]);
  return Number.isFinite(started) && started > 0 ? started : fallbackCreatedAt.getTime();
}

/** Takes the conversation for one answer. The caller holds the lock of its row. */
export async function claimGenerationLease(tx: Prisma.TransactionClient, conversationId: string): Promise<string> {
  const now = Date.now();
  const active = await tx.aiMessage.findMany({
    where: { conversationId, role: "user", toolCallId: { startsWith: ACTIVE_GENERATION } },
    select: { id: true, toolCallId: true, createdAt: true },
  });
  if (active.some((row) => now - generationStartedAt(row.toolCallId, row.createdAt) < GENERATION_EXPIRY_MS)) {
    throw new ConflictError(t("backend.concurrency.lockBusy"));
  }
  if (active.length > 0) {
    await tx.aiMessage.updateMany({ where: { id: { in: active.map(({ id }) => id) } }, data: { toolCallId: null } });
  }
  return `${ACTIVE_GENERATION}:${now}:${randomUUID()}`;
}

/**
 * For the start of the web process: an answer that was being written when the last one ended has ended with it. Its
 * conversation refused every question until the token expired, an hour and a half later.
 */
export async function releaseAbandonedGenerations(): Promise<number> {
  const { count } = await prisma.aiMessage.updateMany({
    where: { role: "user", toolCallId: { startsWith: ACTIVE_GENERATION } }, data: { toolCallId: null },
  });
  return count;
}

export async function assertChatGeneration(
  tx: Prisma.TransactionClient,
  conversationId: string,
  userMessageId: string,
  leaseToken?: string,
) {
  const active = await tx.aiMessage.findFirst({
    where: {
      id: userMessageId,
      conversationId,
      role: "user",
      toolCallId: leaseToken ? leaseToken : { startsWith: ACTIVE_GENERATION },
    },
    select: { id: true },
  });
  if (!active) throw new ConflictError(t("backend.ai.conversationNotFound"));
}

export async function withChatGeneration<T>(
  conversationId: string,
  userMessageId: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  leaseToken?: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM ai_conversations WHERE id = ${conversationId} FOR SHARE`;
    await assertChatGeneration(tx, conversationId, userMessageId, leaseToken);
    return write(tx);
  });
}

export function finishChatGeneration(
  conversationId: string,
  userMessageId: string,
  firstQuestion?: string,
  leaseToken?: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM ai_conversations WHERE id = ${conversationId} FOR UPDATE`;
    const released = await tx.aiMessage.updateMany({
      where: {
        id: userMessageId,
        conversationId,
        role: "user",
        toolCallId: leaseToken ? leaseToken : { startsWith: ACTIVE_GENERATION },
      },
      data: { toolCallId: null },
    });
    if (released.count) {
      const chars = Array.from((firstQuestion ?? "").trim().replace(/\n/g, " "));
      const title = chars.length && firstQuestion !== "(attachment)" && firstQuestion !== "(附件)"
        ? chars.slice(0, 30).join("") + (chars.length > 30 ? "..." : "") : null;
      await tx.$executeRaw`UPDATE ai_conversations c SET
        title = CASE WHEN ${title}::text IS NOT NULL AND c.title IN (${Prisma.join(UNTITLED_CONVERSATION_TITLES)}) AND NOT EXISTS (
          SELECT 1 FROM ai_messages m WHERE m."conversationId" = c.id AND m.role = 'user' AND m.id <> ${userMessageId}
        ) THEN ${title} ELSE c.title END,
        "updatedAt" = GREATEST((clock_timestamp() AT TIME ZONE 'UTC'), c."updatedAt" + interval '1 millisecond')
        WHERE c.id = ${conversationId}`;
    }
  });
}
