import type { AiAutomationMode, Prisma } from "@prisma/client";
import { commandContentSha256, type CommandReview } from "@/lib/command/service";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { AppError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getRuntimeSettingNumberStrict } from "@/lib/settings/runtime";
import { isRecord } from "@/lib/type-guards";
import { assertFrozenHostedEndpoints } from "./hosted-endpoint";
import { hostedEndpointChangedError } from "@/lib/command";
import { buildAssistantCommandRequestPayload } from "./hosted-helpers";
import { getToolByActionType } from "./hosted-tools";

type CommandCard = {
  id: string;
  conversationId: string;
  actionType: string;
  serverId: string | null;
  targetServerIds?: string[] | null;
  teamId: string | null;
  params: string;
};

/**
 * What the card says was reviewed can no longer be checked: it was proposed before reviews were recorded, or an
 * input of its digest (shell text, targets, rollout, command timeout) changed since. It never runs; its own code
 * lets the page offer a fresh assessment, as it does for an expired card.
 */
function reviewUnverifiableError() {
  return new AppError({ code: "PRECONDITION_FAILED", status: 422, message: t("backend.ai.proposalUnverifiable") });
}

export async function freezeCommandReview(payload: Parameters<typeof commandContentSha256>[0]): Promise<CommandReview> {
  const executionTimeoutMs = await getRuntimeSettingNumberStrict("runtime.commandExecutionTimeoutMs");
  return { sha256: commandContentSha256(payload, executionTimeoutMs), executionTimeoutMs };
}

/** An explicit requester edit replaces only the shell text, and only on a verifiable proposal. */
export async function prepareHostedCommand(
  action: CommandCard & { actionName: string },
  params: Record<string, unknown>, requesterId: string, currentTeamId?: string | null, editedCommand?: string,
) {
  const definition = getToolByActionType(action.actionType);
  if (!definition || !action.serverId) throw hostedEndpointChangedError();
  const review = params.reviewedCommand;
  if ((action.actionType === "execute_command") !== (review !== undefined)) throw reviewUnverifiableError();
  const tool = { ...definition, actionName: action.actionName };
  const input = { tool, userId: requesterId, serverId: action.serverId, teamId: action.teamId ?? currentTeamId ?? null };
  const payload = await buildAssistantCommandRequestPayload({ ...input, args: params });
  if (action.actionType !== "execute_command") return { payload, params, edited: false };

  if (!isRecord(review) || typeof review.executionTimeoutMs !== "number" || typeof review.sha256 !== "string" ||
      review.sha256 !== commandContentSha256(payload, review.executionTimeoutMs) ||
      params.serverId !== action.serverId || payload.serverIds[0] !== action.serverId ||
      JSON.stringify(action.targetServerIds ?? []) !== JSON.stringify(params.serverIds ?? []) ||
      params.canaryFirst !== payload.canaryFirst || params.maxConcurrency !== payload.maxConcurrency ||
      params.stopOnFailure !== payload.stopOnFailure ||
      review.executionTimeoutMs !== await getRuntimeSettingNumberStrict("runtime.commandExecutionTimeoutMs")) {
    throw reviewUnverifiableError();
  }
  let reviewedCommand: CommandReview = { sha256: review.sha256, executionTimeoutMs: review.executionTimeoutMs };
  const edited = editedCommand !== undefined && editedCommand !== payload.command;
  if (edited) {
    if (!editedCommand.trim() || editedCommand.length > 10_000 || editedCommand.includes("\0")) {
      throw new ValidationError(t("backend.ai.invalidActionParameters"));
    }
    const originalCommand = payload.command;
    payload.command = editedCommand;
    reviewedCommand = { ...reviewedCommand, sha256: commandContentSha256(payload, review.executionTimeoutMs) };
    params = { ...params, originalCommand, command: editedCommand, reviewedCommand };
    if (typeof params.commandOperatingSystem === "string") {
      params.commandRisk = classifyCommandRisk(editedCommand, params.commandOperatingSystem).level;
    }
  }
  // The compare-and-swap locks exactly the card used to build this request, including its policy target list.
  const where = {
    conversationId: action.conversationId, actionType: action.actionType, requesterId, teamId: action.teamId, serverId: action.serverId,
    targetServerIds: { equals: action.targetServerIds ?? [] }, params: action.params,
  };
  return { payload, params, edited, reviewedCommand, where };
}

/** Link under the same transaction as the command, receipts and endpoint check. A lost or changed card aborts it. */
export async function linkHostedCommand(
  tx: Prisma.TransactionClient, action: CommandCard, prepared: Awaited<ReturnType<typeof prepareHostedCommand>>,
  commandRequestId: string, modeAtDecision?: AiAutomationMode,
) {
  await assertFrozenHostedEndpoints(tx, action.serverId, prepared.params);
  const linked = await tx.aiHostedAction.updateMany({
    where: { id: action.id, ...prepared.where, ...(prepared.edited && { params: JSON.stringify(prepared.params) }),
      ...(prepared.reviewedCommand && { commandRequestId: null, status: { in: ["APPROVED", "EXECUTING"] } }) },
    data: { commandRequestId, modeAtDecision },
  });
  if (prepared.reviewedCommand && linked.count !== 1) throw hostedEndpointChangedError();
}
