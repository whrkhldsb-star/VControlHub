/**
 * Correlated Audit Evidence Chain service (R20 Item 6).
 *
 * Anchors on `CommandRequest.id` via `activeCustomerTeamWhere(session)` (the
 * strict customer scope, minus archived customers) and correlates:
 *   AiHostedAction / AiConversation (creator-only text & params)
 *   -> CommandRequest (+ sanitized PolicyEvidenceV1 + rollout/halt fields)
 *   -> CommandApproval
 *   -> CommandTarget (+ masked bounded stdout/stderr tails)
 *   -> ExecutionLog (via `withVisibleCommandLogs`)
 *   -> AuditLog (AND-composed `teamWhere` + `detail.commandRequestId`, capped 100)
 *   -> DeploymentRun / DeploymentRollbackRun (`renderedCommand` gated by bodyReadable)
 *   -> Ticket (`ticket:read` plus the ticket list's participant rule, before any field is read)
 *
 * Security invariants enforced (INV-A1..A6, INV-M2):
 * - INV-A1: AI conversation messages & `action.params` are strictly creator-only
 *   (`conversation.createdBy === session.userId`), and only while the creator
 *   passes the conversation view's current checks (ai/service-crud).
 * - A command-derived title (the old blank-title default) is withheld, like
 *   the body, from viewers who may not read the body (command-title).
 * - INV-A2: Every query is AND-composed with a tenant team predicate.
 * - INV-A3: Out-of-scope or missing `commandRequestId` returns 404 (NotFoundError), never 403.
 * - INV-A4: Every stdout/stderr output passes through `maskCommandOutput` at read time.
 * - INV-A5: Never leaks cross-tenant / out-of-scope server IDs (returns `hiddenTargetCount`).
 * - INV-A6: `AuditLog` correlation uses `detail.commandRequestId` AND `teamWhere`, projecting curated detail keys only.
 */
import type { CommandHaltReason, CommandOrigin } from "@prisma/client";
import { allowsAnyLiveTeamForAction, missingHostedPermission, requiredPermissionForAction } from "@/lib/ai/hosted-helpers";
import { collectHostedActionServerIds, visibleTrafficSummary } from "@/lib/ai/hosted-snapshot";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import {
  activeCustomerTeamWhere,
  deploymentRunTeamWhere,
  isGlobalTeamManager,
  serverTeamWhere,
  teamWhere,
} from "@/lib/auth/team-scope";
import { inferCommandOrigin } from "@/lib/command/approval-policy";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { sanitizePolicyEvidenceForViewer, type PolicyEvidenceV1 } from "@/lib/command/policy-evidence";
import { clampRolloutConcurrency } from "@/lib/command/schema";
import { COMMAND_DETAIL_OUTPUT_TAIL_CHARS, fetchTargetOutputTails } from "@/lib/command/target-output";
import { canReadCommandBody, RECENT_COMMAND_LOG_LIMIT, resolveCommandBodyOwners, withVisibleCommandLogs } from "@/lib/command/visibility";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isCommandDerivedTitle, withoutTitle } from "./command-title";

export type AuditChainConfigChangeSummary = {
  v: 1;
  path: string;
  protected: boolean;
  beforeSha256: string | null;
  afterSha256: string | null;
  backupId: string | null;
  status?: string | null;
};

export type AuditChainRollbackSummary = {
  v: 1;
  sourceActionId: string | null;
  backupId: string | null;
  restoredSha256: string | null;
  actionId?: string | null;
  requestedAt?: string | null;
};

export type AuditEvidenceChainDTO = {
  commandRequestId: string;
  commandRequest: {
    id: string;
    /** Empty when it repeats a command the viewer may not read (see titleHidden). */
    title: string;
    /** True when the title was withheld with the command body (always set by the service). */
    titleHidden?: boolean;
    command: string;
    commandHidden: boolean;
    reason: string | null;
    status: string;
    origin: CommandOrigin;
    riskLevel: string | null;
    riskReasons: string[];
    decisionSource: string | null;
    policyEvidence: PolicyEvidenceV1 | null;
    canaryFirst: boolean;
    maxConcurrency: number;
    stopOnFailure: boolean;
    haltReason: CommandHaltReason | null;
    haltedAt: string | null;
    requester: { id: string; username: string; displayName: string | null };
    createdAt: string;
    updatedAt: string;
  };
  aiOrigin: {
    actionId: string;
    conversationId: string;
    actionType: string;
    actionName: string;
    status: string;
    riskLevel: string;
    effectiveRisk: string | null;
    decisionSource: string | null;
    modeAtDecision: string | null;
    createdAt: string;
    approvedAt: string | null;
    executedAt: string | null;
    completedAt: string | null;
    rollbackOf: string | null;
    configChange: AuditChainConfigChangeSummary | null;
    rollback: AuditChainRollbackSummary | null;
    /** Strictly creator-only (INV-A1): false for non-creators, messages & params redacted. */
    conversationVisible: boolean;
    conversationTitle: string | null;
    messages: Array<{ id: string; role: string; content: string; createdAt: string }>;
    paramsSummary: Record<string, unknown> | null;
  } | null;
  approvals: {
    visible: boolean;
    count: number;
    items: Array<{
      id: string;
      approved: boolean;
      comment: string | null;
      createdAt: string;
      approver: { id: string; username: string; displayName: string | null };
    }>;
  };
  targets: {
    totalCount: number;
    hiddenTargetCount: number;
    items: Array<{
      id: string;
      dispatchOrder: number;
      status: string;
      skipReason: CommandHaltReason | null;
      executionChannel: string | null;
      fallbackReason: string | null;
      outcomeUnknown: boolean;
      exitCode: number | null;
      stdout: string | null;
      stderr: string | null;
      startedAt: string | null;
      finishedAt: string | null;
      server: { id: string; name: string; host: string; port: number };
    }>;
  };
  executionLogs: Array<{
    id: string;
    serverId: string | null;
    summary: string;
    createdAt: string;
  }>;
  auditLogs: Array<{
    id: string;
    action: string;
    severity: string;
    createdAt: string;
    actor: { id: string; username: string; displayName: string | null } | null;
    detail: Record<string, unknown>;
  }>;
  deployments: {
    runs: Array<{
      id: string;
      templateName: string | null;
      status: string;
      renderedCommand: string | null;
      createdAt: string;
    }>;
    rollbacks: Array<{
      id: string;
      sourceRunId: string;
      status: string;
      createdAt: string;
    }>;
  };
  tickets: Array<{
    id: string;
    ticketNo: string;
    title: string;
    status: string;
    priority: string;
    description?: string | null;
    createdAt: string;
  }>;
};

const CURATED_AUDIT_DETAIL_KEYS = [
  "commandRequestId",
  "status",
  "title",
  "targetCount",
  "completedCount",
  "totalCount",
  "skippedCount",
  "haltReason",
  "requiresApproval",
  "decisionSource",
  "submissionMode",
  "actionType",
  "sourceActionId",
  "rollbackActionId",
  "backupId",
  "phase",
] as const;

const PRIMARY_SERVER_PARAM_KEYS = new Set([
  "serverId", "serverQuery", "serverSnapshot", "configPreview", "configPath", "configProtected",
  "expectedBeforeSha256", "expectedAfterSha256", "changeId", "backupId",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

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

function projectAuditDetail(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const key of CURATED_AUDIT_DETAIL_KEYS) {
    if (key in raw && raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  return out;
}

/**
 * The ticket list's rule besides the customer boundary (ticket/timeline):
 * everyone's tickets with `ticket:manage`, otherwise only those the viewer
 * created or is assigned.
 */
function ticketParticipantWhere(session: SessionPayload): Record<string, unknown> {
  if (sessionHasPermission(session, "ticket:manage")) return {};
  return { OR: [{ createdBy: session.userId }, { assigneeId: session.userId }] };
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

export async function getAuditEvidenceChain(
  commandRequestId: string,
  session: SessionPayload,
): Promise<AuditEvidenceChainDTO> {
  const crId = commandRequestId.trim();
  if (!crId || crId.length > 64) {
    throw new NotFoundError(t("backend.command.commandRequestNotFound"));
  }

  // INV-A2 & INV-A3: anchor on CommandRequest with strict customer team scope -> 404 on miss.
  // An archived customer's command bodies, outputs and approvals stay unreadable,
  // even in an administrator's all-customers view, until it is restored.
  const request = await prisma.commandRequest.findFirst({
    where: {
      id: crId,
      ...activeCustomerTeamWhere(session),
    },
    include: {
      requester: { select: { id: true, username: true, displayName: true } },
      approvals: {
        orderBy: { createdAt: "asc" },
        take: 50,
        include: {
          approver: { select: { id: true, username: true, displayName: true } },
        },
      },
      targets: {
        orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
        select: {
          id: true,
          serverId: true,
          dispatchOrder: true,
          status: true,
          skipReason: true,
          executionChannel: true,
          fallbackReason: true,
          outcomeUnknown: true,
          exitCode: true,
          startedAt: true,
          finishedAt: true,
          server: { select: { id: true, name: true, host: true, port: true, teamId: true } },
        },
      },
      executionLogs: {
        orderBy: { createdAt: "asc" },
        take: RECENT_COMMAND_LOG_LIMIT,
        select: { id: true, serverId: true, summary: true, createdAt: true },
      },
    },
  });

  if (!request) {
    throw new NotFoundError(t("backend.command.commandRequestNotFound"));
  }

  const isGlobalAdmin = isGlobalTeamManager(session);
  const canReadServers = sessionHasPermission(session, "server:read");
  const canApprove = sessionHasPermission(session, "command:approve");
  const canReadTickets = sessionHasPermission(session, "ticket:read");
  const canReadDeploys = sessionHasPermission(session, "deploy:read");
  const canReadCommands = sessionHasPermission(session, "command:read");
  const bodyOwners = await resolveCommandBodyOwners([request]);
  const bodyReadable = canReadCommands && canReadCommandBody(session.userId, bodyOwners.get(request.id) ?? null, canApprove);

  // Determine which servers the viewer may actually see (serverTeamWhere + same customer as request).
  const candidateServerIds = canReadServers
    ? [...new Set(request.targets.filter((t) => t.server.teamId === request.teamId).map((t) => t.serverId))]
    : [];
  const allowedServers =
    canReadServers && candidateServerIds.length > 0
      ? await prisma.server.findMany({
          where: { id: { in: candidateServerIds }, AND: [serverTeamWhere(session)] },
          select: { id: true },
        })
      : [];
  const visibleServerIds = new Set(allowedServers.map((s) => s.id));
  const visibleTargets = request.targets.filter(
    (target) => canReadServers && target.server.teamId === request.teamId && visibleServerIds.has(target.serverId),
  );
  const hiddenTargetCount = request.targets.length - visibleTargets.length;

  const actionIdFromKey =
    request.idempotencyKey?.startsWith("ai-hosted-action:")
      ? request.idempotencyKey.slice("ai-hosted-action:".length)
      : null;

  const [
    visibleCommandLogs,
    targetTails,
    aiAction,
    auditRows,
    deploymentRuns,
    deploymentRollbacks,
    ticketRows,
  ] = await Promise.all([
    canReadServers && bodyReadable
      ? withVisibleCommandLogs([request], session).then(([row]) => row?.executionLogs ?? [])
      : Promise.resolve([]),
    canReadServers && bodyReadable && visibleTargets.length > 0
      ? fetchTargetOutputTails(
          visibleTargets.map((target) => target.id),
          session,
          COMMAND_DETAIL_OUTPUT_TAIL_CHARS,
        )
      : Promise.resolve(new Map()),
    prisma.aiHostedAction.findFirst({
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
    }),
    prisma.auditLog.findMany({
      where: {
        AND: [
          teamWhere(session),
          { detail: { path: ["commandRequestId"], equals: request.id } },
        ],
      },
      orderBy: { createdAt: "asc" },
      take: 100,
      include: {
        actor: { select: { id: true, username: true, displayName: true } },
      },
    }),
    canReadDeploys
      ? prisma.deploymentRun.findMany({
          where: {
            AND: [deploymentRunTeamWhere(session), { commandRequestId: request.id }],
          },
          orderBy: { createdAt: "asc" },
          take: 20,
          select: {
            id: true,
            status: true,
            renderedCommand: true,
            createdAt: true,
            template: { select: { name: true } },
          },
        })
      : Promise.resolve([]),
    canReadDeploys
      ? prisma.deploymentRollbackRun.findMany({
          where: {
            AND: [
              { sourceRun: deploymentRunTeamWhere(session) },
              { commandRequestId: request.id },
            ],
          },
          orderBy: { createdAt: "asc" },
          take: 20,
          select: { id: true, sourceRunId: true, status: true, createdAt: true },
        })
      : Promise.resolve([]),
    // Linked tickets follow the ticket list's own rules before any of their
    // fields is read: `ticket:read`, then the customer boundary and, without
    // `ticket:manage`, only tickets the viewer created or is assigned.
    canReadTickets
      ? prisma.ticket.findMany({
          where: {
            AND: [teamWhere(session), ticketParticipantWhere(session), { relatedCommandId: request.id }],
          },
          orderBy: { createdAt: "asc" },
          take: 20,
          select: {
            id: true,
            title: true,
            status: true,
            priority: true,
            description: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),
  ]);

  // INV-A1: AI conversation text and raw params are strictly creator-only.
  let aiOrigin: AuditEvidenceChainDTO["aiOrigin"] = null;
  if (aiAction) {
    const isCreator =
      sessionHasPermission(session, "ai:chat") && Boolean(aiAction.conversation) &&
      aiAction.conversation.createdBy === session.userId &&
      aiAction.conversation.teamId === request.teamId;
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
      ? await visibleHostedActionServers(session, { actionType: aiAction.actionType, teamId: request.teamId }, actionServerIds)
      : new Set<string>();
    const actionFullyVisible = actionPermitted
      && actionServerIds.every((id) => actionVisibleServers.has(id))
      && (aiAction.actionType !== "query_traffic" || visibleTrafficSummary(aiAction.result, actionVisibleServers, aiAction.actionType));

    let messages: Array<{ id: string; role: string; content: string; createdAt: string }> = [];
    if (isCreator) {
      const msgRows = await prisma.aiMessage.findMany({
        where: {
          conversationId: aiAction.conversationId,
          conversation: { createdBy: session.userId, teamId: request.teamId },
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

    aiOrigin = {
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

  const approvalsVisible = canApprove || (canReadCommands && request.requesterId === session.userId);
  const origin = inferCommandOrigin(request);
  const riskReasons = Array.isArray(request.riskReasons)
    ? request.riskReasons.filter((r): r is string => typeof r === "string")
    : [];
  // A title that repeats the command is the command: hidden with it.
  const titleHidden = !bodyReadable && isCommandDerivedTitle(request.title, request.command);
  const auditDetail = (raw: unknown) => {
    const detail = projectAuditDetail(raw);
    return !bodyReadable && isCommandDerivedTitle(detail.title, request.command) ? withoutTitle(detail) : detail;
  };

  return {
    commandRequestId: request.id,
    commandRequest: {
      id: request.id,
      title: titleHidden ? "" : request.title,
      titleHidden,
      command: bodyReadable ? request.command : "",
      commandHidden: !bodyReadable,
      reason: bodyReadable ? request.reason : null,
      status: request.status,
      origin,
      riskLevel: request.riskLevel ?? null,
      riskReasons,
      decisionSource: request.decisionSource ?? null,
      policyEvidence: sanitizePolicyEvidenceForViewer(request.policyEvidence, {
        isGlobalAdmin,
        visibleServerIds,
      }),
      canaryFirst: request.canaryFirst === true,
      maxConcurrency: clampRolloutConcurrency(request.maxConcurrency),
      stopOnFailure: request.stopOnFailure === true,
      haltReason: (request.haltReason as CommandHaltReason | null) ?? null,
      haltedAt: request.haltedAt?.toISOString() ?? null,
      requester: request.requester,
      createdAt: request.createdAt.toISOString(),
      updatedAt: request.updatedAt.toISOString(),
    },
    aiOrigin,
    approvals: {
      visible: approvalsVisible,
      count: request.approvals.length,
      items: approvalsVisible
        ? request.approvals.map((approval) => ({
            id: approval.id,
            approved: approval.approved,
            comment: approval.comment ?? null,
            createdAt: approval.createdAt.toISOString(),
            approver: approval.approver,
          }))
        : [],
    },
    targets: {
      totalCount: request.targets.length,
      hiddenTargetCount,
      items: visibleTargets.map((target) => {
        const tail = targetTails.get(target.id);
        return {
          id: target.id,
          dispatchOrder: target.dispatchOrder,
          status: target.status,
          skipReason: (target.skipReason as CommandHaltReason | null) ?? null,
          executionChannel: target.executionChannel ?? null,
          fallbackReason: target.fallbackReason ?? null,
          outcomeUnknown: target.outcomeUnknown === true,
          exitCode: bodyReadable ? target.exitCode : null,
          stdout: bodyReadable
            ? maskCommandOutput(tail?.stdout ?? null, COMMAND_DETAIL_OUTPUT_TAIL_CHARS)
            : null,
          stderr: bodyReadable
            ? maskCommandOutput(tail?.stderr ?? null, COMMAND_DETAIL_OUTPUT_TAIL_CHARS)
            : null,
          startedAt: target.startedAt?.toISOString() ?? null,
          finishedAt: target.finishedAt?.toISOString() ?? null,
          server: {
            id: target.server.id,
            name: target.server.name,
            host: target.server.host,
            port: target.server.port,
          },
        };
      }),
    },
    executionLogs: visibleCommandLogs.map((log) => ({
      id: log.id,
      serverId: log.serverId && visibleServerIds.has(log.serverId) ? log.serverId : null,
      summary: log.summary,
      createdAt: log.createdAt.toISOString(),
    })),
    auditLogs: auditRows.map((row) => ({
      id: row.id,
      action: row.action,
      severity: row.severity,
      createdAt: row.createdAt.toISOString(),
      actor: row.actor ?? null,
      detail: auditDetail(row.detail),
    })),
    deployments: {
      runs: deploymentRuns.map((run) => ({
        id: run.id,
        templateName: run.template?.name ?? null,
        status: run.status,
        renderedCommand: bodyReadable ? run.renderedCommand : null,
        createdAt: run.createdAt.toISOString(),
      })),
      rollbacks: deploymentRollbacks.map((rb) => ({
        id: rb.id,
        sourceRunId: rb.sourceRunId,
        status: rb.status,
        createdAt: rb.createdAt.toISOString(),
      })),
    },
    tickets: ticketRows.map((ticket) => ({
      id: ticket.id,
      // Tickets carry no separate number; the id is their stable reference.
      ticketNo: ticket.id,
      title: ticket.title,
      status: ticket.status,
      priority: ticket.priority,
      description: ticket.description ?? null,
      createdAt: ticket.createdAt.toISOString(),
    })),
  };
}
