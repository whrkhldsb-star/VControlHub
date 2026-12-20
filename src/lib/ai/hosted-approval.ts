import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { teamWhere } from "@/lib/auth/team-scope";
import { decideCommandApproval, type CommandDecisionSource } from "@/lib/command/approval-policy";
import { mayReviewCommandRequest, maySelfReviewCommands } from "@/lib/command/review-scope";
import {
  classifyCommandRisk,
  classifyCommandRiskForTargets,
  maxRiskLevel,
  type CommandRiskLevel,
} from "@/lib/command/risk-classifier";
import { createCommandRequest } from "@/lib/command/service";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { HOSTED_APPROVAL_MAX_HOURS, oldestConfirmableProposal } from "./approval-age";
import { t } from "@/lib/i18n/service-translations";
import { isProtectedConfigAction } from "@/lib/command";
import { claimPendingHostedAction } from "./hosted-action-mode";
import { commandArtifact, persistHostedArtifact, recordArtifactCreationError, storedRecord } from "./hosted-artifacts";
import { executeConfirmedAutomationAction, executeConfirmedCronAction } from "./hosted-automation-approval";
import { commandDigest, configRiskFloor, withProtectedReason } from "./hosted-command-evidence";
import { linkHostedCommand, prepareHostedCommand } from "./hosted-command-review";
import {
  isHostedActionType,
  missingHostedPermission,
  releasedAssistantTitle,
  SERVERLESS_ACTION_TYPES,
  sessionForTeamScope,
  type HostedActionSession,
} from "./hosted-helpers";
import { runPlaybookHostedAction } from "./hosted-playbook";
import { hostedActionTargetIds, resolveHostedPolicies } from "./hosted-policy";

// ── 审批操作 ──────────────────────────────────────────────

export type ConfirmHostedActionOptions = {
  editedCommand?: string;
  acknowledgeCritical?: boolean;
};

export type HostedCommandDecisionResult = {
  executedInline: boolean;
  commandRequestId: string | null;
  requiresApproval: boolean;
  status: string;
};

function assertProposalFresh(createdAt: Date) {
  if (createdAt < oldestConfirmableProposal()) {
    throw new ConflictError(apiCopy("apiCopy.ai.proposal.expired", { hours: HOSTED_APPROVAL_MAX_HOURS }));
  }
}

export async function approveHostedAction(
  actionId: string,
  approver: HostedActionSession,
  options?: { acknowledgeCritical?: boolean },
) {
  if (!sessionHasPermission(approver, "ai:action:approve")) throw new ForbiddenError(t("backend.ai.missingPermissionAiActionApprove"));

  // An approver acts inside the selected customer. Platform administrators with
  // no selected customer retain the explicit global recovery path for legacy rows.
  const approvalScope = approver.currentTeamId
    ? { teamId: approver.currentTeamId }
    : teamWhere(sessionForTeamScope(approver)!);
  const actionScope = approvalScope;
  const action = await prisma.aiHostedAction.findFirst({
    where: { id: actionId, ...actionScope },
  });
  if (!action) throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
  if (action.status !== "PENDING_APPROVAL") throw new BusinessError(t("backend.ai.actionIsNotPendingApproval"));
  assertProposalFresh(action.createdAt);
  if (!isHostedActionType(action.actionType)) throw new BusinessError(t("backend.ai.unsupportedActionType"));
  if (SERVERLESS_ACTION_TYPES.has(action.actionType) && action.actionType !== "create_automation_task" && action.actionType !== "manage_cron" && action.actionType !== "run_playbook") {
    throw new BusinessError(t("backend.ai.listQueryToolsDoNotRequireCreatingA"));
  }
  if (!sessionHasPermission(approver, "command:approve")) {
    throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: "command:approve" }));
  }
  // SoD (self-review) is a platform rule no override changes; resolved for this action's targets all the same.
  const { policies } = await resolveHostedPolicies({ serverIds: hostedActionTargetIds(action), fresh: true });
  if (!mayReviewCommandRequest(approver, action.requesterId, null, false, policies.commandSelfReview)) {
    throw new BusinessError(t("backend.command.cannotSelfReview"));
  }
  // The same mandatory critical acknowledgement as a confirmation, on every branch, after the branch's own
  // authorization and before any claim or dispatch: a protected config file, or a card whose reviewed risk is
  // critical (automations, schedules and playbooks included), never runs on an approval that did not acknowledge it.
  const acknowledged = options?.acknowledgeCritical === true;
  const requireCriticalAck = () => {
    if (!acknowledged && (isProtectedConfigAction(action.actionType, storedRecord(action.params)) || action.effectiveRisk === "critical")) {
      throw new BusinessError(t("backend.ai.criticalAckRequired"));
    }
  };
  if (action.actionType === "create_automation_task") {
    if (approver.userId !== action.requesterId) {
      throw new ForbiddenError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
    }
    requireCriticalAck();
    await executeConfirmedAutomationAction(action, approver, actionScope);
    return;
  }
  if (action.actionType === "manage_cron") {
    requireCriticalAck();
    await executeConfirmedCronAction(action, approver, actionScope);
    return;
  }
  if (action.actionType === "run_playbook") {
    if (approver.userId !== action.requesterId) {
      throw new ForbiddenError(t("backend.ai.actionNotFoundOrNotAuthorizedToApprove"));
    }
    requireCriticalAck();
    await runPlaybookHostedAction(action, approver, actionScope, JSON.parse(action.params) as Record<string, unknown>);
    return;
  }
  const missing = missingHostedPermission(approver, action.actionType);
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  if (!action.serverId) throw new BusinessError(t("backend.ai.noTargetVpsBoundCannotCreateCommandRequest"));
  requireCriticalAck();

  const prepared = await prepareHostedCommand(action, storedRecord(action.params), action.requesterId, approver.currentTeamId);
  const { payload: commandRequestPayload, reviewedCommand } = prepared;
  // The command as it would run now: a denylisted or critical command needs the acknowledgement too, whatever
  // the card recorded when it was proposed (unknown target systems are classified as Linux).
  let approvalTargets: Array<{ operatingSystem: string | null }> = [];
  try {
    const rows = await prisma.server.findMany({
      where: { id: { in: commandRequestPayload.serverIds }, teamId: action.teamId ?? approver.currentTeamId ?? null },
      select: { operatingSystem: true },
    });
    approvalTargets = Array.isArray(rows) ? rows : [];
  } catch {
    approvalTargets = [];
  }
  const approvalAssessment = classifyCommandRiskForTargets(
    commandRequestPayload.command,
    approvalTargets.map((server) => server.operatingSystem),
  );
  if (!acknowledged && (approvalAssessment.denylisted || approvalAssessment.level === "critical")) {
    throw new BusinessError(t("backend.ai.criticalAckRequired"));
  }

  const reviewDecisionSource: CommandDecisionSource =
    approver.userId === action.requesterId ? "SELF_REVIEW" : "REVIEWER";

  // Atomic compare-and-swap first, as confirmHostedAction does: creating the
  // command before it let a rejection that won the swap leave a command
  // request behind that still ran.
  const claimed = await claimPendingHostedAction(action, approver, { ...prepared.where, ...actionScope }, "EXECUTING", {
    decisionSource: reviewDecisionSource,
  });
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingApproval"));
  }

  // Stable idempotency bridges retries/races to one durable CommandRequest.
  // Cross-user approval records CommandApproval + endpoint receipts atomically
  // so approved AI actions execute immediately instead of triggering a second /requests review.
  let request: Awaited<ReturnType<typeof createCommandRequest>>;
  try {
    request = await createCommandRequest(
      { ...commandRequestPayload, title: releasedAssistantTitle(commandRequestPayload.title, reviewDecisionSource), idempotencyKey: `ai-hosted-action:${actionId}` },
      {
        ...approver,
        currentTeamId: approver.currentTeamId ?? null,
      },
      undefined,
      (tx, commandRequestId) => linkHostedCommand(tx, action, prepared, commandRequestId),
      {
        origin: "AI_CHAT",
        reviewedCommand,
        recordEndpointReceipts: true,
        approveOnCreate: {
          approverId: approver.userId,
          decisionSource: reviewDecisionSource,
          comment: "Approved AI hosted action",
        },
      },
    );
  } catch (error) {
    return recordArtifactCreationError(action, error);
  }

  await auditUserAction(
    approver.userId,
    "ai.hosted-action.execute",
    {
      actionId,
      commandRequestId: request.id,
      actionType: action.actionType,
      decisionSource: reviewDecisionSource,
      ...commandDigest(commandRequestPayload.command),
    },
    undefined,
    action.teamId ?? approver.currentTeamId ?? null,
  );
  await persistHostedArtifact(action, commandArtifact(request));
}

export async function confirmHostedAction(
  actionId: string,
  requester: HostedActionSession,
  options?: ConfirmHostedActionOptions,
): Promise<HostedCommandDecisionResult | void> {
  const actionScope = requester.currentTeamId
    ? { teamId: requester.currentTeamId }
    : teamWhere(sessionForTeamScope(requester)!);
  const action = await prisma.aiHostedAction.findFirst({
    where: { id: actionId, requesterId: requester.userId, ...actionScope },
  });
  if (!action) throw new NotFoundError(t("backend.ai.actionNotFoundOrNotAuthorizedToConfirm"));
  if (options?.editedCommand !== undefined && action.actionType !== "execute_command") {
    throw new ValidationError(t("apiAiChat.editedCommandOnly"));
  }
  if (action.status !== "PENDING_APPROVAL") throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmation"));
  assertProposalFresh(action.createdAt);
  if (action.autoApproved) throw new BusinessError(t("backend.ai.autoApprovedActionsDoNotRequireManualConfirmation"));
  if (!isHostedActionType(action.actionType)) throw new BusinessError(t("backend.ai.unsupportedActionType"));
  if (
    SERVERLESS_ACTION_TYPES.has(action.actionType) &&
    action.actionType !== "run_playbook" &&
    action.actionType !== "manage_cron" &&
    action.actionType !== "create_automation_task"
  ) {
    throw new BusinessError(t("backend.ai.listQueryToolsDoNotRequireCreatingA"));
  }

  const rawParams = storedRecord(action.params);

  if (isProtectedConfigAction(action.actionType, rawParams) && options?.acknowledgeCritical !== true) {
    throw new BusinessError(t("backend.ai.criticalAckRequired"));
  }

  if (
    (action.actionType === "create_automation_task" ||
      action.actionType === "manage_cron" ||
      action.actionType === "run_playbook") &&
    action.effectiveRisk === "critical" &&
    options?.acknowledgeCritical !== true
  ) {
    throw new BusinessError(t("backend.ai.criticalAckRequired"));
  }

  if (action.actionType === "create_automation_task") {
    await executeConfirmedAutomationAction(action, requester, actionScope);
    return;
  }

  if (action.actionType === "manage_cron") {
    await executeConfirmedCronAction(action, requester, actionScope);
    return;
  }

  // Cross-module: run_playbook queues a real Playbook run (not an SSH CommandRequest).
  if (action.actionType === "run_playbook") {
    await runPlaybookHostedAction(action, requester, actionScope, rawParams);
    return;
  }

  const missing = missingHostedPermission(requester, action.actionType);
  if (missing) throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: missing }));
  if (!action.serverId) throw new BusinessError(t("backend.ai.noTargetVpsBoundCannotCreateCommandRequest"));

  const prepared = await prepareHostedCommand(action, rawParams, requester.userId, requester.currentTeamId, options?.editedCommand);
  const { payload: commandRequestPayload, params: effectiveParams, edited, reviewedCommand } = prepared;

  const serverRow = await prisma.server.findFirst({
    where: { id: action.serverId, teamId: action.teamId ?? requester.currentTeamId ?? null },
    select: { operatingSystem: true },
  });
  const assessment = classifyCommandRisk(
    commandRequestPayload.command,
    typeof serverRow?.operatingSystem === "string" ? serverRow.operatingSystem : "LINUX",
  );
  const effectiveRisk = configRiskFloor(
    action.actionType,
    effectiveParams,
    maxRiskLevel(action.riskLevel as CommandRiskLevel, assessment.level),
  );
  const riskReasons = withProtectedReason(action.actionType, effectiveParams, assessment.reasons);
  // The layered policy of every target of this action, strictest wins.
  const { policies } = await resolveHostedPolicies({
    serverIds: hostedActionTargetIds({ serverId: action.serverId, targetServerIds: action.targetServerIds, params: effectiveParams }),
    fresh: true,
  });
  const submitterMayExecute = sessionHasPermission(requester, "command:execute");
  const decision = decideCommandApproval({
    policies,
    origin: "AI_CHAT",
    riskLevel: effectiveRisk,
    denylisted: assessment.denylisted,
    submitterMayExecute,
    requestedReview: false,
  });
  const canSelfApprove = maySelfReviewCommands(requester, policies.commandSelfReview);
  const criticalNeedsAck = (assessment.denylisted || effectiveRisk === "critical") && options?.acknowledgeCritical !== true;
  const runInlineDirect = submitterMayExecute && !decision.requiresApproval && !criticalNeedsAck;
  const runInlineSelfReview = submitterMayExecute && decision.requiresApproval && canSelfApprove && !criticalNeedsAck;
  const willExecuteInline = runInlineDirect || runInlineSelfReview;
  const decisionSource: CommandDecisionSource | undefined = runInlineSelfReview
    ? "SELF_REVIEW"
    : runInlineDirect
      ? "REQUESTER_CONFIRMED"
      : undefined;

  // Atomic compare-and-swap: persist edited command + reclassified risk inside the claim itself.
  const claimed = await claimPendingHostedAction(
    action,
    requester,
    { ...prepared.where, ...actionScope },
    willExecuteInline ? "EXECUTING" : "APPROVED",
    {
      ...(edited ? { params: JSON.stringify(effectiveParams) } : {}),
      effectiveRisk,
      riskReasons,
      ...(decisionSource ? { decisionSource } : {}),
    },
  );
  if (claimed.count === 0) {
    throw new BusinessError(t("backend.ai.actionIsNotPendingConfirmationMayHaveJust"));
  }

  let request: Awaited<ReturnType<typeof createCommandRequest>>;
  try {
    request = await createCommandRequest(
      {
        ...commandRequestPayload,
        title: releasedAssistantTitle(commandRequestPayload.title, decisionSource),
        approvalRequired: !willExecuteInline,
        idempotencyKey: `ai-hosted-action:${actionId}`,
      },
      { ...requester, currentTeamId: requester.currentTeamId ?? null },
      undefined,
      (tx, commandRequestId) => linkHostedCommand(tx, action, prepared, commandRequestId),
      {
        origin: "AI_CHAT",
        reviewedCommand,
        recordEndpointReceipts: true,
        ...(runInlineSelfReview
          ? {
              approveOnCreate: {
                approverId: requester.userId,
                decisionSource: "SELF_REVIEW" as const,
                comment: "Confirmed and self-approved inline on AI assistant",
              },
            }
          : decisionSource
            ? { decisionSource }
            : {}),
      },
    );
  } catch (error) {
    await recordArtifactCreationError(action, error);
    return;
  }

  await auditUserAction(
    requester.userId,
    request.requiresApproval ? "ai.hosted-action.submit" : "ai.hosted-action.execute",
    {
      actionId,
      commandRequestId: request.id,
      actionType: action.actionType,
      effectiveRisk,
      decisionSource: decisionSource ?? null,
      requiresApproval: request.requiresApproval,
      edited,
      ...commandDigest(commandRequestPayload.command),
    },
    undefined,
    action.teamId ?? requester.currentTeamId ?? null,
  );
  await persistHostedArtifact(action, commandArtifact(request));
  return {
    executedInline: !request.requiresApproval,
    commandRequestId: request.id,
    requiresApproval: request.requiresApproval,
    status: request.requiresApproval ? "APPROVED" : "EXECUTING",
  };
}
