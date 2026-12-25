/**
 * The writes that start an answer, each under the conversation's row lock: a message (a question also claims the
 * conversation for its answer, chat-generation.ts), and the continuation of the last question after its cards.
 */
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { claimGenerationLease } from "./chat-generation";
import { isInterruptedMarkerMessage } from "./chat-message-payload";
import type { ChatAttachments } from "./schema";

export async function createMessage(input: {
  conversationId: string;
  role: string;
  expectedUpdatedAt?: Date;
  attachments?: ChatAttachments;
  content: string;
  reasoningContent?: string;
  imageUrls?: string[];
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
}) {
  // A message is activity: the sidebar orders conversations by updatedAt,
  // which an insert into ai_messages does not touch on its own, so a
  // conversation picked up again stayed where it was (or off the list).
  return prisma.$transaction(async (tx) => {
    const [parent] = await tx.$queryRaw<Array<{ updatedAt: Date }>>`SELECT "updatedAt" FROM ai_conversations WHERE id = ${input.conversationId} FOR UPDATE`;
    if (!parent) throw new NotFoundError(t("backend.ai.conversationNotFound"));
    let leaseToken: string | null = null;
    if (input.expectedUpdatedAt) {
      if (parent.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
        throw new ConflictError(t("backend.concurrency.lockBusy"));
      }
      leaseToken = await claimGenerationLease(tx, input.conversationId);
    }
    await tx.aiConversation.update({ where: { id: input.conversationId }, data: { updatedAt: new Date(Math.max(Date.now(), parent.updatedAt.getTime() + 1)) } });
    return tx.aiMessage.create({ data: {
      conversationId: input.conversationId, role: input.role, content: input.content,
      generationLease: leaseToken,
      attachments: input.attachments,
      reasoningContent: input.reasoningContent || null,
      imageUrls: JSON.stringify(input.imageUrls ?? []), model: input.model || null,
      inputTokens: input.inputTokens ?? null, outputTokens: input.outputTokens ?? null, latencyMs: input.latencyMs ?? null,
    } });
  });
}

const NON_TERMINAL_HOSTED_STATUSES = new Set(["PENDING_APPROVAL", "APPROVED", "EXECUTING"]);

/**
 * Re-arm the latest real `role: "user"` message with a fresh timestamped unique
 * lease for `POST /api/ai/conversations/[id]/continue` without injecting a fake
 * user message. Verifies under `FOR UPDATE` that:
 * 1. No live generation lease is active,
 * 2. `expectedAssistantMessageId` is still the latest non-tool message, and
 * 3. Its hosted actions are non-empty, all terminal, and have their tool replies persisted.
 */
export async function claimContinuationGeneration(input: {
  conversationId: string;
  expectedUpdatedAt: Date;
  expectedAssistantMessageId?: string;
}) {
  return prisma.$transaction(async (tx) => {
    const [parent] = await tx.$queryRaw<Array<{ updatedAt: Date }>>`SELECT "updatedAt" FROM ai_conversations WHERE id = ${input.conversationId} FOR UPDATE`;
    if (!parent) throw new NotFoundError(t("backend.ai.conversationNotFound"));
    if (parent.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
      throw new ConflictError(t("backend.concurrency.lockBusy"));
    }
    const leaseToken = await claimGenerationLease(tx, input.conversationId);
    if (input.expectedAssistantMessageId) {
      // The markers an aborted stream left after the turn ("generation interrupted", written when the user
      // switched conversation or closed the page) are not an answer: the turn before them is still the latest.
      const latestOrder = [{ createdAt: "desc" as const }, { id: "desc" as const }];
      const latestSelect = { id: true, role: true, content: true, toolCalls: true } as const;
      let latestNonTool = await tx.aiMessage.findFirst({
        where: { conversationId: input.conversationId, role: { not: "tool" } },
        orderBy: latestOrder,
        select: latestSelect,
      });
      if (latestNonTool && latestNonTool.id !== input.expectedAssistantMessageId && isInterruptedMarkerMessage(latestNonTool)) {
        const recent = await tx.aiMessage.findMany({
          where: { conversationId: input.conversationId, role: { not: "tool" } },
          orderBy: latestOrder,
          select: latestSelect,
          take: 12,
        });
        latestNonTool = (Array.isArray(recent) ? recent : [])
          .find((message) => message.id === input.expectedAssistantMessageId || !isInterruptedMarkerMessage(message)) ?? null;
      }
      if (!latestNonTool || latestNonTool.role !== "assistant" || latestNonTool.id !== input.expectedAssistantMessageId) {
        throw new ConflictError(t("backend.concurrency.lockBusy"));
      }
      const actions = await tx.aiHostedAction.findMany({
        where: { conversationId: input.conversationId, messageId: input.expectedAssistantMessageId },
        select: { id: true, status: true, toolCallId: true, completedAt: true },
      });
      // A REJECTED card is terminal: its reply is written with the rejection, in the claim that records its completion time.
      if (
        actions.length === 0 ||
        actions.some((action) => NON_TERMINAL_HOSTED_STATUSES.has(action.status) || action.completedAt === null)
      ) {
        throw new ConflictError(t("backend.concurrency.lockBusy"));
      }
      const expectedToolIds = actions.filter((action) => Boolean(action.toolCallId)).map((action) => action.id);
      if (expectedToolIds.length > 0) {
        const toolMsgCount = await tx.aiMessage.count({
          where: { id: { in: expectedToolIds }, conversationId: input.conversationId, role: "tool" },
        });
        if (toolMsgCount !== expectedToolIds.length) {
          throw new ConflictError(t("backend.concurrency.lockBusy"));
        }
      }
    }
    const latestUser = await tx.aiMessage.findFirst({
      where: { conversationId: input.conversationId, role: "user" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    });
    if (!latestUser) throw new ConflictError(t("backend.ai.conversationNotFound"));
    await tx.aiConversation.update({
      where: { id: input.conversationId },
      data: { updatedAt: new Date(Math.max(Date.now(), parent.updatedAt.getTime() + 1)) },
    });
    await tx.aiMessage.update({
      where: { id: latestUser.id },
      data: { generationLease: leaseToken },
    });
    return { id: latestUser.id, leaseToken };
  });
}
