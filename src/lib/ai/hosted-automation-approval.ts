import type { Prisma } from "@prisma/client";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { executeAutomationProposal } from "./automation-service";
import { oldestConfirmableProposal } from "./approval-age";
import { claimPendingHostedAction, withHostedActionMode, type HostedPolicyScope } from "./hosted-action-mode";
import {
  automationArtifact,
  persistHostedArtifact,
  recordArtifactCreationError,
  type ClaimedAction,
} from "./hosted-artifacts";
import { persistHostedToolOutcome } from "./hosted-command-outcome";
import { applyHostedCronChange } from "./hosted-cron";
import { missingHostedPermission, permissionDeniedMessage, type HostedActionSession } from "./hosted-helpers";
import { storedRecord } from "./hosted-snapshot";

export async function executeConfirmedCronAction(action: ClaimedAction, actor: HostedActionSession, actionScope: Record<string, unknown>) {
  const missing = missingHostedPermission(actor, action.actionType);
  if (missing) throw new ForbiddenError(permissionDeniedMessage(action.actionType));
  const params = storedRecord(action.params);
  // Resuming turns runs back on: the strictest ceiling of every target of the task, read under the task's row
  // lock (the transition below takes the same lock), must still offer the tool.
  const policyScope = params.action === "resume" && typeof params.taskId === "string"
    ? async (tx: Prisma.TransactionClient): Promise<HostedPolicyScope> => {
        const rows = await tx.$queryRaw<Array<{ serverIds: string[] | null }>>`SELECT "serverIds" FROM scheduled_tasks
          WHERE id = ${String(params.taskId).trim()} AND "teamId" IS NOT DISTINCT FROM ${action.teamId}::text FOR UPDATE`;
        const serverIds = Array.isArray(rows?.[0]?.serverIds) ? rows[0]!.serverIds!.filter(Boolean) : [];
        return { serverIds };
      }
    : undefined;
  await withHostedActionMode(action.conversationId, action.actionType, async (tx) => {
    const now = new Date();
    const claim = await tx.aiHostedAction.updateMany({
      where: { id: action.id, status: "PENDING_APPROVAL", ...actionScope, createdAt: { gte: oldestConfirmableProposal() } },
      data: { status: "EXECUTING", approverId: actor.userId, approvedAt: now, executedAt: now },
    });
    if (!claim.count) throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
    const data = await applyHostedCronChange(tx, action.teamId, params, actor);
    await tx.aiHostedAction.update({ where: { id: action.id }, data: {
      status: "COMPLETED", completedAt: now, errorMessage: null, result: JSON.stringify(data),
    } });
    await persistHostedToolOutcome(action, { success: true, status: "COMPLETED", data }, tx);
  }, actor, policyScope);
}

export async function executeConfirmedAutomationAction(
  action: ClaimedAction,
  actor: HostedActionSession,
  actionScope: Record<string, unknown>,
) {
  const claimed = await claimPendingHostedAction(action, actor, actionScope, "EXECUTING");
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
  }

  let result: Awaited<ReturnType<typeof executeAutomationProposal>>;
  try {
    result = await executeAutomationProposal(
      JSON.parse(action.params) as Record<string, unknown>,
      actor,
      action.id,
      action.teamId,
    );
  } catch (error) {
    return recordArtifactCreationError(action, error);
  }
  await persistHostedArtifact(action, automationArtifact(result));
}
