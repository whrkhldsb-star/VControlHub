/**
 * Idempotent terminal outcome projection from CommandRequest -> AiHostedAction
 * and its paired `role: "tool"` AiMessage.
 *
 * Called best-effort after commit from ALL terminal CommandRequest paths:
 * - settleCommandRequest (normal execution completion / failure / cancel)
 * - cancelCommandRequest (pre-execution cancellation)
 * - reviewCommandRequest (reviewer rejection)
 * - recoverStaleRunningCommandRequests (stale executor loss)
 * - recoverInterruptedHostedActions (maintenance reconciliation)
 * - GET /api/ai/hosted-actions/[id] (on-demand read self-healing)
 */

import type { AiHostedActionStatus, CommandRequestStatus, Prisma } from "@prisma/client";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import {
  configChangeFromTrailer,
  configRollbackFromTrailer,
  parseConfigResultTrailer,
} from "./hosted-config-change";
import { parseStoredObject } from "./hosted-result-visibility";

export const CONFIG_ACTION_TYPES = new Set(["modify_config", "rollback_config"]);

/** Output a model sees of one target of a multi-target run. */
const MULTI_TARGET_TOOL_OUTPUT_CHARS = 1_000;

export type HostedRolloutSummary = {
  canaryFirst: boolean;
  maxConcurrency: number;
  stopOnFailure: boolean;
  haltReason: string | null;
  haltedAt: string | null;
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  running: number;
};

/** Canary / halt / skip counts of a command's targets (used for multi-target AI runs). */
export function summarizeRollout(
  command: { canaryFirst?: boolean | null; maxConcurrency?: number | null; stopOnFailure?: boolean | null; haltReason?: string | null; haltedAt?: Date | string | null },
  targets: ReadonlyArray<{ status: string; skipReason?: string | null }>,
): HostedRolloutSummary {
  const haltedAt = command.haltedAt instanceof Date ? command.haltedAt.toISOString() : command.haltedAt ?? null;
  return {
    canaryFirst: command.canaryFirst === true,
    maxConcurrency: typeof command.maxConcurrency === "number" ? command.maxConcurrency : 5,
    stopOnFailure: command.stopOnFailure === true,
    haltReason: command.haltReason ?? null,
    haltedAt,
    total: targets.length,
    completed: targets.filter((target) => target.status === "COMPLETED").length,
    failed: targets.filter((target) => target.status === "FAILED").length,
    skipped: targets.filter((target) => Boolean(target.skipReason)).length,
    running: targets.filter((target) => target.status === "RUNNING" || target.status === "APPROVED" || target.status === "CANCELLING").length,
  };
}

const logger = createLogger("ai:hosted-outcome");

export const NON_TERMINAL_ACTION_STATUSES: AiHostedActionStatus[] = [
  "PENDING_APPROVAL",
  "APPROVED",
  "EXECUTING",
];

function mapTerminalStatus(status: CommandRequestStatus): AiHostedActionStatus | null {
  switch (status) {
    case "COMPLETED":
      return "COMPLETED";
    case "FAILED":
      return "FAILED";
    case "CANCELLED":
      return "CANCELLED";
    case "REJECTED":
      return "REJECTED";
    default:
      return null;
  }
}

function parseRiskReasons(value: Prisma.JsonValue | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

async function upsertToolMessage(
  tx: Prisma.TransactionClient,
  action: { id: string; conversationId: string; toolCallId: string | null },
  outcome: Record<string, unknown>,
) {
  if (!action.toolCallId) return;
  const content = JSON.stringify({ actionId: action.id, ...outcome });
  const where = { conversationId: action.conversationId, role: "tool", toolCallId: action.toolCallId };
  const updated = await tx.aiMessage.updateMany({
    where: { ...where, id: action.id },
    data: { content },
  });
  if (updated.count) return;
  await tx.aiMessage.upsert({
    where: { id: action.id },
    update: { content },
    create: { ...where, id: action.id, content },
  });
}

/**
 * Project a terminal CommandRequest outcome back onto its linked AiHostedAction
 * and tool AiMessage. Idempotent and forward-only: never overwrites an already
 * terminal AiHostedAction and never throws into calling workers/routes.
 */
export async function projectCommandOutcomeToHostedAction(commandRequestId: string): Promise<boolean> {
  try {
    if (!prisma.commandRequest?.findUnique || !prisma.aiHostedAction?.findFirst) return false;

    const command = await prisma.commandRequest.findUnique({
      where: { id: commandRequestId },
      select: {
        id: true,
        status: true,
        command: true,
        teamId: true,
        requesterId: true,
        idempotencyKey: true,
        riskReasons: true,
        canaryFirst: true,
        maxConcurrency: true,
        stopOnFailure: true,
        haltReason: true,
        haltedAt: true,
        approvals: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { approved: true, comment: true },
        },
      },
    });
    if (!command) return false;

    const mappedStatus = mapTerminalStatus(command.status);
    if (!mappedStatus) return false;

    // Locate linked AiHostedAction FIRST with a lightweight query so ordinary non-AI
    // commands never load commandTarget stdout/stderr a second time.
    // compat(remove by 2027-03-31): commands created before hosted actions were linked by commandRequestId name the action in their idempotency key.
    const legacyActionId = command.idempotencyKey?.startsWith("ai-hosted-action:")
      ? command.idempotencyKey.slice("ai-hosted-action:".length)
      : command.idempotencyKey?.startsWith("ai-automation:")
        ? command.idempotencyKey.slice("ai-automation:".length)
        : null;

    const action = await prisma.aiHostedAction.findFirst({
      where: {
        OR: [
          { commandRequestId: command.id },
          ...(legacyActionId ? [{ id: legacyActionId }] : []),
        ],
        teamId: command.teamId,
      },
      select: {
        id: true,
        conversationId: true,
        toolCallId: true,
        requesterId: true,
        teamId: true,
        status: true,
        riskReasons: true,
        commandRequestId: true,
        completedAt: true,
        actionType: true,
        params: true,
        createdAt: true,
      },
    });
    if (!action) return false;
    // Never overwrite a card that is already terminal with its final result projected.
    if (!NON_TERMINAL_ACTION_STATUSES.includes(action.status)) return false;

    const targetDelegate = (prisma as unknown as {
      commandTarget?: { findMany?: (args: unknown) => Promise<unknown> };
    }).commandTarget;
    const rawTargets = targetDelegate?.findMany
      ? await prisma.commandTarget.findMany({
          where: { commandRequestId: command.id },
          orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
          select: {
            id: true,
            serverId: true,
            status: true,
            exitCode: true,
            stdout: true,
            stderr: true,
            finishedAt: true,
            outcomeUnknown: true,
            dispatchOrder: true,
            skipReason: true,
            server: { select: { id: true, name: true, host: true, teamId: true } },
          },
        })
      : [];
    const commandTargets = Array.isArray(rawTargets) ? rawTargets : [];

    // Re-check live requester authorization and sensitive-path policy before exposing output to the model.
    const combinedRiskReasons = [
      ...parseRiskReasons(action.riskReasons),
      ...parseRiskReasons(command.riskReasons),
    ];
    const sensitivePath = combinedRiskReasons.includes("high.sensitive_path");
    let requesterAuthorized = true;
    try {
      const targetServerIds = commandTargets
        .filter((target) => target.server.teamId === command.teamId)
        .map((target) => target.serverId);
      for (const serverId of targetServerIds) {
        const authz = await assertRequesterMayExecuteCommand(
          action.requesterId,
          action.teamId,
          serverId,
          { requireExecutePermission: false },
        );
        if (!authz.ok) {
          requesterAuthorized = false;
          break;
        }
      }
    } catch {
      requesterAuthorized = false;
    }

    const redactOutput = !requesterAuthorized || sensitivePath;
    const scopedTargets = commandTargets.filter((target) => target.server.teamId === command.teamId);
    const multiTarget = scopedTargets.length > 1;
    const targetSummaries = scopedTargets
      .map((target) => ({
        targetId: target.id,
        serverId: target.serverId,
        serverName: target.server.name,
        status: target.status,
        exitCode: target.exitCode,
        outcomeUnknown: target.outcomeUnknown,
        stdout: redactOutput ? null : maskCommandOutput(target.stdout, 5_000),
        stderr: redactOutput ? null : maskCommandOutput(target.stderr, 2_000),
        ...(multiTarget ? { dispatchOrder: target.dispatchOrder ?? 0, skipReason: target.skipReason ?? null } : {}),
      }));
    const rollout = multiTarget ? summarizeRollout(command, scopedTargets) : null;

    // Config changes: the digests and backup id come from the script's structured trailer (never content).
    const configAction = CONFIG_ACTION_TYPES.has(action.actionType ?? "");
    const actionParams = configAction ? parseStoredObject(action.params) : {};
    const trailer = configAction ? parseConfigResultTrailer(scopedTargets[0]?.stdout ?? null) : null;
    const configChange = action.actionType === "modify_config"
      ? configChangeFromTrailer(actionParams, trailer, mappedStatus)
      : null;
    const rollbackResult = action.actionType === "rollback_config"
      ? configRollbackFromTrailer(action.id, actionParams, trailer, action.createdAt instanceof Date ? action.createdAt : new Date())
      : null;

    const firstTarget = targetSummaries[0];
    const rejectionComment = command.approvals[0] && !command.approvals[0].approved
      ? command.approvals[0].comment
      : null;

    const executed = command.status === "COMPLETED" || command.status === "FAILED";
    const errorMessage =
      mappedStatus === "COMPLETED"
        ? null
        : mappedStatus === "REJECTED"
          ? rejectionComment || "Command request was rejected by reviewer"
          : mappedStatus === "CANCELLED"
            ? "Command request was cancelled"
            : firstTarget?.stderr?.trim() || `Command exited with code ${firstTarget?.exitCode ?? 255}`;

    const resultPayload: Record<string, unknown> = {
      commandRequestId: command.id,
      requiresApproval: false,
      executed,
      status: mappedStatus,
      // A config program carries the compressed new content; the request itself keeps it, the card does not.
      command: configAction ? null : command.command,
      exitCode: firstTarget?.exitCode ?? null,
      stdout: redactOutput ? null : (firstTarget?.stdout ?? null),
      stderr: redactOutput ? null : (firstTarget?.stderr ?? null),
      targets: targetSummaries,
      ...(rollout ? { rollout } : {}),
      ...(configChange ? { configChange } : {}),
      ...(rollbackResult ? { rollback: rollbackResult } : {}),
      ...(redactOutput ? { redacted: true, redactReason: sensitivePath ? "sensitive_path" : "authorization_changed" } : {}),
    };

    // What the model reads back. A config change is summarized by its digests and backup id: the program and
    // the (compressed) new content stay out of the tool message, as the file's old content always does.
    const toolOutcome: Record<string, unknown> = {
      success: mappedStatus === "COMPLETED",
      executed,
      retryable: false,
      status: mappedStatus,
      commandRequestId: command.id,
      ...(configAction ? {} : { command: command.command }),
      exitCode: firstTarget?.exitCode ?? null,
      ...(configChange ? { configChange } : {}),
      ...(rollbackResult ? { rollback: rollbackResult } : {}),
      ...(redactOutput
        ? { redacted: true, note: sensitivePath ? "Output withheld from AI model because command touched a sensitive path." : "Output withheld because caller permissions changed." }
        : configAction
          ? { stderr: maskCommandOutput(firstTarget?.stderr ?? "", 1_000) ?? "" }
          : { stdout: firstTarget?.stdout ?? "", stderr: firstTarget?.stderr ?? "" }),
      ...(rollout
        ? {
            rollout,
            targets: targetSummaries.map((target) => ({
              serverId: target.serverId,
              serverName: target.serverName,
              status: target.status,
              exitCode: target.exitCode,
              skipReason: "skipReason" in target ? target.skipReason : null,
              ...(redactOutput
                ? {}
                : {
                    stdout: maskCommandOutput(target.stdout ?? "", MULTI_TARGET_TOOL_OUTPUT_CHARS) ?? "",
                    stderr: maskCommandOutput(target.stderr ?? "", MULTI_TARGET_TOOL_OUTPUT_CHARS) ?? "",
                  }),
            })),
          }
        : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    };

    const now = new Date();
    const projected = await prisma.$transaction(async (tx) => {
      // Lock parent conversation row first (same lock order as clear/delete).
      const [conv] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT c.id FROM ai_conversations c
        JOIN ai_hosted_actions a ON a."conversationId" = c.id
        WHERE a.id = ${action.id}
        FOR SHARE OF c
      `;
      if (!conv) return false;
      const claimed = await tx.aiHostedAction.updateMany({
        where: { id: action.id, status: { in: NON_TERMINAL_ACTION_STATUSES } },
        data: {
          status: mappedStatus,
          commandRequestId: command.id,
          result: JSON.stringify(resultPayload),
          errorMessage: errorMessage ? errorMessage.slice(0, 2000) : null,
          completedAt: now,
        },
      });
      if (claimed.count === 0) return false;
      await upsertToolMessage(tx, action, toolOutcome);
      return true;
    });

    return projected;
  } catch (error) {
    logger.warn("projectCommandOutcomeToHostedAction failed", {
      commandRequestId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
