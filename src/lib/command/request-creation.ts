import { createHash } from "node:crypto";
import type { CommandOrigin, Prisma } from "@prisma/client";
import { verifiedBearerToken } from "@/lib/auth/bearer-token";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma, isUniqueViolation } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { notifyCommandPending, notifyCommandResult } from "@/lib/notification/service";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import type { SelfReviewPolicy } from "@/lib/settings/command-policy";
import { approvalEndpointSelect, approvalReceiptId } from "./approval-identity";
import {
  buildPolicyEvidenceV1, decideCommandApproval,
  resolveEffectivePolicyForOrigin, type ApprovalDecisionReason, type CommandDecisionSource,
} from "./approval-policy";
import { getScopedApprovalPolicies } from "./approval-policy-settings";
import { approvedEndpointLog } from "./execution-log-messages";
import {
  assertCommandTargetServersInScope, commandLogger, deriveCommandOrigin, resolveCommandTeamId,
  type CommandSessionScope, type CreateCommandInternalOptions,
} from "./request-submission";
import { mayReviewCommandRequest, maySelfReviewCommands } from "./review-scope";
import { matchesCommandReview, verifyLockedCommandContent } from "./reviewed-content";
import { classifyCommandRiskForTargets, isHighOrCriticalRisk } from "./risk-classifier";
import { clampRolloutConcurrency, createCommandSchema, type CreateCommandInput } from "./schema";
import { enqueueApprovedCommandExecution } from "./service-execution";
import { recordPlatformSubmission } from "./submission-record";
import { commandRefusal } from "./windows-command-line";

const SUBMISSION_TARGET_SELECT = { id: true, serverId: true, status: true, dispatchOrder: true, skipReason: true } as const;

/** Nobody was looking when it was filed: an agent, the AI or a schedule did it in somebody's name. */
const FILED_IN_ABSENCE: ReadonlySet<CommandOrigin> = new Set(["API", "AI_AUTOMATION", "SCHEDULED_TASK"]);

/** Tells the reviewers that a request waits, and the person it was filed for in their absence, if they may release it. */
async function announcePending(request: { id: string; title: string; teamId: string | null; requesterId: string }, origin: CommandOrigin, selfReview: SelfReviewPolicy) {
  const owner = FILED_IN_ABSENCE.has(origin) ? await loadJobOwnerSession(request.requesterId, request.teamId) : null;
  await notifyCommandPending(request.requesterId, request.title, request.teamId, request.id,
    owner !== null && mayReviewCommandRequest(owner, request.requesterId, null, selfReview));
}

async function prepareSubmission(
  input: CreateCommandInput,
  session?: CommandSessionScope | null,
  source?: "api",
  internalOptions?: CreateCommandInternalOptions,
) {
  const payload = createCommandSchema.parse(input);
  const teamId = await resolveCommandTeamId(payload.teamId, session, payload.serverIds);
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

  async function replay(idempotencyKey: string) {
    const existing = await prisma.commandRequest.findFirst({
      where: { idempotencyKey, teamId, requesterId: payload.requesterId, ...(session ? { AND: activeCustomerTeamWhere(session) } : {}) },
      include: {
        targets: {
          select: { serverId: true, dispatchOrder: true },
          orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
        },
      },
    });
    if (!existing) return null;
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
      replayed: true,
      requiresApproval: existing.status === "PENDING_APPROVAL",
    };
  }
  return { payload, teamId, canaryFirst, maxConcurrency, stopOnFailure, reviewedCommand, storedKey, visibleTargets, replay };
}

async function resolveSubmissionPolicy(
  { payload, teamId, reviewedCommand }: Awaited<ReturnType<typeof prepareSubmission>>,
  hasCreationGuard: boolean,
  session?: CommandSessionScope | null,
  source?: "api",
  internalOptions?: CreateCommandInternalOptions,
) {
  // Scope servers by serverTeamWhere, or by stamped teamId on system paths
  // (playbook executor never has a session but always passes teamId).
  const targetServers = await assertCommandTargetServersInScope(payload.serverIds, session, teamId);
  const refusal = commandRefusal(payload.command, targetServers);
  if (refusal) throw new ValidationError(refusal);

  const apiToken = session ? verifiedBearerToken(session) : null;
  const origin = deriveCommandOrigin({ source, explicitOrigin: internalOptions?.origin, viaToken: Boolean(apiToken) || internalOptions?.viaToken });
  const assessment = classifyCommandRiskForTargets(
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
  // Filed with an API token: which one, as its page showed it then, so a later rename or revocation changes nothing.
  const policyEvidence = {
    ...buildPolicyEvidenceV1(policyResolution, origin), ...(reviewedCommand && { reviewedCommand }), ...(apiToken && { apiToken }),
  };

  let requiresApproval: boolean;
  let decisionSource: CommandDecisionSource | null = null;
  let approvalReason: ApprovalDecisionReason | "schedule" | "assistant_review" | null = null;
  // Scheduled task approval is fixed when saved, except global `always` overrides unattended runs.
  const standingApproval = (reason: typeof approvalReason) => ({
    requiresApproval: reason !== null, decisionSource: reason ? null : "STANDING_APPROVAL" as const, approvalReason: reason,
  });
  const scheduledTaskApproval = (requested?: boolean) =>
    standingApproval(policies.commandApprovalPolicy === "always" ? "policy_always" : requested ? "schedule" : null);
  const aiStandingApproval = (risk: typeof assessment, requested: boolean, submitterMayExecute: boolean, canSelfApprove: boolean) => {
    const decision = decideCommandApproval({ policies, origin: "AI_AUTOMATION", riskLevel: risk.level,
      denylisted: risk.denylisted, submitterMayExecute, requestedReview: requested });
    if (requested) return standingApproval("schedule");
    if (decision.effectivePolicy === "always") return standingApproval("policy_always");
    return standingApproval(!submitterMayExecute || (decision.requiresApproval && !canSelfApprove) ? decision.reason : null);
  };

  if (internalOptions?.approveOnCreate) {
    if (session) {
      if (!sessionHasPermission(session, "command:approve")) {
        throw new ForbiddenError(t("backend.ai.permissionDenied.required", { permission: "command:approve" }));
      }
      if (!mayReviewCommandRequest(session, payload.requesterId, null, policies.commandSelfReview)) {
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
    ({ requiresApproval, decisionSource, approvalReason } = scheduledTaskApproval(payload.approvalRequired));
  } else if (origin === "AI_AUTOMATION" && payload.approvalRequired === false) {
    // Standing approve_once automation: enforce AI policy, risk/denylist, execute permission, and self-review SoD.
    const submitterMayExecute =
      internalOptions?.submitterMayExecute !== undefined
        ? internalOptions.submitterMayExecute
        : !session || sessionHasPermission(session, "command:execute");
    const canSelfApprove = !session || maySelfReviewCommands(session, policies.commandSelfReview);
    ({ requiresApproval, decisionSource, approvalReason } = aiStandingApproval(assessment, false, submitterMayExecute, canSelfApprove));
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
      hasCreationGuard &&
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
      approvalReason = decision.reason;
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
      tokenApprovalMode: apiToken?.approvalMode ?? (origin === "API" ? "high_risk" : undefined),
    });
    policyEvidence.effectivePolicy = decision.effectivePolicy;
    requiresApproval = decision.requiresApproval;
    approvalReason = decision.reason;
    if (approvalReason === "requested" && origin === "AI_AUTOMATION") approvalReason = "schedule";
    if (approvalReason === "requested" && origin === "AI_CHAT") approvalReason = "assistant_review";
    if (!requiresApproval) {
      decisionSource = internalOptions?.decisionSource ?? "POLICY_DIRECT";
    }
  }

  return { origin, assessment, policies, policyEvidence, requiresApproval, decisionSource, approvalReason, scheduledTaskApproval, aiStandingApproval };
}

export async function createCommandRequest(
  input: CreateCommandInput,
  session?: CommandSessionScope | null,
  source?: "api",
  recordCreation?: (tx: Prisma.TransactionClient, commandRequestId: string) => Promise<void>,
  internalOptions?: CreateCommandInternalOptions,
) {
  const submission = await prepareSubmission(input, session, source, internalOptions);
  const { payload, teamId, canaryFirst, maxConcurrency, stopOnFailure, reviewedCommand, storedKey, visibleTargets, replay } = submission;

  if (storedKey) {
    const existing = await replay(storedKey);
    if (existing) return existing;
  }

  const policy = await resolveSubmissionPolicy(submission, Boolean(recordCreation), session, source, internalOptions);
  const { origin, policies, policyEvidence, scheduledTaskApproval, aiStandingApproval } = policy;
  let { assessment, requiresApproval, decisionSource, approvalReason } = policy;

  if (internalOptions?.expectedPending !== undefined && internalOptions.expectedPending !== requiresApproval) {
    throw new ConflictError(t("backend.deployment.previewChanged"));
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
        policyEvidence: {
          ...policyEvidence,
          ...(requiresApproval && { approvalReason }),
        } as unknown as Prisma.InputJsonValue,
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
            ({ requiresApproval, decisionSource, approvalReason } = aiStandingApproval(
              assessment, live.approvalRequired, !!creator && sessionHasPermission(creator, "command:execute"),
              maySelfReviewCommands(creator, policies.commandSelfReview),
            ));
            policyEvidence.effectivePolicy = resolveEffectivePolicyForOrigin(policies, "AI_AUTOMATION");
          } else {
            ({ requiresApproval, decisionSource, approvalReason } = scheduledTaskApproval(live.approvalRequired));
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
        const reviewed = internalOptions?.reviewedEndpoints;
        if (reviewed && targets.some(target => reviewed.get(target.serverId) !== approvalReceiptId(target.serverId, target.server))) {
          throw new ConflictError(t("backend.command.connectionChanged"));
        }
        if (targets.length > 0) {
          await tx.executionLog.createMany({
            data: targets.map((target) => ({
              id: approvalReceiptId(target.id, target.server),
              commandRequestId: created.id,
              serverId: target.serverId,
              summary: approvedEndpointLog(target.server),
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

  // The command page and the agents' endpoint record what they file themselves (`source` "api").
  if (source !== "api") {
    await recordPlatformSubmission({ ...commandRequest, riskLevel: assessment.level, requiresApproval }, {
      origin, requesterId: payload.requesterId, teamId: commandRequest.teamId, serverIds: payload.serverIds, submissionMode: payload.submissionMode,
    }).catch((error: unknown) => commandLogger.warn("could not record a filed command", { commandRequestId: commandRequest.id, error: String(error) }));
  }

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

    // Somebody else's approval is news to the requester. A failed review can already have settled the request and told them.
    if (enqueued !== false && decisionSource === "REVIEWER") notifyCommandResult(payload.requesterId, payload.title, "approved", commandRequest.teamId, commandRequest.id).catch((err) => { commandLogger.warn("notifyCommandResult failed", { error: err instanceof Error ? err.message : String(err) }); });
  } else if (!internalOptions?.skipPendingNotification?.()) {
    announcePending(commandRequest, origin, policies.commandSelfReview).catch((err) => { commandLogger.warn("notifyCommandPending failed", { error: err instanceof Error ? err.message : String(err) }); });
  }

  return {
    ...commandRequest,
    replayed: false,
    origin,
    riskLevel: assessment.level,
    riskReasons: assessment.reasons,
    decisionSource,
    requiresApproval,
  };
}
