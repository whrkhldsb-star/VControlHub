import type { CommandRequestStatus } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { decideCommandApproval } from "@/lib/command/approval-policy";
import { maySelfReviewCommands } from "@/lib/command/review-scope";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { chatLogger, SSE_HEARTBEAT_INTERVAL_MS, type DisclosureScope, type HostedToolInput, type ToolResult } from "./chat-turn";
import { requiresConfigExplicitAck } from "./config-write-policy";
import { autoDeclineReasonForCard, decideAiAutoExecution } from "./execution-mode";
import { normalizeHostedRollout } from "./hosted-helpers";
import { projectCommandOutcomeToHostedAction } from "./hosted-outcome";
import { hostedActionTargetIds, resolveHostedPolicies } from "./hosted-policy";
import { executeAutoHostedCommandAction, type createHostedAction } from "./hosted-service";
import { collectHostedActionServerIds, publicHostedParams } from "./hosted-snapshot";
import type { HostedTool } from "./hosted-tools";
import { countTurnAutomaticMutations } from "./turn-budget";

const TERMINAL_COMMAND_STATUSES = new Set<CommandRequestStatus>([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REJECTED",
]);
const INLINE_POLL_INTERVAL_MS = 1_000;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForInlineCommandTerminal(input: {
  commandRequestId: string;
  deadlineMs: number;
  signal: AbortSignal;
  revalidate: () => Promise<void>;
  sendComment: (comment: string) => void;
}): Promise<CommandRequestStatus | null> {
  let lastHeartbeat = Date.now();
  while (Date.now() < input.deadlineMs) {
    input.signal.throwIfAborted();
    const row = await prisma.commandRequest.findUnique({
      where: { id: input.commandRequestId },
      select: { status: true },
    });
    if (!row) return null;
    if (TERMINAL_COMMAND_STATUSES.has(row.status)) {
      return row.status;
    }
    if (Date.now() - lastHeartbeat >= SSE_HEARTBEAT_INTERVAL_MS) {
      input.sendComment("keepalive");
      lastHeartbeat = Date.now();
    }
    const remaining = input.deadlineMs - Date.now();
    if (remaining <= 0) break;
    await sleepWithAbort(Math.min(INLINE_POLL_INTERVAL_MS, remaining), input.signal);
    await input.revalidate();
  }
  const finalRow = await prisma.commandRequest.findUnique({
    where: { id: input.commandRequestId },
    select: { status: true },
  });
  return finalRow && TERMINAL_COMMAND_STATUSES.has(finalRow.status) ? finalRow.status : null;
}

type HostedChange = {
  action: Awaited<ReturnType<typeof createHostedAction>>;
  tool: HostedTool;
  toolCallId: string;
  dispatchSession: SessionPayload;
  params: Record<string, unknown>;
  scope: DisclosureScope;
  revalidate: () => Promise<void>;
  markAnswered: () => void;
};

export async function dispatchHostedChange(input: HostedToolInput, change: HostedChange): Promise<ToolResult> {
  const { action, tool, toolCallId, dispatchSession, params, scope, revalidate, markAnswered } = change;
  const submitterMayExecute = sessionHasPermission(dispatchSession, "command:execute");
  // The layered policy (and target ceiling) of THIS action's servers, not the stream's defaults.
  const targetIds = hostedActionTargetIds({ serverId: action.serverId, targetServerIds: action.targetServerIds, params });
  const actionPolicies = targetIds.length > 0
    ? (await resolveHostedPolicies({ serverIds: targetIds, fresh: true })).policies
    : input.policies;
  // The turn's budget is counted durably against its real user message: a continuation of the same
  // turn spends from what earlier streams already used, not from a fresh in-memory counter.
  const spentThisTurn = input.automationMode === "AUTO" || input.automationMode === "FULL_AUTO"
    ? Math.max(input.mutatingStepsRef.count, await countTurnAutomaticMutations(prisma, input.conversationId, input.userMessageId))
    : input.mutatingStepsRef.count;
  const autoDecision = decideAiAutoExecution({
    effectiveMode: input.automationMode,
    actionType: tool.actionType,
    effectiveRisk: action.effectiveRisk,
    denylisted: action.denylisted,
    policies: actionPolicies,
    submitterMayExecute,
    targetServerId: action.serverId,
    targetServerIds: targetIds,
    // Every multi-server run is decided with the rollout it will get: the staged default (canary first, stop on
    // failure) when the model left the flags out, so an omitted optional flag never bounces Auto / Full auto.
    ...(Array.isArray(params.serverIds) || targetIds.length > 1 ? { rollout: normalizeHostedRollout(params, targetIds.length) } : {}),
    requiresExplicitAck: requiresConfigExplicitAck(tool.actionType, params),
    pinnedServerIds: input.pinnedServerIds,
    hasSelectedCustomer: Boolean(dispatchSession.currentTeamId),
    mutatingStepsThisTurn: spentThisTurn,
  });

  if (autoDecision.autoRun) {
    const stepIndexBefore = spentThisTurn;
    input.mutatingStepsRef.count = spentThisTurn + 1;
    const { commandRequestId, requiresApproval } = await executeAutoHostedCommandAction({
      action,
      session: dispatchSession,
      streamStartMode: input.automationMode,
      streamStartPinnedServerIds: input.pinnedServerIds,
      mutatingStepsThisTurn: stepIndexBefore,
      userMessageId: input.userMessageId,
      decisionSource: autoDecision.decisionSource,
      effectiveRisk: action.effectiveRisk,
      riskReasons: action.riskReasons,
      denylisted: action.denylisted,
    });
    if (requiresApproval) {
      const awaitingOutcome = {
        success: false,
        executed: false,
        retryable: false,
        status: "AWAITING_REVIEW",
        commandRequestId,
        requiresApproval: true,
      };
      input.send({
        type: "tool_execution",
        toolCallId,
        actionId: action.id,
        commandRequestId,
        phase: "awaiting_review",
        requiresApproval: true,
        commandRisk: params.commandRisk,
        effectiveRisk: action.effectiveRisk,
        decisionSource: autoDecision.decisionSource,
      });
      markAnswered();
      return {
        toolCallId,
        toolName: tool.name,
        result: awaitingOutcome,
        needsApproval: true,
        actionId: action.id,
      };
    }
    input.send({
      type: "tool_execution",
      toolCallId,
      actionId: action.id,
      commandRequestId,
      phase: "running",
      commandRisk: params.commandRisk,
      effectiveRisk: action.effectiveRisk,
      decisionSource: autoDecision.decisionSource,
    });
    const perCallDeadline = Math.min(
      Date.now() + input.inlineWaitSeconds * 1_000,
      input.turnWaitDeadlineMs,
    );
    const terminalStatus = await waitForInlineCommandTerminal({
      commandRequestId,
      deadlineMs: perCallDeadline,
      signal: input.signal,
      revalidate,
      sendComment: input.sendComment,
    });
    if (terminalStatus) {
      await input.checkContext();
      await projectCommandOutcomeToHostedAction(commandRequestId);
      const toolMsg = await prisma.aiMessage.findUnique({
        where: { id: action.id },
        select: { content: true },
      });
      let projected: Record<string, unknown> = {
        success: terminalStatus === "COMPLETED",
        executed: terminalStatus === "COMPLETED" || terminalStatus === "FAILED",
        status: terminalStatus,
        commandRequestId,
      };
      if (toolMsg?.content) {
        try {
          const parsedOutcome = JSON.parse(toolMsg.content) as Record<string, unknown>;
          if (parsedOutcome && typeof parsedOutcome === "object") projected = parsedOutcome;
        } catch {
          // keep fallback summary
        }
      }
      scope.serverIds = collectHostedActionServerIds({ ...action, result: JSON.stringify(projected) });
      await input.checkContext();
      const ok = projected.success === true;
      input.send({
        type: "tool_execution",
        toolCallId,
        actionId: action.id,
        commandRequestId,
        phase: ok ? "completed" : "failed",
        exitCode: typeof projected.exitCode === "number" ? projected.exitCode : null,
      });
      input.send({
        type: "tool_result",
        toolCallId,
        success: ok,
        data: projected,
        actionId: action.id,
      });
      markAnswered();
      return {
        toolCallId,
        toolName: tool.name,
        result: projected,
        needsApproval: false,
        actionId: action.id,
      };
    }
    // Timed out waiting inline: report running state truthfully without fake success.
    const pendingOutcome = {
      success: false,
      executed: true,
      pending: true,
      retryable: false,
      status: "RUNNING",
      commandRequestId,
    };
    input.send({
      type: "tool_execution",
      toolCallId,
      actionId: action.id,
      commandRequestId,
      phase: "timeout",
    });
    markAnswered();
    return {
      toolCallId,
      toolName: tool.name,
      result: pendingOutcome,
      needsApproval: true,
      actionId: action.id,
    };
  }

  // Why Auto / Full auto did not run this by itself: said on the card, and kept with the action so the card
  // still says it when the transcript is read again. A conversation in Confirm mode has nothing to explain.
  const autoDeclineReason = autoDeclineReasonForCard({
    decision: autoDecision,
    effectiveMode: input.automationMode,
    requestedMode: input.requestedMode ?? input.automationMode,
  });
  const cardParams = autoDeclineReason ? { ...params, autoDeclineReason } : params;
  if (autoDeclineReason) {
    try {
      await prisma.aiHostedAction.updateMany({
        where: { id: action.id, status: "PENDING_APPROVAL" },
        data: { params: JSON.stringify(cardParams) },
      });
    } catch (recordError) {
      // The explanation is a convenience: the card itself is already written.
      chatLogger.warn("failed to record why an action was not run automatically", {
        actionId: action.id,
        error: recordError instanceof Error ? recordError.message : String(recordError),
      });
    }
  }

  const approvalCheck = decideCommandApproval({
    policies: actionPolicies,
    origin: "AI_CHAT",
    riskLevel: action.effectiveRisk,
    denylisted: action.denylisted,
    submitterMayExecute,
    requestedReview: false,
  });
  const canSelfApprove = maySelfReviewCommands(dispatchSession, actionPolicies.commandSelfReview);
  const willExecuteInline =
    submitterMayExecute &&
    (!approvalCheck.requiresApproval || canSelfApprove);

  await input.checkContext();
  markAnswered();
  input.send({
    type: "tool_approval_needed",
    createdAt: action.createdAt,
    toolCallId,
    actionId: action.id,
    actionName: tool.actionName,
    actionType: tool.actionType,
    // The tool's own minimum, as the card stores it: the page tells it apart from a protected file's floor.
    riskLevel: tool.riskLevel,
    effectiveRisk: action.effectiveRisk,
    riskReasons: action.riskReasons,
    denylisted: action.denylisted,
    requiresCriticalAck: action.denylisted || action.effectiveRisk === "critical",
    willExecuteInline,
    ...(autoDeclineReason ? { autoDeclineReason } : {}),
    params: publicHostedParams(cardParams),
    server: action.server ? { name: action.server.name, host: action.server.host } : null,
  });
  return {
    toolCallId,
    toolName: tool.name,
    result: t("apiAiChat.waitingForApproval", input.locale),
    needsApproval: true,
    actionId: action.id,
  };
}
