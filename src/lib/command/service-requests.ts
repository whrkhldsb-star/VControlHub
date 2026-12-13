import type { CommandOrigin, CommandRequestStatus, Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { commandRequestTeamWhere, isGlobalTeamManager, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { createdBeforeCursor } from "@/lib/http/page-cursor";
import { manualRunKeyPrefix, manualRunPrefix } from "./approval-identity";
import { getApprovalPolicySettings } from "./approval-policy-settings";
import { maskCommandOutput } from "./output-masker";
import { buildConfigReviewPreview, loadConfigReviewActionsByRequestId } from "./request-config-review";
import type { CommandSessionScope } from "./request-submission";
import { mapCommandRequest } from "./request-view";
import { maySelfReviewCommands } from "./review-scope";
import { COMMAND_DETAIL_OUTPUT_TAIL_CHARS, fetchTargetOutputTails } from "./target-output";
import { canReadCommandBody, RECENT_COMMAND_LOG_LIMIT, withVisibleCommandLogs } from "./visibility";
import { resolveCommandBodyOwners } from "@/lib/audit/command-title";

export { listRequestsRequiringIndividualReview, reviewCommandRequest } from "./request-approval";
export { cancelCommandRequest } from "./request-cancellation";
export type { CommandConfigReviewPreview } from "./request-config-review";
export { createCommandRequest } from "./request-creation";
export { previewCommandSubmission, type CommandSessionScope, type CreateCommandInternalOptions } from "./request-submission";
export { deriveApprovalReason, type CommandApprovalReason } from "./request-view";
export { commandRiskAckKind, type CommandRiskAckKind } from "./risk-ack";

const COMMAND_LIST_INCLUDE = {
  scheduledTaskRuns: { where: { manual: true }, select: { manual: true }, take: 1 },
  requester: { select: { id: true, username: true, displayName: true } },
  approvals: {
    orderBy: { createdAt: "desc" },
    take: 10,
    include: {
      approver: { select: { id: true, username: true, displayName: true } },
    },
  },
  targets: {
    orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
    select: {
      id: true, status: true, dispatchOrder: true, skipReason: true, executionChannel: true, fallbackReason: true, outcomeUnknown: true, finishedAt: true,
      server: { select: { id: true, name: true, host: true, port: true, teamId: true, operatingSystem: true } },
    },
  },
  executionLogs: { orderBy: { createdAt: "desc" }, take: RECENT_COMMAND_LOG_LIMIT },
} satisfies Prisma.CommandRequestInclude;

/** Requests still waiting for a decision or an execution: the ones people act on. */
const OPEN_COMMAND_STATUSES: CommandRequestStatus[] = ["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"];
const COMMAND_HISTORY_LIMIT = 100;
const OPEN_COMMAND_LIMIT = 500;

export type CommandRequestListFilter = "all" | "waiting_on_me" | "my_submissions" | "open" | "history";

export type CommandRequestListOptions = {
  filter?: CommandRequestListFilter;
  origin?: CommandOrigin;
};

function originFilterWhere(origin: CommandOrigin): Prisma.CommandRequestWhereInput {
  switch (origin) {
    case "DEPLOYMENT":
      return { OR: [{ origin: "DEPLOYMENT" }, { origin: null, idempotencyKey: { startsWith: "deployment:" } }] };
    case "DEPLOYMENT_ROLLBACK":
      return { OR: [{ origin: "DEPLOYMENT_ROLLBACK" }, { origin: null, idempotencyKey: { startsWith: "deployment-rollback:" } }] };
    case "AI_CHAT":
      return {
        OR: [
          { origin: "AI_CHAT" },
          { origin: null, idempotencyKey: { startsWith: "ai-hosted-action:" } },
          { origin: null, idempotencyKey: null, initiatedByType: "ASSISTANT" },
        ],
      };
    case "AI_AUTOMATION":
      return { OR: [{ origin: "AI_AUTOMATION" }, { origin: null, idempotencyKey: { startsWith: "ai-automation:" } }] };
    case "SCHEDULED_TASK":
      return { OR: [{ origin: "SCHEDULED_TASK" }, { origin: null, idempotencyKey: { startsWith: "scheduled-task:" } }] };
    case "PLAYBOOK":
      return { OR: [{ origin: "PLAYBOOK" }, { origin: null, idempotencyKey: { startsWith: "playbook:" } }] };
    case "API":
      return { OR: [{ origin: "API" }, { origin: null, idempotencyKey: { startsWith: "api:" } }] };
    case "USER_UI":
    default:
      return {
        OR: [
          { origin: "USER_UI" },
          { origin: null, initiatedByType: "USER", idempotencyKey: null },
        ],
      };
  }
}

export async function listCommandRequestPage(
  session?: CommandSessionScope | null,
  cursor?: string,
  pageSize = OPEN_COMMAND_LIMIT,
  options?: CommandRequestListOptions,
) {
  // Quarantine null-team requests from team-user lists (command text + targets
  // are a security root); global managers still see all via commandRequestTeamWhere.
  const baseTeamWhere: Prisma.CommandRequestWhereInput = session ? { ...commandRequestTeamWhere(session) } : {};
  const extraClauses: Prisma.CommandRequestWhereInput[] = [];
  if (options?.origin) {
    extraClauses.push(originFilterWhere(options.origin));
  }
  const filter = options?.filter ?? "all";
  if (filter === "my_submissions" && session) {
    extraClauses.push({ requesterId: session.userId });
  } else if (filter === "waiting_on_me" && session) {
    if (!sessionHasPermission(session, "command:approve")) {
      return { requests: [], nextCursor: null, pendingCount: 0 };
    }
    const policies = await getApprovalPolicySettings();
    extraClauses.push({ status: "PENDING_APPROVAL" });
    if (!maySelfReviewCommands(session, policies.commandSelfReview)) {
      extraClauses.push(
        { requesterId: { not: session.userId } },
        { OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: escapeLikeLiteral(manualRunPrefix(session.userId)) } } }] },
        { OR: [{ scheduledTaskRuns: { none: { manual: true } } }, { idempotencyKey: { startsWith: manualRunKeyPrefix } }] },
      );
    }
  }
  const where: Prisma.CommandRequestWhereInput =
    extraClauses.length > 0 ? { AND: [baseTeamWhere, ...extraClauses] } : baseTeamWhere;

  const canReadServers = !session || sessionHasPermission(session, "server:read");
  const take = Math.max(1, Math.min(pageSize, OPEN_COMMAND_LIMIT));
  const include = {
    ...COMMAND_LIST_INCLUDE,
    targets: { ...COMMAND_LIST_INCLUDE.targets, ...(session ? { where: { server: canReadServers ? serverTeamWhere(session) : { id: { in: [] } } } } : {}) },
  };
  const includeOpen = filter !== "history";
  const includeHistory = filter === "all" || filter === "my_submissions" || filter === "history";
  const [open, recent, pendingCount] = await Promise.all([
    includeOpen
      ? prisma.commandRequest.findMany({
          where: { AND: [where, { status: { in: OPEN_COMMAND_STATUSES } }, ...(cursor ? [createdBeforeCursor(cursor)] : [])] },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: take + 1,
          include,
        })
      : Promise.resolve([]),
    includeHistory && (filter === "history" || !cursor)
      ? prisma.commandRequest.findMany({
          where: { AND: [where, { status: { notIn: OPEN_COMMAND_STATUSES } }, ...(filter === "history" && cursor ? [createdBeforeCursor(cursor)] : [])] },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: filter === "history" ? take + 1 : COMMAND_HISTORY_LIMIT,
          include,
        })
      : Promise.resolve([]),
    prisma.commandRequest.count({ where: { AND: [baseTeamWhere, { status: "PENDING_APPROVAL" }] } }),
  ]);
  const seen = new Set<string>();
  const slicedOpen = open.slice(0, take);
  const slicedRecent = filter === "history" ? recent.slice(0, take) : recent;
  const requests = [...slicedOpen, ...slicedRecent]
    .filter((request) => !seen.has(request.id) && seen.add(request.id))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const boundary = filter === "history"
    ? (recent.length > take ? recent[take - 1] : null)
    : (open.length > take ? open[take - 1] : null);
  const [visibleRows, configActionsByReqId, bodyOwners] = await Promise.all([
    withVisibleCommandLogs(requests, session),
    loadConfigReviewActionsByRequestId(requests),
    session ? resolveCommandBodyOwners(requests) : Promise.resolve(new Map<string, string | null>()),
  ]);
  const canApprove = !session || sessionHasPermission(session, "command:approve");
  const isGlobalAdmin = !session || isGlobalTeamManager(session);
  return {
    requests: visibleRows.map(row => {
      const linkedConfigAction = configActionsByReqId.get(row.id);
      if (!session) {
        return mapCommandRequest({ ...row, _count: { targets: row.targets.length } }, {
          isGlobalAdmin: true,
          configChangePreview: linkedConfigAction ? buildConfigReviewPreview(linkedConfigAction, true) : null,
        });
      }
      const targets = canReadServers ? row.targets.filter(target => target.server.teamId === row.teamId) : [];
      const bodyReadable = canReadCommandBody(session.userId, bodyOwners.get(row.id) ?? null, canApprove);
      const visibleServerIds = new Set(targets.map((target) => target.server.id));
      const canSeeDiff =
        bodyReadable &&
        canReadServers &&
        (!linkedConfigAction?.serverId || visibleServerIds.has(linkedConfigAction.serverId));
      const configChangePreview =
        bodyReadable && linkedConfigAction ? buildConfigReviewPreview(linkedConfigAction, canSeeDiff) : null;
      const executionLogs = canReadServers
        ? (bodyReadable
            ? row.executionLogs
            : row.executionLogs.map((log) => ({ ...log, stdout: null, stderr: null })))
        : [];
      return mapCommandRequest({
        ...row, targets, _count: { targets: targets.length },
        executionLogs,
      }, { isGlobalAdmin, configChangePreview, commandHidden: !bodyReadable });
    }),
    nextCursor: boundary ? boundary.createdAt.getTime() + "." + boundary.id : null,
    pendingCount,
  };
}

export async function getCommandRequestForViewer(session: CommandSessionScope, id: string) {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const canReadServers = sessionHasPermission(session, "server:read");
  const include = {
    ...COMMAND_LIST_INCLUDE,
    targets: {
      ...COMMAND_LIST_INCLUDE.targets,
      where: { server: canReadServers ? serverTeamWhere(session) : { id: { in: [] } } },
    },
  };
  const row = await prisma.commandRequest.findFirst({
    where: {
      id: trimmed,
      ...commandRequestTeamWhere(session),
    },
    include,
  });
  if (!row) return null;
  const [[visibleRow], configActionsByReqId, bodyOwners] = await Promise.all([
    withVisibleCommandLogs([row], session),
    loadConfigReviewActionsByRequestId([row]),
    resolveCommandBodyOwners([row]),
  ]);
  if (!visibleRow) return null;
  const targets = canReadServers ? visibleRow.targets.filter((target) => target.server.teamId === visibleRow.teamId) : [];
  const canApprove = sessionHasPermission(session, "command:approve");
  const bodyReadable = canReadCommandBody(session.userId, bodyOwners.get(visibleRow.id) ?? null, canApprove);
  const linkedConfigAction = configActionsByReqId.get(visibleRow.id);
  const visibleServerIds = new Set(targets.map((target) => target.server.id));
  const canSeeDiff =
    bodyReadable &&
    canReadServers &&
    (!linkedConfigAction?.serverId || visibleServerIds.has(linkedConfigAction.serverId));
  const configChangePreview =
    bodyReadable && linkedConfigAction ? buildConfigReviewPreview(linkedConfigAction, canSeeDiff) : null;
  return mapCommandRequest({
    ...visibleRow,
    targets,
    _count: { targets: targets.length },
    executionLogs: canReadServers ? visibleRow.executionLogs : [],
  }, { isGlobalAdmin: isGlobalTeamManager(session), configChangePreview, commandHidden: !bodyReadable });
}

/**
 * Safe API serializer for GET /api/commands/[id] and /commands?fromRequestId=:
 * - Enforces commandRequestTeamWhere + canReadCommandBody against the text's owner (resolveCommandBodyOwners: the
 *   deployment author for a rollback someone else started), not merely the requester.
 * - Masks `command: ""` + `commandHidden: true` and omits logs/outputs for non-owner, non-approver viewers.
 * - Enriches authorized viewers with bounded, secret-masked per-target stdout/stderr + exitCode.
 */
export async function getCommandRequestDetailForViewer(session: CommandSessionScope, id: string) {
  const request = await getCommandRequestForViewer(session, id);
  if (!request) return null;
  const canReadServers = sessionHasPermission(session, "server:read");
  const bodyReadable = !request.commandHidden;

  if (!bodyReadable) {
    return {
      ...request,
      command: "",
      commandHidden: true,
      executionLogs: [],
      latestLog: null,
      targets: request.targets.map((target) => ({
        ...target,
        exitCode: null as number | null,
        stdout: null as string | null,
        stderr: null as string | null,
      })),
    };
  }

  const targetIds = request.targets.map((target) => target.id);
  const [tails, exitCodeRows] = canReadServers && targetIds.length > 0
    ? await Promise.all([
        fetchTargetOutputTails(targetIds, session, COMMAND_DETAIL_OUTPUT_TAIL_CHARS),
        prisma.commandTarget.findMany({
          where: { id: { in: targetIds } },
          select: { id: true, exitCode: true },
        }),
      ])
    : [new Map(), []];
  const exitCodeById = new Map(exitCodeRows.map((row) => [row.id, row.exitCode]));

  return {
    ...request,
    commandHidden: false,
    targets: request.targets.map((target) => {
      const tail = tails.get(target.id);
      return {
        ...target,
        exitCode: exitCodeById.get(target.id) ?? null,
        stdout: canReadServers ? maskCommandOutput(tail?.stdout ?? null, COMMAND_DETAIL_OUTPUT_TAIL_CHARS) : null,
        stderr: canReadServers ? maskCommandOutput(tail?.stderr ?? null, COMMAND_DETAIL_OUTPUT_TAIL_CHARS) : null,
      };
    }),
  };
}

export async function listCommandRequests(session?: CommandSessionScope | null) {
  const first = await listCommandRequestPage(session);
  const requests = first.requests;
  let cursor = first.nextCursor;
  while (cursor) {
    const next = await listCommandRequestPage(session, cursor);
    requests.push(...next.requests);
    cursor = next.nextCursor;
  }
  return requests;
}
