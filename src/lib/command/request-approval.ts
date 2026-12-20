import { commandRequestTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { notifyCommandResult } from "@/lib/notification/service";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import {
  approvalEndpointSelect,
  approvalReceiptId,
  manualRunInitiator,
  matchingApprovalReceiptIds,
} from "./approval-identity";
import type { CommandDecisionSource } from "./approval-policy";
import { getApprovalPolicySettings } from "./approval-policy-settings";
import { isProtectedConfigAction } from "./config-write-path";
import { approvedEndpointLog } from "./execution-log-messages";
import { reportCommandOutcome } from "./outcome-hooks";
import { loadConfigReviewActionsByRequestId, parseHostedActionParams } from "./request-config-review";
import { commandLogger, type CommandSessionScope } from "./request-submission";
import { maySelfReviewCommands } from "./review-scope";
import { hostedActionIdFromKey, verifyLockedCommandContent } from "./reviewed-content";
import { commandRiskAckKind } from "./risk-ack";
import { expireSupersededScheduledRequest, scheduledRequestStanding } from "./scheduled-approval";
import { reviewCommandSchema, type ReviewCommandInput } from "./schema";
import { enqueueApprovedCommandExecution } from "./service-execution";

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
    if (request.status === "CANCELLED" && (await scheduledRequestStanding(prisma, request.id)).state === "superseded") {
      throw new ConflictError(t("backend.command.scheduledRequestSuperseded"));
    }
    throw new BusinessError(t("backend.command.notPendingApproval"));
  }

  // A schedule's older occurrence must not be approved once a newer one has been filed: it would run late, next to
  // the newer one. The worker expires it when it files the newer request; this covers the moment before that.
  if (payload.approved) {
    const standing = await scheduledRequestStanding(prisma, request.id);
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
  // compat(remove by 2027-03-31): scheduled-task runs requested before the manual-run initiator was recorded in the idempotency key.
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
          summary: approvedEndpointLog(target.server),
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
  await reportCommandOutcome(payload.commandRequestId);

  // Return post-CAS row (same as approve path). The pre-tx `request` snapshot
  // still has status PENDING_APPROVAL and would mislead API/UI clients.
  return prisma.commandRequest.findUniqueOrThrow({
    where: { id: payload.commandRequestId },
  });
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
