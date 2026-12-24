/**
 * The assistant's hosted actions as the chat and the routes use them: parsing a tool call, proposing, confirming,
 * approving and rejecting a card, the cards waiting for a decision, and the reads and automatic commands. A read runs
 * at once; a change runs by itself only where the conversation's mode and the platform's policy allow it
 * (execution-mode.ts), and otherwise waits on a card in /ai.
 */

import { sessionHasPermission } from "@/lib/auth/authorization";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { createdBeforeCursor } from "@/lib/http/page-cursor";
import { t } from "@/lib/i18n/service-translations";
import { withHostedToolWrite } from "./hosted-artifacts";
import { persistHostedToolOutcome } from "./hosted-command-outcome";
import {
  actionDisclosure,
  ASSISTANT_ORIGIN_SELECT,
  cardSourceDependencies,
  evaluateDisclosureDependencies,
  loadServerDisclosureGrants,
} from "./hosted-disclosure";
import { sessionForTeamScope, type HostedActionSession } from "./hosted-helpers";
import {
  collectHostedActionServerIds,
  sanitizeHostedActionForVisibleServers,
} from "./hosted-snapshot";
import { getToolByName, type HostedTool } from "./hosted-tools";

export {
  approveHostedAction,
  confirmHostedAction,
  type ConfirmHostedActionOptions,
  type HostedCommandDecisionResult,
} from "./hosted-approval";
export { recoverInterruptedHostedActions } from "./hosted-artifacts";
export { executeAutoHostedCommandAction } from "./hosted-auto-execution";
export { buildCommand } from "./hosted-command-builder";
export type { HostedActionSession } from "./hosted-helpers";
export { createHostedAction, createPageHostedAction } from "./hosted-proposals";
export { executeSafeAction, readFileToolData } from "./hosted-safe-actions";

interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface ParsedToolCall {
  toolCallId: string;
  tool: HostedTool;
  args: Record<string, unknown>;
}

// ── 解析 tool_call ────────────────────────────────────────

export function parseToolCall(tc: ToolCall): ParsedToolCall | null {
  const tool = getToolByName(tc.function.name);
  if (!tool) return null;

  let args: Record<string, unknown>;
  try {
    args = JSON.parse(tc.function.arguments);
  } catch {
    return null;
  }

  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  return { toolCallId: tc.id, tool, args };
}

export async function rejectHostedAction(actionId: string, actor: HostedActionSession, reason?: string) {
  const canApprove = sessionHasPermission(actor, "ai:action:approve");
  const approvalScope = actor.currentTeamId
    ? { teamId: actor.currentTeamId }
    : teamWhere(sessionForTeamScope(actor)!);
  // Scope approvers to the selected customer; requesters may only cancel self.
  const where = canApprove
    ? { id: actionId, status: "PENDING_APPROVAL" as const, ...approvalScope }
    : { id: actionId, status: "PENDING_APPROVAL" as const, requesterId: actor.userId, ...approvalScope };
  return withHostedToolWrite(actionId, async (tx) => {
    const claimed = await tx.aiHostedAction.updateMany({
      where,
      data: {
        status: "REJECTED",
        approverId: actor.userId,
        errorMessage:
          reason ||
          t(
            canApprove
              ? "backend.ai.approvalRejected"
              : "backend.ai.confirmationCancelled",
          ),
        // The terminal reply is written in this same transaction, so the card is settled now: the turn can be
        // continued (a REJECTED card with no completion time blocked /continue forever).
        completedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      const action = await tx.aiHostedAction.findFirst({
        where: canApprove
          ? { id: actionId, ...approvalScope }
          : { id: actionId, requesterId: actor.userId },
      });
      if (!action) {
        if (canApprove) throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
        throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToCancel"));
      }
      throw new BusinessError(canApprove ? t("backend.ai.actionIsNotPendingApproval") : t("backend.ai.actionIsNotPendingConfirmation"));
    }
    const action = await tx.aiHostedAction.findUniqueOrThrow({
      where: { id: actionId },
    });
    await persistHostedToolOutcome(action, {
      success: false,
      status: "REJECTED",
      error: action.errorMessage,
    }, tx);
    return action;
  });
}

// ── 获取待审批操作 ────────────────────────────────────────

function pendingActionScope(session: HostedActionSession) {
  return { status: "PENDING_APPROVAL" as const, requesterId: session.userId,
    conversation: { teamId: session.currentTeamId ?? null }, ...teamWhere(sessionForTeamScope(session)!) };
}

export async function getPendingActions(session: HostedActionSession, page?: { after?: string; take: number }) {
  const scope = pendingActionScope(session);
  const actions = await prisma.aiHostedAction.findMany({
    where: page?.after ? { AND: [scope, createdBeforeCursor(page.after)] } : scope,
    include: { message: { select: { id: true, conversationId: true, role: true, createdAt: true, ...ASSISTANT_ORIGIN_SELECT } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: page?.take ?? 200,
  });
  const allServerIds = new Set<string>();
  for (const action of actions) {
    for (const sid of collectHostedActionServerIds(action)) allServerIds.add(sid);
  }
  // The shared predicate: a card's command, preview and targets need read AND connect on every target.
  const [grants, sources] = await Promise.all([loadServerDisclosureGrants(session, allServerIds),
    evaluateDisclosureDependencies(session, actions.map(cardSourceDependencies))]);
  return actions.map((row, index) => {
    const { message, ...fields } = row;
    const action = { ...fields, message: message && { id: message.id, conversationId: message.conversationId, role: message.role, createdAt: message.createdAt } };
    const { visible, allVisible, sourceHidden } = actionDisclosure(session, grants, row);
    return sources[index] && allVisible ? sanitizeHostedActionForVisibleServers(action, visible) :
      sanitizeHostedActionForVisibleServers({ ...action, ...((!sources[index] || sourceHidden) && { commandRequestId: null }), result: null, errorMessage: null }, new Set(), false);
  });
}

export async function getPendingActionPage(session: HostedActionSession, after?: string) {
  const take = 20;
  const [rows, total] = await Promise.all([
    getPendingActions(session, { after, take: take + 1 }),
    prisma.aiHostedAction.count({ where: pendingActionScope(session) }),
  ]);
  const last = rows[take - 1];
  return { actions: rows.slice(0, take), total,
    nextCursor: rows.length > take && last ? last.createdAt.getTime() + "." + last.id : null };
}
