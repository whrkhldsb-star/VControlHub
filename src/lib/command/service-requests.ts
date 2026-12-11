import { createdBeforeCursor } from "@/lib/http/page-cursor";
import { createHash } from "node:crypto";
import type { CommandHaltReason, CommandOrigin, CommandRequestStatus, Prisma } from "@prisma/client";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadJobOwnerSession } from "@/lib/api-token/authorization";
import type { RoleKey } from "@/lib/auth/rbac";
import { commandRequestTeamWhere, isGlobalTeamManager, serverTeamWhere, teamCreateData } from "@/lib/auth/team-scope";
import { prisma, isUniqueViolation } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import {
  notifyCommandPending,
  notifyCommandResult,
} from "@/lib/notification/service";
import { publishOperationTasksUpdated } from "@/lib/ws/operation-task-events";
import {
  clampRolloutConcurrency,
  createCommandSchema,
  reviewCommandSchema,
  type CreateCommandInput,
  type ReviewCommandInput,
} from "./schema";
import { cancelActiveCommandChild, enqueueApprovedCommandExecution } from "./service-execution";
import { mayReviewCommandRequest, maySelfReviewCommands } from "./review-scope";
import { canReadCommandBody, RECENT_COMMAND_LOG_LIMIT, resolveCommandBodyOwners, withVisibleCommandLogs } from "./visibility";
import { createLogger } from "@/lib/logging";
import { t } from "@/lib/i18n/service-translations";
import { OPERATION_TARGET_SELECT, operationTargetAvailability } from "@/lib/server/availability";
import {
  buildPolicyEvidenceV1,
  decideCommandApproval,
  inferCommandOrigin,
  isAiCommandOrigin,
  resolveEffectivePolicyForOrigin,
  type CommandDecisionSource,
} from "./approval-policy";
import { getApprovalPolicySettings, getScopedApprovalPolicies } from "./approval-policy-settings";
import { sanitizePolicyEvidenceForViewer } from "./policy-evidence";
import { classifyCommandRiskForTargets, isHighOrCriticalRisk, type CommandRiskLevel } from "./risk-classifier";
import { maskCommandOutput } from "./output-masker";
import { maskOutputAtRestFor } from "./output-masker-settings";
import { COMMAND_DETAIL_OUTPUT_TAIL_CHARS, fetchTargetOutputTails } from "./target-output";

import { approvalEndpointSelect, approvalReceiptId, matchingApprovalReceiptIds, manualRunInitiator, manualRunKeyPrefix, manualRunPrefix } from "./approval-identity";
import { hostedActionIdFromKey, matchesCommandReview, verifyLockedCommandContent, type CommandReview } from "./reviewed-content";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { classifyConfigWritePath, isProtectedConfigAction } from "@/lib/ai/config-write-policy";
import { expireSupersededScheduledRequest, scheduledRequestStanding } from "@/lib/scheduled-task/supersede";
import { commandRiskAckKind, type CommandRiskAckKind } from "./risk-ack";

export { commandRiskAckKind, type CommandRiskAckKind };

/**
 * Why a request waits (or waited) for a reviewer, as far as the stored row can say: the policy that applied, then
 * the command's risk. What is left ("requested") covers a submitter who asked for review, one who may not execute
 * commands directly, and a schedule saved to need approval for every run: the row does not tell those apart.
 */
export type CommandApprovalReason = "policy_always" | "denylisted_command" | "risk_high" | "requested";

export function deriveApprovalReason(input: {
  status: string;
  decisionSource: string | null;
  effectivePolicy: string | null;
  riskLevel: string | null;
  denylisted: boolean;
}): CommandApprovalReason | null {
  const reviewed = input.decisionSource === "REVIEWER" || input.decisionSource === "SELF_REVIEW";
  if (input.status !== "PENDING_APPROVAL" && input.status !== "REJECTED" && !reviewed) return null;
  if (input.effectivePolicy === "always") return "policy_always";
  if (input.denylisted && input.effectivePolicy !== "never") return "denylisted_command";
  if (input.effectivePolicy === "high_risk" && (input.riskLevel === "high" || input.riskLevel === "critical")) return "risk_high";
  return "requested";
}

export type CommandConfigReviewPreview = {
  actionType: "modify_config" | "rollback_config";
  path: string;
  protected: boolean;
  status: string;
  diff: string | null;
  truncated: boolean;
  added: number;
  removed: number;
  notice: string | null;
  backupId: string | null;
  force: boolean;
};

function parseHostedActionParams(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildConfigReviewPreview(
  action: { actionType: string; params: string; serverId: string | null },
  allowDiff: boolean,
): CommandConfigReviewPreview | null {
  if (action.actionType !== "modify_config" && action.actionType !== "rollback_config") return null;
  const params = parseHostedActionParams(action.params);
  const classification = classifyConfigWritePath(params.configPath);
  const path = classification.path ?? (typeof params.configPath === "string" ? params.configPath : "");
  if (!path) return null;
  const isProtected = isProtectedConfigAction(action.actionType, params);
  const rawPreview =
    params.configPreview && typeof params.configPreview === "object" && !Array.isArray(params.configPreview)
      ? (params.configPreview as Record<string, unknown>)
      : null;
  const rawDiff = allowDiff && !isProtected && typeof rawPreview?.diff === "string" ? rawPreview.diff : null;
  return {
    actionType: action.actionType,
    path,
    protected: isProtected,
    status:
      typeof rawPreview?.status === "string"
        ? rawPreview.status
        : isProtected
          ? "protected"
          : action.actionType === "rollback_config"
            ? "rollback"
            : "unavailable",
    diff: rawDiff ? maskCommandOutput(rawDiff, 24_000) : null,
    truncated: rawPreview?.truncated === true,
    added: typeof rawPreview?.added === "number" ? rawPreview.added : 0,
    removed: typeof rawPreview?.removed === "number" ? rawPreview.removed : 0,
    notice: typeof rawPreview?.notice === "string" ? rawPreview.notice : isProtected ? "protected_not_read" : null,
    backupId: typeof params.backupId === "string" ? params.backupId : null,
    force: params.force === true,
  };
}

async function loadConfigReviewActionsByRequestId(
  requests: ReadonlyArray<{ id: string; teamId: string | null; idempotencyKey?: string | null }>,
): Promise<Map<string, { actionType: string; params: string; serverId: string | null; teamId: string | null }>> {
  const result = new Map<string, { actionType: string; params: string; serverId: string | null; teamId: string | null }>();
  if (requests.length === 0 || typeof prisma.aiHostedAction?.findMany !== "function") return result;
  const candidateRequests = requests.filter((req) => Boolean(hostedActionIdFromKey(req.idempotencyKey)));
  if (candidateRequests.length === 0) return result;
  const requestIds = candidateRequests.map((req) => req.id);
  const actionIds = candidateRequests
    .map((req) => hostedActionIdFromKey(req.idempotencyKey))
    .filter((id): id is string => Boolean(id));
  const actions = await prisma.aiHostedAction.findMany({
    where: {
      actionType: { in: ["modify_config", "rollback_config"] },
      OR: [
        { commandRequestId: { in: requestIds } },
        ...(actionIds.length > 0 ? [{ id: { in: actionIds } }] : []),
      ],
    },
    select: { id: true, commandRequestId: true, actionType: true, params: true, serverId: true, teamId: true },
  });
  if (!Array.isArray(actions)) return result;
  const byCommandId = new Map<string, (typeof actions)[number]>();
  const byActionId = new Map<string, (typeof actions)[number]>();
  for (const action of actions) {
    if (action.commandRequestId) byCommandId.set(action.commandRequestId, action);
    byActionId.set(action.id, action);
  }
  for (const req of candidateRequests) {
    const keyId = hostedActionIdFromKey(req.idempotencyKey);
    const matched = byCommandId.get(req.id) ?? (keyId ? byActionId.get(keyId) : undefined);
    if (matched && matched.teamId === req.teamId) {
      result.set(req.id, matched);
    }
  }
  return result;
}

const commandLogger = createLogger("command-requests");

/** Minimal session shape for multi-tenant command request scoping. */
export type CommandSessionScope = {
  userId: string;
  roles: RoleKey[];
  currentTeamId: string | null;
};

/**
 * Resolve teamId for a new CommandRequest.
 * - Explicit payload.teamId is only honoured for team:manage (admin).
 * - Otherwise stamp from session.currentTeamId via teamCreateData.
 * - System callers without session keep payload.teamId or null.
 */
function resolveCommandTeamId(
  payloadTeamId: string | null | undefined,
  session?: CommandSessionScope | null,
): string | null {
  if (session && sessionHasPermission(session, "team:manage") && payloadTeamId !== undefined) {
    return payloadTeamId;
  }
  if (session) {
    return teamCreateData(session).teamId ?? null;
  }
  return payloadTeamId ?? null;
}

/**
 * Ensure every serverId is visible under the caller's team scope (or exists
 * for unscoped system callers). Prevents command.execute IDOR onto other
 * teams' VPS after Server list/CRUD became team-scoped.
 *
 * When there is no session but a stamped teamId (playbook worker, deployment,
 * scheduled-task), still enforce that targets belong to that team. Legacy
 * null-team server roots are quarantined rather than treated as shared.
 */
async function assertCommandTargetServersInScope(
  serverIds: string[],
  session?: CommandSessionScope | null,
  teamId?: string | null,
): Promise<Array<{ id: string; teamId: string | null; policyTags: string[]; operatingSystem: string }>> {
  let scope: Record<string, unknown>;
  if (session) {
    scope = serverTeamWhere(session, "connect");
  } else if (teamId) {
    // Concrete worker stamp has no admin bypass and must use strict server scope.
    scope = { teamId };
  } else {
    // No session AND no concrete teamId (e.g. a null-team playbook run reaching
    // the executor with teamId=null). Servers are security roots: a null-team
    // caller may ONLY target quarantined null-team servers, never fall through
    // to an unfiltered scope that would allow cross-team command execution.
    // This mirrors serverTeamWhere's "null teamId is quarantine, not shared".
    scope = { teamId: null };
  }
  const servers = await prisma.server.findMany({
    where: {
      id: { in: serverIds },
      ...scope,
    },
    select: {
      id: true,
      enabled: true,
      teamId: true,
      policyTags: true,
      ...OPERATION_TARGET_SELECT,
    },
  });
  if (servers.length !== serverIds.length) {
    throw new ValidationError(t("backend.command.targetsOutOfScope"));
  }
  if (servers.some((server) => server.enabled === false)) {
    throw new ValidationError(t("backend.command.targetsDisabled"));
  }
  if (servers.some((server) => !operationTargetAvailability(server).available)) {
    throw new ValidationError(t("backend.command.targetsUnavailable"));
  }
  const byId = new Map(servers.map((server) => [server.id, server]));
  return serverIds.map((id) => {
    const server = byId.get(id)!;
    return {
      id: server.id,
      teamId: server.teamId ?? null,
      policyTags: Array.isArray(server.policyTags) ? server.policyTags : [],
      operatingSystem: typeof server.operatingSystem === "string" && server.operatingSystem ? server.operatingSystem : "LINUX",
    };
  });
}

function deriveCommandOrigin(input: {
  source?: "api";
  explicitOrigin?: CommandOrigin;
  viaToken?: boolean;
  storedKey?: string;
  submissionMode: "user" | "assistant";
}): CommandOrigin {
  // Public API requests may NEVER choose AI/DEPLOYMENT/PLAYBOOK origins.
  if (input.source === "api") {
    return input.viaToken ? "API" : "USER_UI";
  }
  if (input.explicitOrigin) {
    return input.explicitOrigin;
  }
  const key = input.storedKey ?? "";
  if (key.startsWith("deployment-rollback:")) return "DEPLOYMENT_ROLLBACK";
  if (key.startsWith("deployment:")) return "DEPLOYMENT";
  if (key.startsWith("ai-hosted-action:")) return "AI_CHAT";
  if (key.startsWith("ai-automation:")) return "AI_AUTOMATION";
  if (key.startsWith("scheduled-task:")) return "SCHEDULED_TASK";
  if (key.startsWith("playbook:")) return "PLAYBOOK";
  return input.submissionMode === "assistant" ? "AI_CHAT" : "USER_UI";
}

function mapCommandRequest(
  request: Awaited<
    ReturnType<typeof prisma.commandRequest.findMany>
  >[number] & {
    _count: { targets: number };
    requester: { id: string; username: string; displayName: string | null };
    scheduledTaskRuns: { manual: boolean }[];
    approvals: Array<Record<string, unknown>>;
    targets: Array<Record<string, unknown>>;
    executionLogs: Array<Record<string, unknown>>;
  },
  viewer?: { isGlobalAdmin: boolean; configChangePreview?: CommandConfigReviewPreview | null; commandHidden?: boolean },
) {
  const targets = request.targets.map((target) => {
    const server = target.server as { id: string; name: string; host: string; port: number; teamId: string | null; operatingSystem?: string | null } | undefined;
    const visible = server && server.teamId === request.teamId;
    return {
      id: target.id as string,
      status: target.status as string,
      dispatchOrder: typeof target.dispatchOrder === "number" ? target.dispatchOrder : 0,
      skipReason: (target.skipReason as CommandHaltReason | null) ?? null,
      executionChannel: (target.executionChannel as string | null) ?? null,
      fallbackReason: (target.fallbackReason as string | null) ?? null,
      outcomeUnknown: target.outcomeUnknown === true,
      server: visible ? { id: server.id, name: server.name, host: server.host, port: server.port } : null,
      finishedAt: target.finishedAt instanceof Date ? target.finishedAt.toISOString() : target.finishedAt as string | undefined,
      createdAt: target.createdAt instanceof Date ? target.createdAt.toISOString() : target.createdAt as string | undefined,
      updatedAt: target.updatedAt instanceof Date ? target.updatedAt.toISOString() : target.updatedAt as string | undefined,
    };
  });
  const logs = request.executionLogs;
  const runInitiatorId = manualRunInitiator(request.idempotencyKey);
  const origin = inferCommandOrigin(request);
  const riskReasons = Array.isArray(request.riskReasons)
    ? request.riskReasons.filter((reason): reason is string => typeof reason === "string")
    : [];
  const visibleServerIds = new Set(
    targets
      .map((target) => target.server?.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const policyEvidence = sanitizePolicyEvidenceForViewer(request.policyEvidence, {
    isGlobalAdmin: viewer?.isGlobalAdmin ?? false,
    visibleServerIds,
  });
  const commandHidden = viewer?.commandHidden === true;
  const titleHidden = commandHidden && isCommandDerivedTitle(request.title, request.command);
  const riskAck = commandRiskAckKind(
    request,
    request.targets.map((target) => (target.server as { operatingSystem?: string | null } | undefined)?.operatingSystem),
  );
  const riskAckKind: CommandRiskAckKind | null = viewer?.configChangePreview?.protected ? "protected_config" : riskAck;
  const riskLevel = (request.riskLevel as CommandRiskLevel | null) ?? null;
  return {
    id: request.id,
    title: titleHidden ? "" : request.title,
    titleHidden,
    // The text belongs to its body owner (see resolveCommandBodyOwners): left out for anyone else but an approver.
    command: commandHidden ? "" : request.command,
    commandHidden,
    reason: request.reason,
    status: request.status,
    initiatedByType: request.initiatedByType,
    origin,
    riskLevel,
    riskReasons,
    decisionSource: request.decisionSource ?? null,
    policyEvidence,
    configChangePreview: viewer?.configChangePreview ?? null,
    denylisted: riskAck === "denylisted",
    // Approving takes an explicit acknowledgement, and the request is left out of batch approval.
    requiresCriticalAck: riskAckKind !== null,
    riskAckKind,
    approvalReason: deriveApprovalReason({
      status: request.status,
      decisionSource: request.decisionSource ?? null,
      effectivePolicy: policyEvidence?.effectivePolicy ?? null,
      riskLevel,
      denylisted: riskAck === "denylisted",
    }),
    canaryFirst: request.canaryFirst === true,
    maxConcurrency: clampRolloutConcurrency(request.maxConcurrency),
    stopOnFailure: request.stopOnFailure === true,
    haltReason: (request.haltReason as CommandHaltReason | null) ?? null,
    haltedAt: request.haltedAt instanceof Date ? request.haltedAt.toISOString() : (request.haltedAt as string | null) ?? null,
    requesterId: request.requesterId,
    runInitiatorId,
    unattributedManualRun: !runInitiatorId && Boolean(request.scheduledTaskRuns?.length),
    createdAt: request.createdAt?.toISOString?.() ?? request.createdAt,
    updatedAt: request.updatedAt?.toISOString?.() ?? request.updatedAt,
    requester: request.requester,
    approvals: request.approvals.map(
      (
        a: Record<string, unknown> & {
          createdAt?: Date | string;
          approved?: boolean;
          approver?: {
            id: string;
            username: string;
            displayName: string | null;
          };
          comment?: string | null;
        },
      ) => ({
        approved: a.approved as boolean,
        approver: a.approver as {
          id: string;
          username: string;
          displayName: string | null;
        },
        comment: (a.comment as string | null) ?? null,
        createdAt:
          a.createdAt instanceof Date ? a.createdAt.toISOString() : a.createdAt,
      }),
    ),
    targets,
    targetCount: request._count.targets,
    executionLogs: logs.map(
      (
        log: Record<string, unknown> & {
          id?: string;
          createdAt?: Date | string;
          summary?: string;
          exitCode?: number | null;
          stdout?: string | null;
          stderr?: string | null;
        },
      ) => ({
        id: log.id as string | undefined,
        summary: (log.summary as string) ?? "",
        exitCode: (log.exitCode as number | null) ?? null,
        stdout: (log.stdout as string | null) ?? null,
        stderr: (log.stderr as string | null) ?? null,
        createdAt:
          log.createdAt instanceof Date
            ? log.createdAt.toISOString()
            : log.createdAt,
      }),
    ),
    approvalStateLabel:
      request.status === "PENDING_APPROVAL"
        ? t("backend.command.approvalState.pending")
        : request.status === "APPROVED"
          ? t("backend.command.approvalState.approved")
          : request.status === "REJECTED"
            ? t("backend.command.approvalState.rejected")
            : request.status,
    targetSummary: targets.map((target) => `${target.server?.name ?? target.id} · ${target.status}`),
    latestApproval: request.approvals[0]
      ? {
          approved: request.approvals[0].approved as boolean,
          approver: request.approvals[0].approver as {
            id: string;
            username: string;
            displayName: string | null;
          },
          comment: (request.approvals[0].comment as string | null) ?? null,
          createdAt:
            request.approvals[0].createdAt instanceof Date
              ? request.approvals[0].createdAt.toISOString()
              : request.approvals[0].createdAt,
        }
      : null,
    latestLog: logs[0]
      ? {
          id: logs[0].id as string | undefined,
          summary: (logs[0].summary as string) ?? "",
          exitCode:
            (logs[0].exitCode as number | null) ?? null,
          stdout: (logs[0].stdout as string | null) ?? null,
          stderr: (logs[0].stderr as string | null) ?? null,
          createdAt:
            logs[0].createdAt instanceof Date
              ? logs[0].createdAt.toISOString()
              : logs[0].createdAt,
        }
      : null,
    isAssistantInitiated: isAiCommandOrigin(origin),
  };
}

export async function cancelCommandRequest(input: {
  commandRequestId: string;
  actorId: string;
  reason?: string;
  session?: CommandSessionScope | null;
}) {
  const commandRequestId = input.commandRequestId.trim();
  if (!commandRequestId) {
    throw new ValidationError(t("backend.command.requestNotFound"));
  }

  const request = await prisma.commandRequest.findFirst({
    where: {
      id: commandRequestId,
      // Quarantine null-team requests: a team user must not cancel another
      // team's (or unassigned legacy) request. Only global managers see all.
      ...(input.session ? commandRequestTeamWhere(input.session) : {}),
    },
    include: { targets: { select: { id: true, status: true } } },
  });

  if (!request) {
    throw new NotFoundError(t("backend.command.requestNotFound"));
  }

  if (input.session) {
    const canCancelOthers =
      sessionHasPermission(input.session, "command:approve") ||
      sessionHasPermission(input.session, "team:manage");
    if (request.requesterId !== input.actorId && !canCancelOthers) {
      throw new BusinessError(t("backend.command.cannotCancelOthers"));
    }
    // A member who may submit but not execute commands could not take back a request nobody had approved yet:
    // they may withdraw their own while it waits; stopping one that runs stays with those who execute.
    if (!sessionHasPermission(input.session, "command:execute")
      && !(request.requesterId === input.actorId && request.status === "PENDING_APPROVAL")) {
      throw new BusinessError(t("backend.command.withdrawOnlyPending"));
    }
  }

  if (request.status === "CANCELLING") return { id: request.id, status: request.status };
  if (!["PENDING_APPROVAL", "APPROVED", "RUNNING"].includes(request.status)) {
    throw new BusinessError(t("backend.command.cannotCancelEnded"));
  }

  const cancellableTargetIds = request.targets
    .filter((target) => ["PENDING_APPROVAL", "APPROVED", "RUNNING"].includes(target.status))
    .map((target) => target.id);
  const now = new Date();
  const reason = input.reason?.trim();

  const { stderr } = await maskOutputAtRestFor({ stdout: null, stderr: `Command cancellation requested.${reason ? ` Reason: ${reason}` : ""}` });
  await prisma.$transaction(async tx => {
    // CAS claim FIRST so a concurrent finalize/recovery that already moved the
    // request to COMPLETED/FAILED/CANCELLED does not get SIGTERM while history
    // stays terminal (kill only after we own the cancel transition).
    const claimed = await tx.commandRequest.updateMany({
      where: {
        id: commandRequestId,
        status: request.status,
        ...(input.session ? commandRequestTeamWhere(input.session) : {}),
      },
      data: request.status === "RUNNING"
        ? { status: "CANCELLING" }
        : { status: "CANCELLED", workerId: null, workerHeartbeatAt: null },
    });
    if (claimed.count === 0) {
      throw new BusinessError(t("backend.command.cannotCancelEnded"));
    }

    await tx.commandTarget.updateMany({
      where: {
        commandRequestId,
        status: { in: ["PENDING_APPROVAL", "APPROVED"] },
      },
      data: {
        status: "CANCELLED",
        stderr,
        exitCode: 130,
        finishedAt: now,
      },
    });
    if (request.status === "RUNNING") {
      await tx.commandTarget.updateMany({
        where: { commandRequestId, status: "RUNNING" },
        data: { status: "CANCELLING", stderr },
      });
    } else {
      // Older enqueue failures could restore APPROVED on the parent while
      // leaving a target RUNNING. Its transport outcome cannot be confirmed.
      await tx.commandTarget.updateMany({
        where: { commandRequestId, status: { in: ["RUNNING", "CANCELLING"] } },
        data: { status: "FAILED", outcomeUnknown: true, stderr, exitCode: 255, finishedAt: now },
      });
    }
  });
  const killedCount = cancellableTargetIds.reduce(
    (count, targetId) => count + (cancelActiveCommandChild(targetId) ? 1 : 0),
    0,
  );
  await prisma.executionLog.create({
    data: {
      commandRequestId,
      serverId: null,
      summary: `Command cancellation requested by ${input.actorId}; signalled ${killedCount} local transports; awaiting executor acknowledgement for running targets.`,
    },
  });

  const updated = await prisma.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId }, select: { id: true, status: true } });
  publishOperationTasksUpdated({
    source: "command",
    teamId: request.teamId,
    ownerUserId: request.requesterId,
  });
  if (updated.status === "CANCELLED") {
    await import("@/lib/ai/hosted-outcome")
      .then(({ projectCommandOutcomeToHostedAction }) => projectCommandOutcomeToHostedAction(commandRequestId))
      .catch(() => undefined);
  }
  return updated;
}

// Older public submissions had no provenance column. A collision with any
// internal producer's prefix cannot safely identify a public receipt.
const RESERVED_COMMAND_KEY = /^(?:api|playbook|scheduled-task|deployment(?:-rollback)?|ai-hosted-action|ai-automation):/;
const SUBMISSION_TARGET_SELECT = { id: true, serverId: true, status: true, dispatchOrder: true, skipReason: true } as const;

export type CreateCommandInternalOptions = {
  origin?: CommandOrigin;
  decisionSource?: CommandDecisionSource;
  /** Record an explicit human approval + endpoint receipts atomically on creation (AI inline self-review or cross-user approve). */
  approveOnCreate?: {
    approverId: string;
    decisionSource: "SELF_REVIEW" | "REVIEWER" | "REQUESTER_CONFIRMED";
    comment?: string;
  };
  /** Record endpoint receipt rows atomically on creation so dispatch verifies the reviewed endpoints even without human approval rows. */
  recordEndpointReceipts?: boolean;
  reviewedCommand?: CommandReview;
  viaToken?: boolean;
  /** Explicit caller `command:execute` status for session-less internal callers (e.g. deployments/rollbacks). */
  submitterMayExecute?: boolean;
  /**
   * Scheduled dispatch: runs first in the creating transaction, before the request row is written. It locks the task
   * row and throws (rolling the request back) unless the task is still the claimed definition this request was built
   * from; the locked row's approval setting decides whether the request waits for a reviewer.
   */
  scheduledTaskGuard?: (tx: Prisma.TransactionClient) => Promise<{ approvalRequired: boolean; aiSchedule?: boolean; recordEndpointReceipts?: boolean }>;
  /** Lock and reclassify the reviewed playbook snapshot before granting a command-step exemption (including retries). */
  reviewedPlaybookGuard?: (tx: Prisma.TransactionClient, command: string, serverIds: string[]) => Promise<string[]>;
  /**
   * Asked once the request is committed: true leaves out the "waiting for approval" notification. A schedule whose
   * new occurrence replaced an unapproved older one has already told its approvers that something waits.
   */
  skipPendingNotification?: () => boolean;
};

export async function previewCommandSubmission(
  input: {
    command: string;
    serverIds?: string[];
    approvalRequired?: boolean;
    canaryFirst?: boolean;
    maxConcurrency?: number;
    stopOnFailure?: boolean;
    viaToken?: boolean;
  },
  session: CommandSessionScope,
) {
  const teamId = resolveCommandTeamId(undefined, session);
  const serverIds = Array.from(new Set((input.serverIds ?? []).map((id) => id.trim()).filter(Boolean)));
  const targets = serverIds.length > 0
    ? await assertCommandTargetServersInScope(serverIds, session, teamId)
    : [];
  const assessment = classifyCommandRiskForTargets(
    input.command,
    targets.map((target) => target.operatingSystem),
  );
  const resolution = await getScopedApprovalPolicies({
    targets: targets.map((target) => ({
      serverId: target.id,
      teamId: target.teamId,
      policyTags: target.policyTags,
    })),
  });
  const policies = resolution.policies;
  const origin: CommandOrigin = input.viaToken ? "API" : "USER_UI";
  const submitterMayExecute = sessionHasPermission(session, "command:execute");
  const decision = decideCommandApproval({
    policies,
    origin,
    riskLevel: assessment.level,
    denylisted: assessment.denylisted,
    submitterMayExecute,
    requestedReview: input.approvalRequired === true,
  });
  const directCheck = decideCommandApproval({
    policies,
    origin,
    riskLevel: assessment.level,
    denylisted: assessment.denylisted,
    submitterMayExecute,
    requestedReview: false,
  });
  const platformPolicy = resolveEffectivePolicyForOrigin(resolution.platform, origin);
  const isGlobalAdmin = isGlobalTeamManager(session);
  const canManageUsers = sessionHasPermission(session, "user:manage");
  const strictestTargetIds = resolution.perTarget
    .filter((target) => target.command === decision.effectivePolicy)
    .map((target) => target.serverId);

  const effectiveRollout = {
    canaryFirst: Boolean(input.canaryFirst),
    maxConcurrency: clampRolloutConcurrency(input.maxConcurrency),
    stopOnFailure: Boolean(input.stopOnFailure),
  };

  return {
    origin,
    riskLevel: assessment.level,
    riskReasons: assessment.reasons,
    denylisted: assessment.denylisted,
    sensitivePath: assessment.sensitivePath,
    classifierVersion: assessment.version,
    requiresApproval: decision.requiresApproval,
    reason: decision.reason,
    effectivePolicy: decision.effectivePolicy,
    canBypassApproval: !directCheck.requiresApproval,
    submitterMayExecute,
    effectiveRollout,
    policy: {
      overridden: resolution.overridden,
      degraded: resolution.degraded,
      platformPolicy,
      matchedRules: resolution.matchedRules.map((rule) => ({
        id: rule.id,
        scope: rule.scope,
        customer: rule.teamId !== null,
        serverTag: isGlobalAdmin ? rule.serverTag : null,
        fields: rule.fields,
        serverIds: rule.serverIds,
        ...(canManageUsers ? { description: rule.description ?? null } : {}),
      })),
      strictestTargetIds,
    },
  };
}

export async function createCommandRequest(
  input: CreateCommandInput,
  session?: CommandSessionScope | null,
  source?: "api",
  recordCreation?: (tx: Prisma.TransactionClient, commandRequestId: string) => Promise<void>,
  internalOptions?: CreateCommandInternalOptions,
) {
  const payload = createCommandSchema.parse(input);
  const teamId = resolveCommandTeamId(payload.teamId, session);
  const canaryFirst = Boolean(payload.canaryFirst);
  const maxConcurrency = clampRolloutConcurrency(payload.maxConcurrency);
  const stopOnFailure = Boolean(payload.stopOnFailure);
  const rawKey = payload.idempotencyKey;
  const reviewedCommand = internalOptions?.reviewedCommand;
  // Internal producers recover by their stable keys. A public submission must
  // never occupy those keys, even when it runs under the same service account.
  const storedKey = rawKey && source === "api"
    ? `api:${createHash("sha256").update(JSON.stringify([teamId, payload.requesterId, rawKey])).digest("hex")}`
    : rawKey;
  const visibleTargets = {
    select: SUBMISSION_TARGET_SELECT,
    orderBy: [{ dispatchOrder: "asc" as const }, { id: "asc" as const }],
    ...(session ? { where: { server: { AND: [{ teamId }, serverTeamWhere(session)] } } } : {}),
  };

  async function replay(idempotencyKey: string, legacyPublic = false) {
    const existing = await prisma.commandRequest.findFirst({
      where: { idempotencyKey, teamId, requesterId: payload.requesterId, ...(session ? { AND: commandRequestTeamWhere(session) } : {}) },
      include: {
        targets: {
          select: { serverId: true, dispatchOrder: true },
          orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
        },
      },
    });
    if (!existing) return null;
    if (legacyPublic && RESERVED_COMMAND_KEY.test(idempotencyKey)) {
      throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
    }
    const existingOrderedIds = existing.targets.map((target) => target.serverId);
    const serverIds = new Set(existingOrderedIds);
    const sameSet =
      serverIds.size === payload.serverIds.length &&
      payload.serverIds.every((id) => serverIds.has(id));
    const existingCanaryFirst = Boolean(existing.canaryFirst);
    const existingStopOnFailure = Boolean(existing.stopOnFailure);
    const existingMaxConcurrency = clampRolloutConcurrency(existing.maxConcurrency);
    const hasRolloutOrderSemantics =
      existing.targets.some((target) => (target.dispatchOrder ?? 0) > 0) ||
      existingCanaryFirst ||
      canaryFirst ||
      existingStopOnFailure ||
      stopOnFailure ||
      existingMaxConcurrency !== 5 ||
      maxConcurrency !== 5;
    const sameOrder =
      existingOrderedIds.length === payload.serverIds.length &&
      existingOrderedIds.every((id, index) => id === payload.serverIds[index]);
    const sameRollout =
      existingCanaryFirst === canaryFirst &&
      existingMaxConcurrency === maxConcurrency &&
      existingStopOnFailure === stopOnFailure;
    if (
      existing.command !== payload.command ||
      (reviewedCommand && (!sameOrder || !sameRollout || !matchesCommandReview(existing.policyEvidence, reviewedCommand))) ||
      !sameSet ||
      (hasRolloutOrderSemantics && (!sameOrder || !sameRollout))
    ) {
      throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
    }
    // The comparison needs every original target. The caller only receives
    // the currently readable targets, without command output or credentials.
    const targets = await prisma.commandTarget.findMany({
      ...visibleTargets, where: { commandRequestId: existing.id, ...visibleTargets.where },
    });
    return {
      ...existing,
      targets,
      origin: inferCommandOrigin(existing),
      requiresApproval: existing.status === "PENDING_APPROVAL",
    };
  }

  if (storedKey) {
    const existing = await replay(storedKey);
    if (existing) return existing;
    // Read old public keys for clients retrying a submission across an upgrade.
    // The legacy lookup enforces the same author, team, payload and read scope.
    if (rawKey && storedKey !== rawKey) {
      const legacy = await replay(rawKey, true);
      if (legacy) return legacy;
    }
  }

  // Scope servers by session teamWhere, or by stamped teamId on system paths
  // (playbook executor never has a session but always passes teamId).
  const targetServers = await assertCommandTargetServersInScope(payload.serverIds, session, teamId);

  const origin = deriveCommandOrigin({
    source,
    explicitOrigin: internalOptions?.origin,
    viaToken: internalOptions?.viaToken,
    storedKey,
    submissionMode: payload.submissionMode,
  });
  let assessment = classifyCommandRiskForTargets(
    payload.command,
    targetServers.map((server) => server.operatingSystem),
  );
  const policyResolution = await getScopedApprovalPolicies({
    targets: targetServers.map((server) => ({
      serverId: server.id,
      teamId: server.teamId,
      policyTags: server.policyTags,
    })),
    fresh: true,
  });
  const policies = policyResolution.policies;
  const policyEvidence = { ...buildPolicyEvidenceV1(policyResolution, origin), ...(reviewedCommand && { reviewedCommand }) };

  let requiresApproval: boolean;
  let decisionSource: CommandDecisionSource | null = null;
  // Scheduled task approval is fixed when saved, except global `always` overrides unattended runs.
  const standingApproval = (needsReview: boolean) => ({ requiresApproval: needsReview, decisionSource: needsReview ? null : "STANDING_APPROVAL" as const });
  const scheduledTaskApproval = (requested?: boolean) => standingApproval(policies.commandApprovalPolicy === "always" || requested === true);
  const aiStandingApproval = (requested: boolean, submitterMayExecute: boolean, canSelfApprove: boolean) => {
    const decision = decideCommandApproval({ policies, origin: "AI_AUTOMATION", riskLevel: assessment.level,
      denylisted: assessment.denylisted, submitterMayExecute, requestedReview: requested });
    return standingApproval(requested || decision.effectivePolicy === "always" || !submitterMayExecute || (decision.requiresApproval && !canSelfApprove));
  };

  if (internalOptions?.approveOnCreate) {
    if (session) {
      if (!sessionHasPermission(session, "command:approve")) {
        throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: "command:approve" }));
      }
      if (!mayReviewCommandRequest(session, payload.requesterId, null, false, policies.commandSelfReview)) {
        throw new BusinessError(t("backend.command.cannotSelfReview"));
      }
    }
    requiresApproval = false;
    decisionSource =
      internalOptions.approveOnCreate.approverId === payload.requesterId
        ? "SELF_REVIEW"
        : internalOptions.approveOnCreate.decisionSource;
  } else if (origin === "PLAYBOOK") {
    requiresApproval = false;
    decisionSource = "PLAYBOOK_EXEMPT";
  } else if (origin === "SCHEDULED_TASK") {
    ({ requiresApproval, decisionSource } = scheduledTaskApproval(payload.approvalRequired));
  } else if (origin === "AI_AUTOMATION" && payload.approvalRequired === false) {
    // Standing approve_once automation: enforce AI policy, risk/denylist, execute permission, and self-review SoD.
    const submitterMayExecute =
      internalOptions?.submitterMayExecute !== undefined
        ? internalOptions.submitterMayExecute
        : !session || sessionHasPermission(session, "command:execute");
    const canSelfApprove = !session || maySelfReviewCommands(session, policies.commandSelfReview);
    ({ requiresApproval, decisionSource } = aiStandingApproval(false, submitterMayExecute, canSelfApprove));
  } else if (
    origin === "AI_CHAT" &&
    (internalOptions?.decisionSource === "AI_MODE_FULL_AUTO" ||
      internalOptions?.decisionSource === "AI_MODE_AUTO")
  ) {
    // Trusted inline AUTO / FULL_AUTO path from executeAutoHostedCommandAction:
    // re-verify permissions, target policy ceiling, risk threshold, and transaction guard before bypassing approval.
    const submitterMayExecute =
      internalOptions?.submitterMayExecute !== undefined
        ? internalOptions.submitterMayExecute
        : session
          ? sessionHasPermission(session, "command:execute")
          : false;
    const isFullAuto = internalOptions.decisionSource === "AI_MODE_FULL_AUTO";
    const hasModePermission = Boolean(
      session && sessionHasPermission(session, isFullAuto ? "ai:action:full-auto" : "ai:action:auto"),
    );
    const effectiveAiPolicy = resolveEffectivePolicyForOrigin(policies, origin);
    const ceilingAllows = isFullAuto
      ? policies.aiMaxAutomationMode === "full_auto"
      : policies.aiMaxAutomationMode === "auto" || policies.aiMaxAutomationMode === "full_auto";
    const riskAllowed = isFullAuto
      ? assessment.level !== "critical" || policies.aiFullAutoAllowCritical
      : !isHighOrCriticalRisk(assessment.level);
    if (
      Boolean(recordCreation) &&
      payload.approvalRequired !== true &&
      submitterMayExecute &&
      hasModePermission &&
      !assessment.denylisted &&
      effectiveAiPolicy !== "always" &&
      ceilingAllows &&
      riskAllowed
    ) {
      requiresApproval = false;
      decisionSource = internalOptions.decisionSource;
    } else {
      const decision = decideCommandApproval({
        policies,
        origin,
        riskLevel: assessment.level,
        denylisted: assessment.denylisted,
        submitterMayExecute,
        requestedReview: payload.approvalRequired === true,
      });
      requiresApproval = decision.requiresApproval;
      if (!requiresApproval) {
        decisionSource = "POLICY_DIRECT";
      }
    }
  } else {
    const submitterMayExecute =
      internalOptions?.submitterMayExecute !== undefined
        ? internalOptions.submitterMayExecute
        : session
          ? sessionHasPermission(session, "command:execute")
          : (origin === "DEPLOYMENT" || origin === "DEPLOYMENT_ROLLBACK"
            ? true
            : payload.submissionMode === "user");
    const decision = decideCommandApproval({
      policies,
      origin,
      riskLevel: assessment.level,
      denylisted: assessment.denylisted,
      submitterMayExecute,
      requestedReview: payload.approvalRequired === true,
    });
    requiresApproval = decision.requiresApproval;
    if (!requiresApproval) {
      decisionSource = internalOptions?.decisionSource ?? "POLICY_DIRECT";
    }
  }

  const approveOnCreate = !requiresApproval ? internalOptions?.approveOnCreate : undefined;
  const scheduledTaskGuard = internalOptions?.scheduledTaskGuard;
  let commandRequest: Awaited<ReturnType<typeof prisma.commandRequest.create>> & {
    targets: Prisma.CommandTargetGetPayload<{ select: typeof SUBMISSION_TARGET_SELECT }>[];
  };
  try {
    // The status is read when the row is written: a scheduled guard may have just decided it from the locked task.
    const insert = (db: Prisma.TransactionClient, status: "PENDING_APPROVAL" | "APPROVED" = requiresApproval ? "PENDING_APPROVAL" : "APPROVED") => db.commandRequest.create({
      data: {
        title: payload.title,
        command: payload.command,
        reason: payload.reason,
        requesterId: payload.requesterId,
        initiatedByType: payload.submissionMode === "assistant" ? "ASSISTANT" : "USER",
        origin,
        riskLevel: assessment.level,
        riskReasons: assessment.reasons,
        decisionSource,
        policyEvidence: policyEvidence as unknown as Prisma.InputJsonValue,
        canaryFirst,
        maxConcurrency,
        stopOnFailure,
        executionEpoch: 0,
        status,
        teamId,
        idempotencyKey: storedKey ?? null,
        targets: {
          create: payload.serverIds.map((serverId, index) => ({
            serverId,
            status,
            dispatchOrder: index,
          })),
        },
      },
      include: { targets: visibleTargets },
    });
    const playbookGuard = internalOptions?.reviewedPlaybookGuard;
    const needsTransaction = Boolean(recordCreation || approveOnCreate || scheduledTaskGuard || playbookGuard || reviewedCommand || internalOptions?.recordEndpointReceipts);
    commandRequest = needsTransaction ? await prisma.$transaction(async tx => {
      let recordReceipts = Boolean(approveOnCreate || internalOptions?.recordEndpointReceipts);
      if (playbookGuard) {
        const operatingSystems = await playbookGuard(tx, payload.command, payload.serverIds);
        assessment = classifyCommandRiskForTargets(payload.command, operatingSystems);
        recordReceipts = true;
      }
      if (scheduledTaskGuard) {
        const live = await scheduledTaskGuard(tx);
        recordReceipts ||= Boolean(live.recordEndpointReceipts);
        if (origin === "SCHEDULED_TASK") {
          if (live.aiSchedule) {
            const creator = live.approvalRequired ? null : await loadJobOwnerSession(payload.requesterId, teamId, tx);
            ({ requiresApproval, decisionSource } = aiStandingApproval(live.approvalRequired, !!creator && sessionHasPermission(creator, "command:execute"), maySelfReviewCommands(creator, policies.commandSelfReview)));
            policyEvidence.effectivePolicy = resolveEffectivePolicyForOrigin(policies, "AI_AUTOMATION");
          } else {
            ({ requiresApproval, decisionSource } = scheduledTaskApproval(live.approvalRequired));
          }
        }
      }
      const created = await insert(tx);
      if (reviewedCommand) await verifyLockedCommandContent(tx, created.id, created, { expected: reviewedCommand });
      if (recordReceipts) {
        const targets = await tx.commandTarget.findMany({
          where: { commandRequestId: created.id },
          select: { id: true, serverId: true, server: { select: approvalEndpointSelect } },
        });
        if (targets.length !== payload.serverIds.length) throw new ConflictError(t("backend.command.connectionChanged"));
        if (targets.length > 0) {
          await tx.executionLog.createMany({
            data: targets.map((target) => ({
              id: approvalReceiptId(target.id, target.server),
              commandRequestId: created.id,
              serverId: target.serverId,
              summary: `Approved endpoint ${target.server.username}@${target.server.host}:${target.server.port}`,
            })),
          });
        }
      }
      if (approveOnCreate) {
        await tx.commandApproval.create({
          data: {
            commandRequestId: created.id,
            approverId: approveOnCreate.approverId,
            approved: true,
            comment: approveOnCreate.comment ?? null,
          },
        });
      }
      await recordCreation?.(tx, created.id);
      return created;
    }) : await insert(prisma);
  } catch (error) {
    if (storedKey && isUniqueViolation(error)) {
      const existing = await replay(storedKey);
      if (existing) return existing;
      throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
    }
    throw error;
  }

  publishOperationTasksUpdated({
    source: "command",
    teamId: commandRequest.teamId,
    ownerUserId: payload.requesterId,
  });

  if (!requiresApproval) {
    // The request is durably APPROVED: if enqueuing fails now, the command
    // maintenance worker enqueues it on its next sweep. Throwing would tell
    // callers nothing was created while the command still runs (a deployment
    // or AI action marked failed, or a retry creating a second command).
    const enqueued = await enqueueApprovedCommandExecution(
      commandRequest.id,
      t("backend.command.enqueuedFromCreate"),
    ).catch((error) => {
      commandLogger.warn("enqueue after create failed; left for the maintenance worker", {
        commandRequestId: commandRequest.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    // A failed review can already have settled the request and notified the requester.
    if (enqueued !== false) notifyCommandResult(payload.requesterId, payload.title, "approved", commandRequest.teamId, commandRequest.id).catch((err) => { commandLogger.warn("notifyCommandResult failed", { error: err instanceof Error ? err.message : String(err) }); });
  } else if (!internalOptions?.skipPendingNotification?.()) {
    // Notify admins about pending command approval
    notifyCommandPending(payload.requesterId, payload.title, commandRequest.teamId, commandRequest.id).catch((err) => { commandLogger.warn("notifyCommandPending failed", { error: err instanceof Error ? err.message : String(err) }); });
  }

  return {
    ...commandRequest,
    origin,
    riskLevel: assessment.level,
    riskReasons: assessment.reasons,
    decisionSource,
    requiresApproval,
  };
}

export async function reviewCommandRequest(
  input: ReviewCommandInput,
  session?: CommandSessionScope | null,
) {
  const payload = reviewCommandSchema.parse(input);
  const request = await prisma.commandRequest.findFirst({
    where: {
      id: payload.commandRequestId,
      // Quarantine null-team requests: a team user must not approve/reject
      // another team's (or unassigned legacy) request.
      ...(session ? commandRequestTeamWhere(session) : {}),
    },
    include: { scheduledTaskRuns: { where: { manual: true }, select: { manual: true }, take: 1 } },
  });

  if (!request) {
    throw new NotFoundError(t("backend.command.requestNotFound"));
  }

  if (request.status !== "PENDING_APPROVAL") {
    // Say why, when the reason is that its schedule moved on: "not pending" read like someone else had decided it.
    if (request.status === "CANCELLED" && (await scheduledRequestStanding(request.id)).state === "superseded") {
      throw new ConflictError(t("backend.command.scheduledRequestSuperseded"));
    }
    throw new BusinessError(t("backend.command.notPendingApproval"));
  }

  // A schedule's older occurrence must not be approved once a newer one has been filed: it would run late, next to
  // the newer one. The worker expires it when it files the newer request; this covers the moment before that.
  if (payload.approved) {
    const standing = await scheduledRequestStanding(request.id);
    if (standing.state === "superseded") {
      if (standing.expire) {
        const expired = await prisma.$transaction((tx) => expireSupersededScheduledRequest(tx, request.id));
        if (expired) publishOperationTasksUpdated({ source: "command", teamId: request.teamId, ownerUserId: request.requesterId });
      }
      throw new ConflictError(t("backend.command.scheduledRequestSuperseded"));
    }
  }

  // Separation of duties: requester cannot approve/reject their own request
  // (even if they also hold command:approve). Admins with team:manage (or
  // approvers when platform `command.selfReview = "approvers"`) may still
  // self-review in single-operator deployments.
  const policies = await getApprovalPolicySettings({ fresh: true });
  const initiator = manualRunInitiator(request.idempotencyKey);
  const legacyManual = request.scheduledTaskRuns?.length && !initiator;
  const isSelfReview = request.requesterId === payload.approverId || initiator === payload.approverId || Boolean(legacyManual);
  if (isSelfReview && !maySelfReviewCommands(session, policies.commandSelfReview)) {
    throw new BusinessError(t("backend.command.cannotSelfReview"));
  }

  // Protected AI config writes / rollbacks require explicit critical acknowledgement on approval.
  if (payload.approved && typeof prisma.aiHostedAction?.findFirst === "function") {
    const actionIdFromKey = hostedActionIdFromKey(request.idempotencyKey);
    if (actionIdFromKey) {
      const linkedAction = await prisma.aiHostedAction.findFirst({
        where: {
          teamId: request.teamId,
          actionType: { in: ["modify_config", "rollback_config"] },
          OR: [{ commandRequestId: request.id }, { id: actionIdFromKey }],
        },
        select: { actionType: true, params: true },
      });
      if (
        linkedAction &&
        isProtectedConfigAction(linkedAction.actionType, parseHostedActionParams(linkedAction.params)) &&
        payload.acknowledgeCritical !== true
      ) {
        throw new BusinessError(t("backend.ai.criticalAckRequired"));
      }
    }
  }

  // A critical-risk or denylisted command is approved knowingly or not at all. The checkbox on the page is a
  // convenience; this is the rule, and it also keeps such a request out of any approval sent without it (batch).
  if (payload.approved && payload.acknowledgeRisk !== true && payload.acknowledgeCritical !== true) {
    const targetSystems = typeof prisma.commandTarget?.findMany === "function"
      ? await prisma.commandTarget.findMany({
          where: { commandRequestId: request.id },
          select: { server: { select: { operatingSystem: true } } },
        })
      : [];
    const systems = (Array.isArray(targetSystems) ? targetSystems : []).map((target) => target?.server?.operatingSystem);
    if (commandRiskAckKind(request, systems)) {
      throw new BusinessError(t("backend.command.riskAckRequired"));
    }
  }

  const nextStatus = payload.approved ? "APPROVED" : "REJECTED";
  const reviewDecisionSource: CommandDecisionSource = isSelfReview ? "SELF_REVIEW" : "REVIEWER";
  const reviewTargetScope = session && payload.approved
    ? { server: { AND: [{ teamId: request.teamId }, serverTeamWhere(session)] } }
    : null;

  // Atomic compare-and-swap: prevent concurrent approvers from double-executing
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.commandRequest.updateMany({
      where: {
        id: payload.commandRequestId,
        status: "PENDING_APPROVAL",
        ...(reviewTargetScope ? { targets: { every: reviewTargetScope } } : {}),
        ...(session ? commandRequestTeamWhere(session) : {}),
      },
      data: payload.approved
        ? { status: nextStatus, decisionSource: reviewDecisionSource }
        : { status: nextStatus, decisionSource: reviewDecisionSource, workerId: null, workerHeartbeatAt: null },
    });

    if (claimed.count === 0) {
      if (reviewTargetScope && await tx.commandTarget.findFirst({
        where: { commandRequestId: request.id, NOT: reviewTargetScope },
        select: { id: true },
      })) {
        throw new ForbiddenError(t("backend.command.targetsOutOfScope"));
      }
      throw new BusinessError(t("backend.command.alreadyReviewed"));
    }
    if (payload.approved) {
      await verifyLockedCommandContent(tx, request.id, request);
      await tx.commandTarget.updateMany({
        where: { commandRequestId: payload.commandRequestId, status: "PENDING_APPROVAL" },
        data: { status: "APPROVED" },
      });
      const targets = await tx.commandTarget.findMany({
        where: { commandRequestId: request.id }, select: { id: true, serverId: true, server: { select: approvalEndpointSelect } },
      });
      const existingReceipts = typeof tx.executionLog?.findMany === "function"
        ? await tx.executionLog.findMany({
            where: { commandRequestId: request.id, id: { startsWith: "approval-" } },
            select: { id: true },
          })
        : [];
      if (existingReceipts.length > 0) {
        const receiptIds = new Set(existingReceipts.map((row) => row.id));
        if (targets.some((target) => !matchingApprovalReceiptIds(target.id, target.server).some(id => receiptIds.has(id)))) {
          throw new ConflictError(t("backend.command.connectionChanged"));
        }
      } else if (targets.length > 0) {
        await tx.executionLog.createMany({ data: targets.map(target => ({
          id: approvalReceiptId(target.id, target.server), commandRequestId: request.id, serverId: target.serverId,
          summary: `Approved endpoint ${target.server.username}@${target.server.host}:${target.server.port}`,
        })) });
      }
    }
    await tx.commandApproval.create({
      data: {
        commandRequestId: payload.commandRequestId,
        approverId: payload.approverId,
        approved: payload.approved,
        comment: payload.comment,
      },
    });
    if (!payload.approved) {
      await tx.commandTarget.updateMany({
        where: { commandRequestId: payload.commandRequestId },
        data: {
          status: "REJECTED",
          finishedAt: new Date(),
        },
      });

      await tx.executionLog.create({
        data: {
          commandRequestId: payload.commandRequestId,
          serverId: null,
          summary: t("backend.command.rejectedSummary"),
        },
      });
    }
  });

  publishOperationTasksUpdated({
    source: "command",
    teamId: request.teamId,
    ownerUserId: request.requesterId,
  });

  if (payload.approved) {
    // Notify requester: command approved
    notifyCommandResult(request.requesterId, request.title, "approved", request.teamId, request.id).catch((err) => { commandLogger.warn("notifyCommandResult failed", { error: err instanceof Error ? err.message : String(err) }); });

    // The approval is committed; a failed enqueue is retried by the
    // maintenance worker, so it must not report the approval as failed.
    await enqueueApprovedCommandExecution(
      payload.commandRequestId,
      t("backend.command.enqueuedFromApproval"),
    ).catch((error) => {
      commandLogger.warn("enqueue after approval failed; left for the maintenance worker", {
        commandRequestId: payload.commandRequestId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return prisma.commandRequest.findUniqueOrThrow({
      where: { id: payload.commandRequestId },
    });
  }

  // Notify requester: command rejected
  notifyCommandResult(request.requesterId, request.title, "rejected", request.teamId, request.id).catch((err) => { commandLogger.warn("notifyCommandResult failed", { error: err instanceof Error ? err.message : String(err) }); });
  await import("@/lib/ai/hosted-outcome")
    .then(({ projectCommandOutcomeToHostedAction }) => projectCommandOutcomeToHostedAction(payload.commandRequestId))
    .catch(() => undefined);

  // Return post-CAS row (same as approve path). The pre-tx `request` snapshot
  // still has status PENDING_APPROVAL and would mislead API/UI clients.
  return prisma.commandRequest.findUniqueOrThrow({
    where: { id: payload.commandRequestId },
  });
}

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

/**
 * Of the given requests, those that must be reviewed one at a time: approving them takes an explicit
 * acknowledgement (critical-risk, denylisted, or a protected configuration file), which a batch cannot give.
 * Scoped like every other read: an id outside the caller's customer is simply not reported.
 */
export async function listRequestsRequiringIndividualReview(
  commandRequestIds: readonly string[],
  session?: CommandSessionScope | null,
): Promise<Set<string>> {
  const ids = [...new Set(commandRequestIds.map((id) => id.trim()).filter(Boolean))];
  const flagged = new Set<string>();
  if (ids.length === 0) return flagged;
  const rows = await prisma.commandRequest.findMany({
    where: { id: { in: ids }, ...(session ? commandRequestTeamWhere(session) : {}) },
    select: {
      id: true, teamId: true, idempotencyKey: true, riskLevel: true, command: true,
      targets: { select: { server: { select: { operatingSystem: true } } } },
    },
  });
  const requests = Array.isArray(rows) ? rows : [];
  const configActions = await loadConfigReviewActionsByRequestId(requests);
  for (const row of requests) {
    const action = configActions.get(row.id);
    if (action && isProtectedConfigAction(action.actionType, parseHostedActionParams(action.params))) {
      flagged.add(row.id);
      continue;
    }
    const systems = (Array.isArray(row.targets) ? row.targets : []).map((target) => target?.server?.operatingSystem);
    if (commandRiskAckKind(row, systems)) flagged.add(row.id);
  }
  return flagged;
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
