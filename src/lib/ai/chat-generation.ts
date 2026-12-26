import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { CHAT_LEASE_MS } from "./chat-lease";
import { UNTITLED_CONVERSATION_TITLES } from "./conversation-title";

/**
 * Each answer has its own timestamped lease on the question, so a late answer cannot release the next.
 * Clearing the history deletes the lease with the question.
 */
const instance = randomUUID();

// compat(remove by 2027-06-30): earlier writers stamp only the token and keep it for 90 minutes.
function previousExpiry(marker: string | null, fallbackCreatedAt: Date): number {
  const started = Number(marker?.split(":", 1)[0]);
  return (Number.isFinite(started) && started > 0 ? started : fallbackCreatedAt.getTime()) + 90 * 60_000;
}

/** Takes the conversation for one answer. The caller holds the lock of its row. */
export async function claimGenerationLease(tx: Prisma.TransactionClient, conversationId: string) {
  // The row lock serializes a takeover with the last heartbeat. Use the database clock across replicas.
  const active = await tx.$queryRaw<Array<{ id: string; generationLease: string; generationExpiresAt: Date | null; createdAt: Date }>>`
    SELECT id, "generationLease", "generationExpiresAt", "createdAt" FROM ai_messages
    WHERE "conversationId" = ${conversationId} AND role = 'user' AND "generationLease" IS NOT NULL FOR UPDATE`;
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const now = clock!.now.getTime();
  if (active.some(row => (row.generationExpiresAt?.getTime() ?? previousExpiry(row.generationLease, row.createdAt)) > now)) {
    throw new ConflictError(t("backend.concurrency.lockBusy"));
  }
  if (active.length > 0) {
    await tx.aiMessage.updateMany({
      where: { id: { in: active.map(({ id }) => id) } },
      data: { generationLease: null, generationExpiresAt: null },
    });
  }
  return { generationLease: `${now}:${instance}:${randomUUID()}`, generationExpiresAt: new Date(now + CHAT_LEASE_MS) };
}

/** Another web process may still be streaming. A missed deadline is the only evidence of abandonment. */
export async function releaseAbandonedGenerations(): Promise<number> {
  return prisma.$executeRaw`UPDATE ai_messages SET "generationLease" = NULL, "generationExpiresAt" = NULL
    WHERE role = 'user' AND "generationLease" IS NOT NULL AND "generationExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC')`;
}

function liveGeneration(conversationId: string, userMessageId: string, leaseToken?: string) {
  return Prisma.sql`id = ${userMessageId} AND "conversationId" = ${conversationId} AND role = 'user'
    AND "generationLease" IS NOT NULL ${leaseToken === undefined ? Prisma.empty : Prisma.sql`AND "generationLease" = ${leaseToken}`}
    AND ("generationExpiresAt" IS NULL OR "generationExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))`;
}

export async function assertChatGeneration(
  tx: Prisma.TransactionClient,
  conversationId: string,
  userMessageId: string,
  leaseToken?: string,
) {
  const [active] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM ai_messages
    WHERE ${liveGeneration(conversationId, userMessageId, leaseToken)} FOR SHARE`;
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
    const released = await tx.$executeRaw`UPDATE ai_messages SET "generationLease" = NULL, "generationExpiresAt" = NULL
      WHERE ${liveGeneration(conversationId, userMessageId, leaseToken)}`;
    if (released) {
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
