/**
 * Correlated Audit Evidence Chain service.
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
 * Security invariants enforced:
 * - AI conversation messages & `action.params` are strictly creator-only
 *   (`conversation.createdBy === session.userId`), and only while the creator
 *   passes the conversation view's current checks (ai/service-crud).
 * - A command-derived title (the old blank-title default) is withheld, like
 *   the body, from viewers who may not read the body (command-title).
 * - Every query is AND-composed with a tenant team predicate.
 * - Out-of-scope or missing `commandRequestId` returns 404 (NotFoundError), never 403.
 * - Every stdout/stderr output passes through `maskCommandOutput` at read time.
 * - Never leaks cross-tenant / out-of-scope server IDs (returns `hiddenTargetCount`).
 * - `AuditLog` correlation uses `detail.commandRequestId` AND `teamWhere`, projecting curated detail keys only.
 */
import { projectAuditDetail, type AuditEvidenceChainDTO } from "@/lib/audit/chain-service";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import {
  activeCustomerTeamWhere,
  teamWhere,
  isGlobalTeamManager,
  serverTeamWhere,
} from "@/lib/auth/team-scope";
import { isOutcomeUnknown } from "@/lib/command/dispatch-evidence";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { readCommandApiToken, sanitizePolicyEvidenceForViewer } from "@/lib/command/policy-evidence";
import { clampRolloutConcurrency } from "@/lib/command/schema";
import { COMMAND_DETAIL_OUTPUT_TAIL_CHARS, fetchTargetOutputTails } from "@/lib/command/target-output";
import { canReadCommandBody, RECENT_COMMAND_LOG_LIMIT, withVisibleCommandLogs } from "@/lib/command/visibility";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isCommandDerivedTitle, withoutTitle, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { findAuditAction, projectAuditAction } from "./audit-action";

/**
 * The ticket list's rule besides the customer boundary (ticket/timeline):
 * everyone's tickets with `ticket:manage`, otherwise only those the viewer
 * created or is assigned.
 */
function ticketParticipantWhere(session: SessionPayload): Record<string, unknown> {
  if (sessionHasPermission(session, "ticket:manage")) return {};
  return { OR: [{ createdBy: session.userId }, { assigneeId: session.userId }] };
}

async function loadAuditEvidence(commandRequestId: string, session: SessionPayload) {
  const crId = commandRequestId.trim();
  if (!crId || crId.length > 64) {
    throw new NotFoundError(t("backend.command.commandRequestNotFound"));
  }

  // Anchor on CommandRequest with strict customer team scope -> 404 on miss.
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
    findAuditAction(request),
    prisma.auditLog.findMany({
      where: {
        AND: [
          // Audit entries retain the history of archived customers.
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
            AND: [activeCustomerTeamWhere(session), { commandRequestId: request.id }],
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
              { sourceRun: activeCustomerTeamWhere(session) },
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
            AND: [activeCustomerTeamWhere(session), ticketParticipantWhere(session), { relatedCommandId: request.id }],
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

  const aiOrigin = await projectAuditAction(aiAction, session, request.teamId, visibleServerIds, bodyReadable);

  const approvalsVisible = canApprove || (canReadCommands && request.requesterId === session.userId);
  return {
    request, aiOrigin, approvalsVisible, isGlobalAdmin, bodyReadable, visibleServerIds, visibleTargets, hiddenTargetCount,
    visibleCommandLogs, targetTails, auditRows, deploymentRuns, deploymentRollbacks, ticketRows,
  };
}

export async function getAuditEvidenceChain(
  commandRequestId: string,
  session: SessionPayload,
): Promise<AuditEvidenceChainDTO> {
  const {
    request, aiOrigin, approvalsVisible, isGlobalAdmin, bodyReadable, visibleServerIds, visibleTargets, hiddenTargetCount,
    visibleCommandLogs, targetTails, auditRows, deploymentRuns, deploymentRollbacks, ticketRows,
  } = await loadAuditEvidence(commandRequestId, session);
  const origin = request.origin;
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
      haltReason: request.haltReason ?? null,
      haltedAt: request.haltedAt?.toISOString() ?? null,
      requester: request.requester,
      apiToken: readCommandApiToken(request.policyEvidence),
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
          skipReason: target.skipReason ?? null,
          executionChannel: target.executionChannel ?? null,
          fallbackReason: target.fallbackReason ?? null,
          outcomeUnknown: isOutcomeUnknown(target),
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
