import type { CommandRequestStatus } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, teamWhere } from "@/lib/auth/team-scope";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { COMMAND_DETAIL_OUTPUT_TAIL_CHARS, fetchTargetOutputTails } from "@/lib/command/target-output";
import { prisma } from "@/lib/db";
import {
  ASSISTANT_ORIGIN_SELECT,
  disclosureCapabilityForAction,
  loadActionDisclosure,
  reprojectStoredQueryResult,
} from "./hosted-disclosure";
import { type HostedActionSession, sessionForTeamScope } from "./hosted-helpers";
import { sanitizeHostedActionForVisibleServers } from "./hosted-snapshot";
import {
  CONFIG_ACTION_TYPES,
  type HostedRolloutSummary,
  summarizeRollout,
  NON_TERMINAL_ACTION_STATUSES,
  projectCommandOutcomeToHostedAction,
} from "./hosted-command-outcome";
import { parseStoredObject, sanitizeStoredActionResult } from "./hosted-result-visibility";

export {
  type HostedRolloutSummary,
  summarizeRollout,
  projectCommandOutcomeToHostedAction,
} from "./hosted-command-outcome";
export {
  sanitizeStoredActionResult,
  type HostedDecisionReceipt,
  getHostedActionDecision,
  projectHostedActionForViewer,
} from "./hosted-result-visibility";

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
