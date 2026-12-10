/**
 * The automatic-mutation budget of one user turn (maxMutatingStepsForMode: 6 in AUTO, 20 in FULL_AUTO), counted
 * durably.
 *
 * A turn is everything generated after one real user message, across every stream that serves it: `/continue`
 * re-arms the same user message, so it spends from the same budget instead of starting a fresh in-memory counter.
 * The count is the hosted actions of the conversation created since that user message and claimed by an automatic
 * (AUTO / FULL_AUTO) decision; the claim writes the decision source before the command request is created, and the
 * reservation re-counts under the user message's row lock inside the command request's transaction.
 */
import type { Prisma } from "@prisma/client";

import { MAX_MUTATING_STEPS_ANY_MODE } from "./execution-mode-limits";

/** Decision sources of the automatic command runs a user turn spends its budget on. */
export const AUTOMATIC_DECISION_SOURCES = ["AI_MODE_AUTO", "AI_MODE_FULL_AUTO"] as const;

type TurnBudgetDb = Partial<Pick<Prisma.TransactionClient, "aiMessage" | "aiHostedAction">>;

/**
 * Automatic mutations already spent by the turn `userMessageId` started. An unknown spend counts as the largest
 * budget of any mode, so it is exhausted in Full auto as well as in Auto (fail closed).
 */
export async function countTurnAutomaticMutations(
  db: TurnBudgetDb,
  conversationId: string,
  userMessageId: string,
  excludeActionId?: string,
): Promise<number> {
  const { aiMessage, aiHostedAction } = db;
  if (typeof aiMessage?.findFirst !== "function" || typeof aiHostedAction?.count !== "function") return MAX_MUTATING_STEPS_ANY_MODE;
  const user = await aiMessage.findFirst({
    where: { id: userMessageId, conversationId, role: "user" },
    select: { createdAt: true },
  });
  if (!user?.createdAt) return MAX_MUTATING_STEPS_ANY_MODE;
  const spent = await aiHostedAction.count({
    where: {
      conversationId,
      createdAt: { gte: user.createdAt },
      decisionSource: { in: [...AUTOMATIC_DECISION_SOURCES] },
      ...(excludeActionId ? { id: { not: excludeActionId } } : {}),
    },
  });
  return typeof spent === "number" ? spent : MAX_MUTATING_STEPS_ANY_MODE;
}
