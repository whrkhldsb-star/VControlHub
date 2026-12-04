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
import { sessionHasPermission } from "@/lib/auth/authorization";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { serverTeamWhere, teamWhere } from "@/lib/auth/team-scope";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { COMMAND_DETAIL_OUTPUT_TAIL_CHARS, fetchTargetOutputTails } from "@/lib/command/target-output";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { configChangeFromTrailer, configRollbackFromTrailer, parseConfigResultTrailer } from "./hosted-config-change";
import { ASSISTANT_ORIGIN_SELECT, disclosureCapabilityForAction, loadActionDisclosure, reprojectStoredQueryResult } from "./hosted-disclosure";
import { type HostedActionSession, sessionForTeamScope } from "./hosted-helpers";
import { sanitizeHostedActionForVisibleServers, visibleTrafficSummary } from "./hosted-snapshot";

const CONFIG_ACTION_TYPES = new Set(["modify_config", "rollback_config"]);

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

const TERMINAL_COMMAND_STATUSES = new Set<CommandRequestStatus>([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REJECTED",
]);

const NON_TERMINAL_ACTION_STATUSES: AiHostedActionStatus[] = [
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

function parseStoredObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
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
    const commandDelegate = (prisma as unknown as {
      commandRequest?: { findUnique?: (args: unknown) => Promise<unknown> };
      aiHostedAction?: { findFirst?: (args: unknown) => Promise<unknown> };
    }).commandRequest;
    const hostedDelegate = (prisma as unknown as {
      aiHostedAction?: { findFirst?: (args: unknown) => Promise<unknown> };
    }).aiHostedAction;
    if (!commandDelegate?.findUnique || !hostedDelegate?.findFirst) return false;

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
    if (!command || !TERMINAL_COMMAND_STATUSES.has(command.status)) return false;

    const mappedStatus = mapTerminalStatus(command.status);
    if (!mappedStatus) return false;

    // Locate linked AiHostedAction FIRST with a lightweight query so ordinary non-AI
    // commands never load commandTarget stdout/stderr a second time.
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

/** Fields of a stored result a partially visible action may still show: identifiers and outcome, never content. */
const PARTIAL_RESULT_FIELDS = [
  "commandRequestId", "requiresApproval", "executed", "status", "kind", "scheduledTaskId", "scheduleType", "playbookId", "runId",
] as const;
/** Fields of one visible target (its own output stays: the viewer may see that server). */
const PARTIAL_TARGET_FIELDS = [
  "targetId", "serverId", "serverName", "status", "exitCode", "outcomeUnknown", "dispatchOrder", "skipReason", "stdout", "stderr",
] as const;

function pickFields(source: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of fields) if (Object.hasOwn(source, field)) picked[field] = source[field];
  return picked;
}

/** Rollout totals of the visible targets only; free-text halt details may name hidden servers and are dropped. */
function visibleRolloutSummary(rollout: unknown, targets: ReadonlyArray<Record<string, unknown>>) {
  const settings = rollout && typeof rollout === "object" && !Array.isArray(rollout) ? rollout as Record<string, unknown> : {};
  return {
    canaryFirst: settings.canaryFirst === true,
    maxConcurrency: typeof settings.maxConcurrency === "number" ? settings.maxConcurrency : 5,
    stopOnFailure: settings.stopOnFailure === true,
    haltReason: null,
    haltedAt: null,
    total: targets.length,
    completed: targets.filter((target) => target.status === "COMPLETED").length,
    failed: targets.filter((target) => target.status === "FAILED").length,
    skipped: targets.filter((target) => Boolean(target.skipReason)).length,
    running: targets.filter((target) => target.status === "RUNNING" || target.status === "APPROVED" || target.status === "CANCELLING").length,
  };
}

/**
 * Project a stored action result for a viewer who may see only `visibleServerIds` of its targets.
 *
 * When anything of the action is hidden (the caller says so with `allVisible: false`, the default, or a stored
 * target is outside the visible set) the result is rebuilt from an explicit allowlist: identifiers, outcome and the
 * visible targets with their own output. The command text (a second copy of what the card's params withhold), the
 * first target's exit code and output, and rollout totals over hidden targets are never copied; totals are
 * recomputed from the visible targets. Inventory listings keep their visible entries.
 */
export function sanitizeStoredActionResult(
  rawResult: string | null | undefined,
  visibleServerIds: ReadonlySet<string> | null,
  actionType?: string,
  options?: { allVisible?: boolean },
): string | null {
  if (!rawResult) return rawResult ?? null;
  if (visibleServerIds === null) return rawResult;
  const parsed = parseStoredObject(rawResult);
  if (!visibleTrafficSummary(rawResult, visibleServerIds, actionType)) return JSON.stringify({ redacted: true });
  // Safe queries can return arbitrary objects, arrays, or legacy malformed
  // text. When no target is visible, never copy the opaque result or errors.
  if (visibleServerIds.size === 0) return JSON.stringify({
    ...(typeof parsed.commandRequestId === "string" ? { commandRequestId: parsed.commandRequestId } : {}),
    ...(typeof parsed.status === "string" && ["COMPLETED", "FAILED", "REJECTED", "CANCELLED"].includes(parsed.status) ? { status: parsed.status } : {}),
    stdout: null, stderr: null, redacted: true,
  });
  if (!Object.keys(parsed).length) return JSON.stringify({ redacted: true });
  const partial = options?.allVisible !== true;
  const rawTargets = Array.isArray(parsed.targets) ? parsed.targets : null;
  if (rawTargets) {
    const visibleTargets = rawTargets.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const target = entry as Record<string, unknown>;
      return typeof target.serverId === "string" && visibleServerIds.has(target.serverId) ? [target] : [];
    });
    if (!partial && visibleTargets.length === rawTargets.length) return rawResult;
    const projected: Record<string, unknown> = {
      ...pickFields(parsed, PARTIAL_RESULT_FIELDS),
      targets: visibleTargets.map((target) => pickFields(target, PARTIAL_TARGET_FIELDS)),
      ...(parsed.rollout !== undefined ? { rollout: visibleRolloutSummary(parsed.rollout, visibleTargets) } : {}),
      stdout: null,
      stderr: null,
      redacted: true,
    };
    return JSON.stringify(projected);
  }
  const hasServerList = Array.isArray(parsed.servers) ||
    (parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data) && Array.isArray((parsed.data as Record<string, unknown>).servers));
  if (!hasServerList) {
    if (!partial) return rawResult;
    return JSON.stringify({ ...pickFields(parsed, PARTIAL_RESULT_FIELDS), stdout: null, stderr: null, redacted: true });
  }
  const next: Record<string, unknown> = { ...parsed };
  const filterServerList = (rawServers: unknown[]): { filtered: unknown[]; changed: boolean } => {
    let changed = false;
    const filtered = rawServers.filter((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        changed = true;
        return false;
      }
      const sid = typeof (entry as Record<string, unknown>).id === "string"
        ? ((entry as Record<string, unknown>).id as string)
        : null;
      if (!sid || !visibleServerIds.has(sid)) {
        changed = true;
        return false;
      }
      return true;
    });
    return { filtered, changed };
  };
  if (Array.isArray(parsed.servers)) {
    const { filtered, changed } = filterServerList(parsed.servers);
    next.servers = filtered;
    if (changed) next.redacted = true;
  }
  if (parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)) {
    const dataObj = parsed.data as Record<string, unknown>;
    if (Array.isArray(dataObj.servers)) {
      const { filtered, changed } = filterServerList(dataObj.servers);
      next.data = { ...dataObj, servers: filtered };
      if (changed) next.redacted = true;
    }
  }
  return JSON.stringify(next);
}

/** What a decision response says about another user's card: its id and outcome, nothing of its targets or content. */
export type HostedDecisionReceipt = { id: string; status: string };

type ViewerProjectable = {
  id: string;
  status: string;
  messageId?: string;
  message?: unknown;
  requesterId?: string;
  teamId?: string | null;
  serverId?: string | null;
  targetServerIds?: string[];
  params?: string;
  result?: string | null;
  actionType?: string;
  errorMessage?: string | null;
};

/**
 * Project a hosted action for the viewer of a mutation response (a decision, a rollback proposal): the same
 * live-authorized predicate as every read. Another user's card (an approver deciding a requester's card) is answered
 * with an allowlisted receipt — never its server, targets, params or result.
 */
export async function projectHostedActionForViewer<T extends ViewerProjectable>(
  action: T,
  session: HostedActionSession,
): Promise<T | HostedDecisionReceipt> {
  if (action.requesterId && action.requesterId !== session.userId) return { id: action.id, status: action.status };
  // The loaded parent is an authorization input, never part of the decision DTO.
  const { message: _origin, ...fields } = action;
  if (typeof action.params !== "string" || typeof action.actionType !== "string") return fields as T;
  const normalized = {
    ...fields,
    params: action.params,
    actionType: action.actionType,
    teamId: action.teamId ?? null,
    serverId: action.serverId ?? null,
    result: action.result ?? null,
  };
  const message = action.messageId ? await prisma.aiMessage.findFirst({ where: { id: action.messageId, role: "assistant" }, select: ASSISTANT_ORIGIN_SELECT }) : undefined;
  const disclosure = await loadActionDisclosure(session, { ...normalized, message: message ?? (action.messageId ? {} : undefined) });
  const projected = disclosure.allVisible
    ? { ...normalized, result: reprojectStoredQueryResult(normalized.actionType, normalized.result, session) ?? null }
    : { ...normalized, ...(disclosure.sourceHidden && { commandRequestId: null }), errorMessage: null, result: disclosure.allowed ? sanitizeStoredActionResult(normalized.result, disclosure.visible, normalized.actionType, { allVisible: false }) : null };
  return sanitizeHostedActionForVisibleServers(projected, disclosure.visible, disclosure.allowed) as unknown as T;
}

/**
 * Requester-scoped live status + bounded masked output for a single hosted
 * action, used by GET /api/ai/hosted-actions/[id] to poll inline execution.
 */
export async function getHostedActionLiveStatus(actionId: string, session: HostedActionSession) {
  const teamScope = sessionForTeamScope(session);
  if (!teamScope) return null;
  const actionScope = session.currentTeamId
    ? { teamId: session.currentTeamId }
    : teamWhere(teamScope);
  const action = await prisma.aiHostedAction.findFirst({
    where: {
      id: actionId,
      requesterId: session.userId,
      ...actionScope,
    },
    select: {
      id: true,
      conversationId: true,
      messageId: true,
      message: { select: ASSISTANT_ORIGIN_SELECT },
      toolCallId: true,
      serverId: true,
      targetServerIds: true,
      teamId: true,
      actionType: true,
      actionName: true,
      params: true,
      status: true,
      riskLevel: true,
      effectiveRisk: true,
      riskReasons: true,
      decisionSource: true,
      modeAtDecision: true,
      commandRequestId: true,
      autoApproved: true,
      result: true,
      errorMessage: true,
      createdAt: true,
      approvedAt: true,
      executedAt: true,
      completedAt: true,
    },
  });
  if (!action) return null;

  // The shared predicate: a command action's output and targets need read AND connect on each target.
  const disclosure = await loadActionDisclosure(session, action);
  const canReadAction = disclosure.allowed;
  const canReadServers = canReadAction && sessionHasPermission(session, "server:read");
  const visibleServerIds = new Set<string>(disclosure.visible);
  const allTargetsVisible = disclosure.allVisible;
  const targetGrant = disclosureCapabilityForAction(action.actionType) === "connect"
    ? { AND: [serverTeamWhere(teamScope), serverTeamWhere(teamScope, "connect")] }
    : serverTeamWhere(teamScope);

  const storedResult = parseStoredObject(action.result);
  const linkedCommandId =
    action.commandRequestId ??
    (typeof storedResult.commandRequestId === "string" ? storedResult.commandRequestId : null);

  let command: {
    id: string;
    status: CommandRequestStatus;
    command: string;
    origin: string | null;
    riskLevel: string | null;
    decisionSource: string | null;
    /** A config program (it carries the compressed content): the page shows the path instead. */
    commandHidden?: boolean;
    rollout: HostedRolloutSummary | null;
    targets: Array<{
      id: string;
      serverId: string;
      serverName: string | null;
      status: CommandRequestStatus;
      exitCode: number | null;
      outcomeUnknown: boolean;
      stdout: string | null;
      stderr: string | null;
      finishedAt: string | null;
      dispatchOrder: number;
      skipReason: string | null;
    }>;
  } | null = null;

  if (linkedCommandId && !disclosure.sourceHidden) {
    // Self-heal projection if CommandRequest reached a terminal state before this poll.
    if (NON_TERMINAL_ACTION_STATUSES.includes(action.status)) {
      await projectCommandOutcomeToHostedAction(linkedCommandId);
    }
    const cmdRow = await prisma.commandRequest.findFirst({
      where: {
        id: linkedCommandId,
        teamId: action.teamId,
        requesterId: session.userId,
      },
      select: {
        id: true,
        status: true,
        command: true,
        origin: true,
        riskLevel: true,
        decisionSource: true,
        canaryFirst: true,
        maxConcurrency: true,
        stopOnFailure: true,
        haltReason: true,
        haltedAt: true,
        targets: {
          // Output tails are read only for targets the viewer may still read and connect to.
          where: canReadServers ? { server: targetGrant } : { id: { in: [] } },
          orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
          select: {
            id: true,
            serverId: true,
            status: true,
            exitCode: true,
            outcomeUnknown: true,
            finishedAt: true,
            dispatchOrder: true,
            skipReason: true,
            server: { select: { name: true, teamId: true } },
          },
        },
      },
    });
    if (cmdRow) {
      const visibleTargets = canReadServers
        ? cmdRow.targets.filter((target) => target.server.teamId === action.teamId)
        : [];
      for (const target of visibleTargets) visibleServerIds.add(target.serverId);
      const tails = canReadServers && visibleTargets.length > 0
        ? await fetchTargetOutputTails(
            visibleTargets.map((target) => target.id),
            teamScope,
            COMMAND_DETAIL_OUTPUT_TAIL_CHARS,
          )
        : new Map();
      const configAction = CONFIG_ACTION_TYPES.has(action.actionType);
      const configPath = configAction ? parseStoredObject(action.params).configPath : null;
      command = {
        id: cmdRow.id,
        status: cmdRow.status,
        command: !canReadServers || !allTargetsVisible ? "" : configAction ? (typeof configPath === "string" ? configPath : "") : cmdRow.command,
        ...(configAction ? { commandHidden: true } : {}),
        origin: cmdRow.origin,
        riskLevel: cmdRow.riskLevel,
        decisionSource: cmdRow.decisionSource,
        // Totals over the visible targets; halt details (free text that may name a hidden target) only when all are visible.
        rollout: visibleTargets.length > 1
          ? summarizeRollout(allTargetsVisible ? cmdRow : { ...cmdRow, haltReason: null, haltedAt: null }, visibleTargets)
          : null,
        targets: visibleTargets.map((target) => {
          const tail = tails.get(target.id);
          return {
            id: target.id,
            serverId: target.serverId,
            serverName: target.server.name,
            status: target.status,
            exitCode: target.exitCode,
            outcomeUnknown: target.outcomeUnknown,
            stdout: maskCommandOutput(tail?.stdout ?? null, 5_000),
            stderr: maskCommandOutput(tail?.stderr ?? null, 2_000),
            finishedAt: target.finishedAt ? target.finishedAt.toISOString() : null,
            dispatchOrder: typeof target.dispatchOrder === "number" ? target.dispatchOrder : 0,
            skipReason: target.skipReason ?? null,
          };
        }),
      };
    }
  }

  // Reload the action if projection just transitioned it to terminal.
  const latest =
    linkedCommandId && !disclosure.sourceHidden && NON_TERMINAL_ACTION_STATUSES.includes(action.status)
      ? (await prisma.aiHostedAction.findUnique({ where: { id: action.id } })) ?? action
      : action;

  const effectiveVisibleIds = canReadServers ? visibleServerIds : new Set<string>();
  const shouldFilterStoredResult = !canReadAction || !allTargetsVisible || Boolean(linkedCommandId);
  // Never serialize the parent disclosure envelope: it names protected source IDs.
  const { message: _origin, ...latestFields } = { ...latest, message: action.message };
  const sanitizedLatest = shouldFilterStoredResult
    ? {
        ...latestFields,
        ...(disclosure.sourceHidden && { commandRequestId: null }),
         ...(!canReadAction || !allTargetsVisible || (linkedCommandId && !canReadServers) ? { errorMessage: null } : {}),
        result: disclosure.sourceHidden ? null : sanitizeStoredActionResult(
          latest.result,
          effectiveVisibleIds,
          latest.actionType,
          { allVisible: canReadAction && allTargetsVisible },
        ),
      }
    : { ...latestFields, result: reprojectStoredQueryResult(latest.actionType, latest.result, session) ?? null };

  return {
    action: sanitizeHostedActionForVisibleServers(sanitizedLatest, effectiveVisibleIds, canReadAction),
    command,
  };
}
