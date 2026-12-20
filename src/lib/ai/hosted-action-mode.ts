import type { AiAutomationMode, Prisma } from "@prisma/client";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { resolveEffectiveAutomationMode } from "./execution-mode";
import {
  HostedNonDisclosingError,
  markNonDisclosingError,
  missingHostedPermission,
  SERVERLESS_ACTION_TYPES,
  type HostedActionSession,
} from "./hosted-helpers";
import { hostedActionTargetIds, resolveHostedPolicies, type HostedPolicyServer } from "./hosted-policy";
import { HOSTED_TOOLS, toolAvailableInMode } from "./hosted-tools";
import { oldestConfirmableProposal } from "./approval-age";

/** Which servers' layered policy governs a hosted action: loaded rows, or ids to load. */
export type HostedPolicyScope = { servers?: readonly HostedPolicyServer[]; serverIds?: readonly string[] };
/** A scope read inside the mode transaction (after the conversation lock), e.g. a task's targets under its row lock. */
export type HostedPolicyScopeSource = HostedPolicyScope | ((tx: Prisma.TransactionClient) => Promise<HostedPolicyScope>);

/**
 * Inside a transaction: hold the conversation row (FOR SHARE) and require the live mode — bounded by the layered
 * policy ceiling of the targets in `policyScope`, strictest across all of them — to still offer this tool. Used where
 * a card is created or claimed and again where a playbook run is queued or a schedule resumed, under their locks.
 */
export async function assertHostedActionModeInTransaction(
  tx: Prisma.TransactionClient,
  conversationId: string,
  actionType: string,
  session?: HostedActionSession,
  policyScope?: HostedPolicyScopeSource,
) {
  // A mode switch (or platform ceiling change) and the creation or claim of a card must agree on their order.
  // Hold the conversation row only for this write, before any external execution.
  const [conversation] = await tx.$queryRaw<
    Array<{ hostingEnabled: boolean; automationMode: AiAutomationMode; automationModeExpiresAt?: Date | null }>
  >`SELECT "hostingEnabled", "automationMode", "automationModeExpiresAt" FROM ai_conversations WHERE id = ${conversationId} FOR SHARE`;
  if (!conversation) throw markNonDisclosingError(new NotFoundError(t("backend.ai.conversationNotFound")));
  if (!conversation.hostingEnabled) throw new HostedNonDisclosingError(t("backend.ai.hostingDisabled"));
  const tool = HOSTED_TOOLS.find((entry) => entry.actionType === actionType);
  if (!tool) throw new HostedNonDisclosingError(t("backend.ai.unsupportedActionType"));
  const assertMode = async (scope: HostedPolicyScope | undefined) => {
    // The layered policy of this action's targets: its ceiling (strictest across them) caps the mode too.
    const scoped = await resolveHostedPolicies({ ...scope, fresh: true });
    const resolved = resolveEffectiveAutomationMode({
      requestedMode: conversation.automationMode,
      expiresAt: conversation.automationModeExpiresAt ?? null,
      policies: scoped.platform,
      targetPolicies: scoped.policies,
      session: session ?? { userId: "", roles: [] },
      viaToken: session ? Boolean(verifiedBearerTokenId(session)) : false,
    });
    if (!toolAvailableInMode(tool, resolved.effectiveMode)) {
      throw new HostedNonDisclosingError(t("apiAiChat.toolUnavailableInPlanMode", { name: tool.name }));
    }
  };
  if (typeof policyScope === "function") {
    // Targets read under a lock: refuse on the conversation's own mode first, before anything is read or locked.
    await assertMode(undefined);
    await assertMode(await policyScope(tx));
  } else {
    await assertMode(policyScope);
  }
}

export function withHostedActionMode<T>(
  conversationId: string,
  actionType: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  session?: HostedActionSession,
  policyScope?: HostedPolicyScopeSource,
) {
  return prisma.$transaction(async (tx) => {
    await assertHostedActionModeInTransaction(tx, conversationId, actionType, session, policyScope);
    return write(tx);
  });
}

export function claimPendingHostedAction(
  action: { id: string; conversationId: string; actionType: string; serverId?: string | null; targetServerIds?: string[] | null; params?: string },
  actor: HostedActionSession,
  actionScope: Record<string, unknown>,
  status: "APPROVED" | "EXECUTING",
  extraData?: Prisma.AiHostedActionUncheckedUpdateManyInput,
) {
  const missing = missingHostedPermission(actor, action.actionType);
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  // Server-bound actions are gated by their targets' layered ceiling, and so is a playbook by every one of its
  // command targets (and again under the playbook lock when its run is queued). Automations resolve their
  // targets' policy where they create their command requests and tasks.
  const policyScope: HostedPolicyScope = action.actionType === "run_playbook"
    ? { serverIds: hostedActionTargetIds({ serverId: null, targetServerIds: action.targetServerIds, params: action.params ?? null }) }
    : SERVERLESS_ACTION_TYPES.has(action.actionType)
      ? {}
      : { serverIds: hostedActionTargetIds({ serverId: action.serverId ?? null, targetServerIds: action.targetServerIds, params: action.params ?? null }) };
  return withHostedActionMode(action.conversationId, action.actionType, (tx) => tx.aiHostedAction.updateMany({
    where: { id: action.id, status: "PENDING_APPROVAL", ...actionScope, createdAt: { gte: oldestConfirmableProposal() } },
    data: {
      status,
      approverId: actor.userId,
      approvedAt: new Date(),
      ...(status === "EXECUTING" && { executedAt: new Date() }),
      ...extraData,
    },
  }), actor, policyScope);
}
