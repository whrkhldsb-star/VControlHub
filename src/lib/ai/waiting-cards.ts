/**
 * The AI waits for its owner. Somebody at the page sees the card at once; one that still waits after a minute has nobody
 * looking, and its owner is told: in the website, and wherever what waits is pushed to.
 */
import { PLATFORM_ADMIN_WHERE } from "@/lib/auth/permission-holders";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { createNotificationOnce } from "@/lib/notification/service";
import { pushWhatWaits } from "@/lib/notification/waiting-push";
import { aiConversationHref } from "@/lib/ui/deep-links";

const UNSEEN_AFTER_MS = 60_000;
/** Long enough for a restart in between, short enough that a notice its owner deleted does not come back. */
const TOLD_WITHIN_MS = 6 * 60_000;

/** Runs with the minutely command sweep (command-outcomes.ts). */
export async function announceWaitingCards(now = new Date()): Promise<{ announced: number }> {
  const cards = await prisma.aiHostedAction.findMany({
    where: {
      status: "PENDING_APPROVAL",
      createdAt: { gt: new Date(now.getTime() - TOLD_WITHIN_MS), lte: new Date(now.getTime() - UNSEEN_AFTER_MS) },
      requester: { status: { not: "DISABLED" } },
    },
    select: { messageId: true, conversationId: true, requesterId: true, teamId: true, conversation: { select: { title: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  let announced = 0;
  // One notice per answer of the AI, however many cards came with it.
  for (const [messageId, waiting] of Map.groupBy(cards, (card) => card.messageId)) {
    const { conversationId, requesterId, teamId, conversation } = waiting[0]!;
    const params = { conversation: conversation.title, count: waiting.length };
    const actionUrl = aiConversationHref(conversationId);
    const isNew = await createNotificationOnce({ userId: requesterId, type: "ai_waiting", notice: { code: "aiWaiting", params }, actionUrl, teamId }, `ai-waiting-${messageId}`);
    if (!isNew) continue;
    announced += 1;
    // The outside channels reach the platform's administrators: what another account talks about with its AI is not theirs to read.
    if (await prisma.user.count({ where: { id: requesterId, ...PLATFORM_ADMIN_WHERE } })) {
      await pushWhatWaits(() => ({ title: t("backend.notification.waiting.aiTitle"), message: t("backend.notification.waiting.aiMessage", params), path: actionUrl }));
    }
  }
  return { announced };
}
