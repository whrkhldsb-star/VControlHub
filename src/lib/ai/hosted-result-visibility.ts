import { prisma } from "@/lib/db";
import { ASSISTANT_ORIGIN_SELECT, loadActionDisclosure, reprojectStoredQueryResult, type ActionDisclosure } from "./hosted-disclosure";
import type { HostedActionSession } from "./hosted-helpers";
import { sanitizeHostedActionForVisibleServers, storedRecord, visibleTrafficSummary } from "./hosted-snapshot";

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
  const parsed = storedRecord(rawResult);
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

type HostedDecision = HostedDecisionReceipt & {
  errorMessage?: string | null;
  commandRequestId?: string | null;
};

/** Read the committed decision through the same live disclosure check as a rejection. */
export async function getHostedActionDecision(id: string, session: HostedActionSession): Promise<HostedDecision | null> {
  const action = await prisma.aiHostedAction.findUnique({ where: { id } });
  return action ? projectHostedActionForViewer(action, session) : null;
}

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

/** A card as its viewer may see it: what the disclosure withholds is taken out of its result, params and targets. */
export function projectCardForDisclosure<T extends { actionType: string; serverId: string | null; params: string; result: string | null }>(
  action: T,
  disclosure: Pick<ActionDisclosure, "visible" | "allowed" | "allVisible" | "sourceHidden">,
  session: HostedActionSession,
) {
  const projected = disclosure.allVisible
    ? { ...action, result: reprojectStoredQueryResult(action.actionType, action.result, session) ?? null }
    : { ...action, ...(disclosure.sourceHidden && { commandRequestId: null }), errorMessage: null,
      result: disclosure.allowed ? sanitizeStoredActionResult(action.result, disclosure.visible, action.actionType, { allVisible: false }) : null };
  return sanitizeHostedActionForVisibleServers(projected, disclosure.visible, disclosure.allowed);
}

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
  return projectCardForDisclosure(normalized, disclosure, session) as unknown as T;
}
