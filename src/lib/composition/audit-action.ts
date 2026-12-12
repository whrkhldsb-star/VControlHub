import { allowsAnyLiveTeamForAction, missingHostedPermission, requiredPermissionForAction } from "@/lib/ai/hosted-helpers";
import { collectHostedActionServerIds, visibleTrafficSummary } from "@/lib/ai/hosted-snapshot";
import type { AuditChainConfigChangeSummary, AuditChainRollbackSummary, AuditEvidenceChainDTO } from "@/lib/audit/chain-service";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { prisma } from "@/lib/db";
import { isRecord } from "@/lib/type-guards";

const PRIMARY_SERVER_PARAM_KEYS = new Set([
  "serverId", "serverQuery", "serverSnapshot", "configPreview", "configPath", "configProtected",
  "expectedBeforeSha256", "expectedAfterSha256", "changeId", "backupId",
]);

function safeJsonParse(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractConfigChangeSummary(resultObj: Record<string, unknown> | null): AuditChainConfigChangeSummary | null {
  if (!resultObj || !isRecord(resultObj.configChange)) return null;
  const cc = resultObj.configChange;
  const path = typeof cc.path === "string" ? cc.path : typeof cc.configPath === "string" ? cc.configPath : null;
  if (!path) return null;
  return {
    v: 1,
    path,
    protected: cc.protected === true,
    beforeSha256: typeof cc.beforeSha256 === "string" ? cc.beforeSha256 : null,
    afterSha256: typeof cc.afterSha256 === "string" ? cc.afterSha256 : null,
    backupId: typeof cc.backupId === "string" ? cc.backupId : typeof cc.changeId === "string" ? cc.changeId : null,
    status: typeof cc.status === "string" ? cc.status : null,
  };
}

function extractRollbackSummary(resultObj: Record<string, unknown> | null): AuditChainRollbackSummary | null {
  if (!resultObj || !isRecord(resultObj.rollback)) return null;
  const rb = resultObj.rollback;
  return {
    v: 1,
    sourceActionId: typeof rb.sourceActionId === "string" ? rb.sourceActionId : null,
    backupId: typeof rb.backupId === "string" ? rb.backupId : null,
    restoredSha256: typeof rb.restoredSha256 === "string" ? rb.restoredSha256 : null,
    actionId: typeof rb.actionId === "string" ? rb.actionId : null,
    requestedAt: typeof rb.requestedAt === "string" ? rb.requestedAt : null,
  };
}

/**
 * The servers of a hosted action the viewer may see today, as the
 * conversation view decides it (ai/service-crud): a live grant in the action's
 * own customer (any live customer for the fleet-wide actions), with the
 * connect grant for actions that ran a shell on the server.
 */
async function visibleHostedActionServers(
  session: SessionPayload,
  action: { actionType: string; teamId: string | null },
  serverIds: string[],
): Promise<Set<string>> {
  if (serverIds.length === 0) return new Set();
  const capability = requiredPermissionForAction(action.actionType) === "server:ssh" ? "connect" : "read";
  const rows = await prisma.server.findMany({
    where: { id: { in: serverIds }, AND: [serverTeamWhere(session, capability)] },
    select: { id: true, teamId: true },
  });
  const anyLiveTeam = allowsAnyLiveTeamForAction(session, action.actionType, action.teamId);
  return new Set(rows.filter((row) => anyLiveTeam || row.teamId === action.teamId).map((row) => row.id));
}

type ConversationMessage = { id: string; role: string; content: string; toolCallId: string | null; createdAt: Date };

/** A stored tool reply answers this action: keyed by its id, or a legacy envelope naming it. */
function answersAction(message: ConversationMessage, actionId: string): boolean {
  if (message.id === actionId) return true;
  try {
    const stored: unknown = JSON.parse(message.content);
    return isRecord(stored) && stored.actionId === actionId;
  } catch {
    return false;
  }
}

/**
 * The conversation view's turn rule (ai/service-crud), for the one action this
 * chain is about: a tool reply is shown only when it answers that action and
 * the viewer may see all of it today; once a reply in a turn is withheld, the
 * assistant text that follows it in that turn (which may quote it) is too.
 */
function withheldToolReplies(
  rows: ConversationMessage[],
  action: { id: string; toolCallId: string | null },
  actionVisible: boolean,
): Array<ConversationMessage & { withheld: boolean }> {
  let withheldInTurn = false;
  let withheldCall = false;
  return rows.map((message) => {
    if (message.role === "user") withheldInTurn = withheldCall = false;
    if (message.role === "assistant") withheldCall = withheldInTurn;
    const hideTool = message.role === "tool" && (withheldCall || !actionVisible
      || !answersAction(message, action.id) || (action.toolCallId ?? null) !== (message.toolCallId ?? null));
    if (hideTool) withheldInTurn = true;
    const hideAssistant = message.role === "assistant" && withheldInTurn;
    if (hideTool) return { ...message, content: JSON.stringify({ redacted: true, data: null }), withheld: true };
    if (hideAssistant) return { ...message, content: "", withheld: true };
    return { ...message, withheld: false };
  });
}

export function findAuditAction(request: { id: string; teamId: string | null; idempotencyKey: string | null }) {
  const actionIdFromKey =
    request.idempotencyKey?.startsWith("ai-hosted-action:")
      ? request.idempotencyKey.slice("ai-hosted-action:".length)
      : null;

  return prisma.aiHostedAction.findFirst({
    where: {
      teamId: request.teamId,
      OR: [
        { commandRequestId: request.id },
        ...(actionIdFromKey ? [{ id: actionIdFromKey }] : []),
      ],
    },
    select: {
      id: true,
      conversationId: true,
      messageId: true,
      toolCallId: true,
      serverId: true,
      targetServerIds: true,
      actionType: true,
      actionName: true,
      params: true,
      status: true,
      riskLevel: true,
      effectiveRisk: true,
      decisionSource: true,
      modeAtDecision: true,
      result: true,
      createdAt: true,
      approvedAt: true,
      executedAt: true,
      completedAt: true,
      conversation: {
        select: {
          id: true,
          title: true,
          createdBy: true,
          teamId: true,
        },
      },
    },
  });
}

/** Conversation text and raw params are strictly creator-only. */
export async function projectAuditAction(
  aiAction: Awaited<ReturnType<typeof findAuditAction>>,
  session: SessionPayload,
  teamId: string | null,
  visibleServerIds: ReadonlySet<string>,
  bodyReadable: boolean,
): Promise<AuditEvidenceChainDTO["aiOrigin"]> {
  if (!aiAction) return null;
  const canReadServers = sessionHasPermission(session, "server:read");
  const isCreator =
    sessionHasPermission(session, "ai:chat") && Boolean(aiAction.conversation) &&
    aiAction.conversation.createdBy === session.userId &&
    aiAction.conversation.teamId === teamId;
  const parsedParams = safeJsonParse(aiAction.params);
  const parsedResult = safeJsonParse(aiAction.result);
  const rollbackOf =
    parsedParams && typeof parsedParams.rollbackOf === "string"
      ? parsedParams.rollbackOf
      : parsedParams && typeof parsedParams.sourceActionId === "string"
        ? parsedParams.sourceActionId
        : null;

  // What the creator may see of the action today, decided as the
  // conversation view decides it (ai/service-crud) — not by what they held
  // when it ran: the action's own permission (missingHostedPermission),
  // `server:read`, and a live grant on every server it touched. Its tool
  // reply and free-form params (the command itself) need all of it.
  const actionPermitted = isCreator && !missingHostedPermission(session, aiAction.actionType);
  const actionServerIds = collectHostedActionServerIds(aiAction);
  const actionVisibleServers = actionPermitted && canReadServers
    ? await visibleHostedActionServers(session, { actionType: aiAction.actionType, teamId }, actionServerIds)
    : new Set<string>();
  const actionFullyVisible = actionPermitted
    && actionServerIds.every((id) => actionVisibleServers.has(id))
    && (aiAction.actionType !== "query_traffic" || visibleTrafficSummary(aiAction.result, actionVisibleServers, aiAction.actionType));

  let messages: Array<{ id: string; role: string; content: string; createdAt: string }> = [];
  if (isCreator) {
    const msgRows = await prisma.aiMessage.findMany({
      where: {
        conversationId: aiAction.conversationId,
        conversation: { createdBy: session.userId, teamId },
      },
      orderBy: { createdAt: "asc" },
      take: 10,
      select: { id: true, role: true, content: true, toolCallId: true, createdAt: true },
    });
    messages = withheldToolReplies(msgRows, { id: aiAction.id, toolCallId: aiAction.toolCallId ?? null }, actionFullyVisible)
      .map((m) => ({
        id: m.id,
        role: m.role,
        content: m.withheld ? m.content : maskCommandOutput(m.content, 2_000) ?? "",
        createdAt: m.createdAt.toISOString(),
      }));
  }

  // Never expose raw `params.content` or diff bodies to non-creators; for
  // creators redact server-scoped fields (`configPreview`, `serverSnapshot`,
  // `expectedBeforeSha256`) when server access was revoked, filter multi-target
  // snapshot lists to currently visible servers, and mask secrets in strings.
  // Deletion clears the FK, not the historical params or result. A missing
  // primary server is not evidence that the reader may see its snapshots.
  // A creator who may no longer run the action sees none of it, and one who
  // no longer sees every server it touched only the server lists, filtered:
  // free-form params (the command, names, config) cannot be split by server.
  const primaryServerVisible = aiAction.serverId !== null && visibleServerIds.has(aiAction.serverId);
  const paramsSummary = !actionPermitted || !parsedParams
    ? null
    : !actionFullyVisible
      ? Object.fromEntries(
          Object.entries(parsedParams).flatMap(([key, val]): Array<[string, unknown]> => {
            if ((key === "serverIds" || key === "targetServerIds") && Array.isArray(val)) {
              return [[key, val.filter((id): id is string => typeof id === "string" && actionVisibleServers.has(id))]];
            }
            if ((key === "serverSnapshots" || key === "servers") && Array.isArray(val)) {
              return [[key, val.filter((entry) => isRecord(entry) && typeof entry.id === "string" && actionVisibleServers.has(entry.id))]];
            }
            return [];
          }),
        )
    : Object.fromEntries(
        Object.entries(parsedParams)
          .filter(([key]) => {
            if (key === "content") return false;
            // The same text as the request's body: never shown where that body is hidden.
            if (key === "command" && !bodyReadable) return false;
            return primaryServerVisible || !PRIMARY_SERVER_PARAM_KEYS.has(key);
          })
          .map(([key, val]) => {
            if (key === "serverSnapshots" && Array.isArray(val)) {
              return [
                key,
                val.filter(
                  (entry) =>
                    entry &&
                    typeof entry === "object" &&
                    typeof (entry as Record<string, unknown>).id === "string" &&
                    visibleServerIds.has((entry as Record<string, unknown>).id as string),
                ),
              ];
            }
            if (key === "serverIds" && Array.isArray(val)) {
              return [
                key,
                val.filter((id): id is string => typeof id === "string" && visibleServerIds.has(id)),
              ];
            }
            return [key, typeof val === "string" ? maskCommandOutput(val, 500) : val];
          }),
      );

  return {
    actionId: aiAction.id,
    conversationId: aiAction.conversationId,
    actionType: aiAction.actionType,
    actionName: aiAction.actionName,
    status: aiAction.status,
    riskLevel: aiAction.riskLevel,
    effectiveRisk: aiAction.effectiveRisk ?? null,
    decisionSource: aiAction.decisionSource ?? null,
    modeAtDecision: aiAction.modeAtDecision ?? null,
    createdAt: aiAction.createdAt.toISOString(),
    approvedAt: aiAction.approvedAt?.toISOString() ?? null,
    executedAt: aiAction.executedAt?.toISOString() ?? null,
    completedAt: aiAction.completedAt?.toISOString() ?? null,
    rollbackOf,
    configChange: primaryServerVisible ? extractConfigChangeSummary(parsedResult) : null,
    rollback: primaryServerVisible ? extractRollbackSummary(parsedResult) : null,
    conversationVisible: isCreator,
    conversationTitle: isCreator ? (aiAction.conversation?.title ?? null) : null,
    messages,
    paramsSummary,
  };
}
