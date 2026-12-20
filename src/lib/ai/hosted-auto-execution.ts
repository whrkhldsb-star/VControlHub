import type { AiAutomationMode } from "@prisma/client";
import { auditAssistantAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { teamWhere } from "@/lib/auth/team-scope";
import type { CommandRiskLevel } from "@/lib/command/risk-classifier";
import { createCommandRequest } from "@/lib/command/service";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { requiresConfigExplicitAck } from "./config-write-policy";
import { decideAiAutoExecution, MODE_RANK, resolveEffectiveAutomationMode } from "./execution-mode";
import { claimPendingHostedAction } from "./hosted-action-mode";
import { commandArtifact, persistHostedArtifact, recordArtifactCreationError, storedRecord } from "./hosted-artifacts";
import { commandDigest } from "./hosted-command-evidence";
import { linkHostedCommand, prepareHostedCommand } from "./hosted-command-review";
import { normalizeHostedRollout, releasedAssistantTitle, sessionForTeamScope, type HostedActionSession } from "./hosted-helpers";
import { hostedActionTargetIds, resolveHostedPolicies } from "./hosted-policy";
import { HOSTED_TOOLS } from "./hosted-tools";
import { countTurnAutomaticMutations } from "./turn-budget";

/**
 * Execute an AI-initiated mutating server action automatically during AUTO /
 * FULL_AUTO streaming, through a durable APPROVED CommandRequest with mode
 * re-verification under FOR SHARE and audit logging.
 */
export async function executeAutoHostedCommandAction(input: {
  action: {
    id: string;
    conversationId: string;
    toolCallId: string | null;
    actionType: string;
    actionName: string;
    riskLevel: string;
    autoApproved: boolean;
    serverId: string | null;
    targetServerIds?: string[] | null;
    teamId: string | null;
    params: string;
  };
  session: HostedActionSession;
  streamStartMode: AiAutomationMode;
  streamStartPinnedServerIds?: readonly string[];
  mutatingStepsThisTurn?: number;
  /** The real user message of the turn: its automatic-mutation budget is reserved durably under its row lock. */
  userMessageId?: string;
  decisionSource: "AI_MODE_AUTO" | "AI_MODE_FULL_AUTO";
  effectiveRisk: CommandRiskLevel;
  riskReasons: string[];
  denylisted?: boolean;
}): Promise<{ commandRequestId: string; requiresApproval: boolean; status: string }> {
  const { action, session } = input;
  if (!action.serverId) throw new BusinessError(t("backend.ai.noTargetVpsBoundCannotCreateCommandRequest"));
  const params = storedRecord(action.params);
  const targetIds = hostedActionTargetIds({ serverId: action.serverId, targetServerIds: action.targetServerIds, params });
  const prepared = await prepareHostedCommand(action, params, session.userId, session.currentTeamId);
  const { payload: commandRequestPayload, reviewedCommand } = prepared;

  const actionScope = session.currentTeamId
    ? { teamId: session.currentTeamId }
    : teamWhere(sessionForTeamScope(session)!);
  const claimed = await claimPendingHostedAction(action, session, { ...prepared.where, ...actionScope }, "EXECUTING", {
    effectiveRisk: input.effectiveRisk,
    riskReasons: input.riskReasons,
    decisionSource: input.decisionSource,
    modeAtDecision: input.streamStartMode,
  });
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
  }

  const viaToken = Boolean(verifiedBearerTokenId(session));
  const streamPins = Array.isArray(input.streamStartPinnedServerIds)
    ? input.streamStartPinnedServerIds.filter(Boolean)
    : [];
  let request: Awaited<ReturnType<typeof createCommandRequest>>;
  try {
    request = await createCommandRequest(
      { ...commandRequestPayload, title: releasedAssistantTitle(commandRequestPayload.title, input.decisionSource), approvalRequired: false, idempotencyKey: `ai-hosted-action:${action.id}` },
      { ...session, currentTeamId: session.currentTeamId ?? null },
      undefined,
      async (tx, commandRequestId) => {
        const [conv] = await tx.$queryRaw<
          Array<{
            hostingEnabled: boolean;
            automationMode: AiAutomationMode;
            automationModeExpiresAt?: Date | null;
            pinnedServerIds?: string[] | null;
          }>
        >`SELECT "hostingEnabled", "automationMode", "automationModeExpiresAt", "pinnedServerIds" FROM ai_conversations WHERE id = ${action.conversationId} FOR SHARE`;
        if (!conv?.hostingEnabled) throw new BusinessError(t("backend.ai.hostingDisabled"));
        // The turn's automatic-mutation budget, reserved durably: the user message row lock serializes reservations
        // of one turn (conversation, then message: the order every generation write takes), and the count includes
        // claims made by earlier streams of the same turn (a /continue never resets it).
        let mutatingStepsThisTurn = input.mutatingStepsThisTurn ?? 0;
        if (input.userMessageId) {
          await tx.$queryRaw`SELECT id FROM ai_messages WHERE id = ${input.userMessageId} AND "conversationId" = ${action.conversationId} FOR UPDATE`;
          mutatingStepsThisTurn = Math.max(
            mutatingStepsThisTurn,
            await countTurnAutomaticMutations(tx, action.conversationId, input.userMessageId, action.id),
          );
        }
        // Live layered policy of every target (customer / tag / customer+tag overrides, strictest wins).
        const scoped = await resolveHostedPolicies({ serverIds: targetIds, fresh: true });
        const livePolicies = scoped.policies;
        const resolved = resolveEffectiveAutomationMode({
          requestedMode: conv.automationMode,
          expiresAt: conv.automationModeExpiresAt ?? null,
          policies: scoped.platform,
          targetPolicies: livePolicies,
          session,
          viaToken,
          streamStartMode: input.streamStartMode,
        });
        const requiredMode: AiAutomationMode = input.decisionSource === "AI_MODE_FULL_AUTO" ? "FULL_AUTO" : "AUTO";
        if (MODE_RANK[resolved.effectiveMode] < MODE_RANK[requiredMode]) {
          throw new BusinessError(t("backend.ai.hostedAuthorizationChanged"));
        }
        // Narrowing pins mid-turn removes unpinned servers; clearing/broadening pins never expands stream-start authority.
        const livePins = Array.isArray(conv.pinnedServerIds) ? conv.pinnedServerIds.filter(Boolean) : [];
        let effectivePinnedServerIds: string[];
        if (streamPins.length > 0 && livePins.length > 0) {
          const narrowed = streamPins.filter((id) => livePins.includes(id));
          effectivePinnedServerIds = narrowed.length > 0 ? narrowed : ["__disjoint_pins__"];
        } else if (streamPins.length > 0) {
          effectivePinnedServerIds = streamPins;
        } else {
          effectivePinnedServerIds = livePins;
        }
        const toolEntry = HOSTED_TOOLS.find((entry) => entry.actionType === action.actionType);
        if (!toolEntry) {
          throw new BusinessError(t("backend.ai.unsupportedActionType"));
        }
        const recheck = decideAiAutoExecution({
          effectiveMode: resolved.effectiveMode,
          actionType: toolEntry.actionType,
          effectiveRisk: input.effectiveRisk,
          denylisted: Boolean(input.denylisted),
          policies: livePolicies,
          submitterMayExecute: sessionHasPermission(session, "command:execute"),
          targetServerId: action.serverId,
          targetServerIds: targetIds,
          // The same rollout the stream decided with (the staged default when the model left the flags out).
          ...(Array.isArray(params.serverIds) || targetIds.length > 1 ? { rollout: normalizeHostedRollout(params, targetIds.length) } : {}),
          requiresExplicitAck: requiresConfigExplicitAck(action.actionType, params),
          pinnedServerIds: effectivePinnedServerIds,
          hasSelectedCustomer: Boolean(session.currentTeamId),
          mutatingStepsThisTurn,
        });
        if (!recheck.autoRun) {
          throw new BusinessError(t("backend.ai.hostedAuthorizationChanged"));
        }
        await linkHostedCommand(tx, action, prepared, commandRequestId, resolved.effectiveMode);
      },
      { origin: "AI_CHAT", decisionSource: input.decisionSource, recordEndpointReceipts: true, reviewedCommand },
    );
  } catch (error) {
    await recordArtifactCreationError(action, error);
    throw error;
  }

  // No person confirmed this action: the entry names the assistant as its source and the conversation owner as the account.
  await auditAssistantAction(
    session.userId,
    request.requiresApproval ? "ai.hosted-action.submit" : "ai.hosted-action.auto_execute",
    {
      actionId: action.id,
      commandRequestId: request.id,
      actionType: action.actionType,
      effectiveRisk: input.effectiveRisk,
      decisionSource: input.decisionSource,
      modeAtDecision: input.streamStartMode,
      requiresApproval: request.requiresApproval,
      ...commandDigest(commandRequestPayload.command),
    },
    undefined,
    action.teamId ?? session.currentTeamId ?? null,
  );
  await persistHostedArtifact(action, commandArtifact(request));
  return { commandRequestId: request.id, requiresApproval: request.requiresApproval, status: request.status };
}
