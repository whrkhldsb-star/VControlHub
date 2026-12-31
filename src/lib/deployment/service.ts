import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, teamCreateDataForServers } from "@/lib/auth/team-scope";
import type { ApprovalDecisionReason } from "@/lib/command/approval-policy";
import type { ApprovalPolicyMode } from "@/lib/settings/command-policy";
import { clampRolloutConcurrency, commandRequestTitle } from "@/lib/command/schema";
import { commandTemplateScopeWhere } from "@/lib/command-template/service";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import { deploymentCommandKey } from "./command-keys";
import {
  assessDeploymentCommand,
  resolveDeploymentSelfApproval,
  submitDeploymentCommand,
  type DeploymentApprovalOptions,
} from "./command-submission";
import { linkOrFailDeploymentRun, resolveDeploymentRunStatus } from "./run-reconciliation";
import { prepareDeploymentTargets, type SessionScope } from "./run-scope";
import { renderDeploymentCommand } from "./variables";

export { canSelfApproveDeployments, type DeploymentApprovalOptions } from "./command-submission";
export { canRollbackSourceCommand, createDeploymentRollbackRun } from "./rollback";
export { getVisibleDeploymentRun, listDeploymentRuns, settleDeploymentRunsOfCommand, settleDeploymentRunsOfEndedCommands } from "./run-reconciliation";
export type { SessionScope } from "./run-scope";
export { getDeploymentTemplate, listDeploymentTemplatePage, listDeploymentTemplates } from "./template-picker";

/** How a multi-server deployment is rolled out. Meaningless (and ignored) for a single target. */
export type DeploymentRolloutOptions = {
  /** Run on the first selected server alone, and continue only if it succeeds. */
  canaryFirst?: boolean;
  maxConcurrency?: number;
  /** Stop dispatching to the remaining servers once one fails. */
  stopOnFailure?: boolean;
};

function rolloutFor(serverIds: string[], rollout?: DeploymentRolloutOptions) {
  // One target has nothing to stage: no canary to go first, no one else to stop for.
  if (!rollout || serverIds.length < 2) return {};
  return {
    ...(rollout.canaryFirst ? { canaryFirst: true } : {}),
    ...(rollout.maxConcurrency !== undefined ? { maxConcurrency: clampRolloutConcurrency(rollout.maxConcurrency) } : {}),
    ...(rollout.stopOnFailure ? { stopOnFailure: true } : {}),
  };
}

export type DeploymentPreview = {
  previewVersion: string;
  riskLevel: string;
  riskReasons: string[];
  denylisted: boolean;
  requiresApproval: boolean;
  reason: ApprovalDecisionReason;
  effectivePolicy: ApprovalPolicyMode;
  /** The caller may approve this deployment as they launch it. */
  canSelfApprove: boolean;
  /** Approving it (here or on the approvals page) takes an explicit risk acknowledgement. */
  requiresRiskAck: boolean;
  /** The command exactly as it will run, for a reader who may see the template's text. */
  renderedCommand: string;
  renderedRollbackCommand: string | null;
  hasRollbackCommand: boolean;
  targetCount: number;
  targets: Awaited<ReturnType<typeof prepareDeploymentTargets>>["targets"];
  policy: { overridden: boolean; degraded: boolean };
};

/**
 * What launching this deployment would do, without launching it: the rendered command, its risk, whether it will
 * wait for approval and why. Runs every check the launch does (scope, availability, template access, variables),
 * so a preview that succeeds is a launch that is not refused for those reasons a moment later.
 */
export async function previewDeploymentSubmission(
  input: DeploymentDraft,
  session: SessionScope,
): Promise<DeploymentPreview> {
  const normalized = normalizeDeploymentInput({ ...input, requesterId: session.userId });
  return reviewDeployment(await prepareDeployment(normalized, session), input, session);
}

type DeploymentDraft = {
  templateId: string;
  serverIds: string[];
  variables: Record<string, string>;
  rollout?: DeploymentRolloutOptions;
};

async function prepareDeployment(normalized: DeploymentDraft, session: SessionScope) {
  const { shell, targets, endpoints } = await prepareDeploymentTargets(normalized.serverIds, session);
  const template = await prisma.commandTemplate.findFirst({ where: { id: normalized.templateId, ...commandTemplateScopeWhere(session) } });
  if (!template) throw new NotFoundError(t("backend.deployment.deploymentTemplateNotFound"));
  if (template.createdById !== undefined && !canReadTemplateBody(template, session)) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
  assertTemplateVariables(template.command, template.variables, normalized.variables, template.rollbackCommand);
  const renderedCommand = renderDeploymentCommand(template.command, normalized.variables, shell);
  const renderedRollbackCommand = template.rollbackCommand
    ? renderDeploymentCommand(template.rollbackCommand, normalized.variables, shell)
    : null;
  return { template, renderedCommand, renderedRollbackCommand, targets, endpoints, serverIds: normalized.serverIds };
}

async function reviewDeployment(
  prepared: Awaited<ReturnType<typeof prepareDeployment>>,
  input: DeploymentDraft,
  session: SessionScope,
): Promise<DeploymentPreview> {
  const { renderedCommand, targets, template, serverIds, endpoints } = prepared;
  const { assessment, decision, resolution, canSelfApprove, requiresRiskAck } = await assessDeploymentCommand(
    renderedCommand, serverIds, session, "DEPLOYMENT",
  );
  const previewVersion = createHash("sha256").update(JSON.stringify([
    session.userId, session.currentTeamId, template.id, template.updatedAt, renderedCommand, prepared.renderedRollbackCommand,
    serverIds.map(id => [id, endpoints.get(id)]), rolloutFor(serverIds, input.rollout),
    assessment.level, assessment.denylisted, decision.requiresApproval, decision.reason, decision.effectivePolicy,
    canSelfApprove, requiresRiskAck, resolution.overridden, resolution.degraded,
  ])).digest("hex");
  return {
    previewVersion,
    riskLevel: assessment.level,
    riskReasons: assessment.reasons,
    denylisted: assessment.denylisted,
    requiresApproval: decision.requiresApproval,
    reason: decision.reason,
    effectivePolicy: decision.effectivePolicy,
    canSelfApprove: decision.requiresApproval && canSelfApprove,
    requiresRiskAck,
    renderedCommand,
    renderedRollbackCommand: prepared.renderedRollbackCommand,
    hasRollbackCommand: Boolean(template.rollbackCommand?.trim()),
    targetCount: serverIds.length,
    targets,
    policy: { overridden: resolution.overridden, degraded: resolution.degraded },
  };
}

function normalizeDeploymentInput(input: {
  templateId: string;
  serverIds: string[];
  variables: Record<string, string>;
  requesterId: string;
  reason?: string;
}) {
  const templateId = input.templateId.trim();
  const requesterId = input.requesterId.trim();
  const serverIds = Array.from(new Set(input.serverIds.map((id) => id.trim()).filter(Boolean)));
  const reason = input.reason?.trim();
  if (!templateId) throw new ValidationError(t("backend.deployment.deploymentTemplateIsRequired"));
  if (!requesterId) throw new ValidationError(t("backend.deployment.requesterIsRequired"));
  if (serverIds.length < 1) throw new ValidationError(t("backend.deployment.atLeast1TargetVpsMustBeSelected"));
  if (reason && reason.length > 500) throw new ValidationError(t("backend.deployment.reasonMustBeAtMost500Characters"));
  return { ...input, templateId, requesterId, serverIds, reason };
}

function assertTemplateVariables(
  command: string,
  templateVariables: string[] | null | undefined,
  variables: Record<string, string>,
  rollbackCommand?: string | null,
) {
  const scan = `${command}\n${rollbackCommand ?? ""}`;
  const placeholders = Array.from(
    scan.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g),
  ).map((match) => match[1]!);
  const required = Array.from(
    new Set([
      ...(Array.isArray(templateVariables) ? templateVariables : []),
      ...placeholders,
    ]),
  ).filter(Boolean);
  const missing = required.filter((name) => !Object.hasOwn(variables, name) || !variables[name]?.trim());
  if (missing.length > 0)
    throw new ValidationError(apiCopy("apiCopy.deployment.template.variables.not.fully.filled.in.a18cdd6c", { v0: String(missing.join(", ")) }));
}

type DeploymentLaunch = DeploymentDraft & {
  requesterId: string;
  reason?: string;
  idempotencyKey?: string;
  previewVersion?: string;
  approval?: DeploymentApprovalOptions;
};

function rolloutIdentity(serverIds: string[], input?: DeploymentRolloutOptions) {
  const rollout = rolloutFor(serverIds, input);
  return [Boolean(rollout.canaryFirst), clampRolloutConcurrency(rollout.maxConcurrency), Boolean(rollout.stopOnFailure)];
}

// Persisted with the run, before the dispatch transaction. A retry of a partially submitted run
// must not change the canary, rollout, preview or approval while recovering its command.
function dispatchFingerprint(input: DeploymentLaunch, serverIds: string[]) {
  return createHash("sha256").update(JSON.stringify([
    serverIds, rolloutIdentity(serverIds, input.rollout), input.previewVersion ?? null,
    Boolean(input.approval?.autoApprove), Boolean(input.approval?.acknowledgeRisk),
  ])).digest("hex");
}

export async function createDeploymentRunFromTemplate(
  input: DeploymentLaunch,
  session: SessionScope,
) {
  const rawIdempotencyKey = input.idempotencyKey?.trim();
  if (rawIdempotencyKey !== undefined && (!rawIdempotencyKey || rawIdempotencyKey.length > 300))
    throw new ValidationError(t("backend.command.idempotencyKeyInUse"));
  const idempotencyScope = session.currentTeamId
    ? `team:${session.currentTeamId}`
    : `user:${session.userId}`;
  const idempotencyKey = rawIdempotencyKey
    ? "v2:" + createHash("sha256").update(JSON.stringify([idempotencyScope, rawIdempotencyKey])).digest("hex")
    : null;
  if (!idempotencyKey) return createDeploymentRunFromTemplateUnlocked(input, session);
  const release = await acquireAdvisoryLock("deployment", `create:${idempotencyKey}`);
  try {
    return await createDeploymentRunFromTemplateUnlocked({ ...input, idempotencyKey }, session);
  } finally {
    await release();
  }
}

async function createDeploymentRunFromTemplateUnlocked(
  input: DeploymentLaunch,
  session: SessionScope,
) {
  const normalized = normalizeDeploymentInput(input);
  const teamId = (await teamCreateDataForServers(session, normalized.serverIds)).teamId ?? null;
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const fingerprint = idempotencyKey ? dispatchFingerprint(input, normalized.serverIds) : null;
  const existing = idempotencyKey ? await prisma.deploymentRun.findFirst({
    where: { idempotencyKey, teamId, ...activeCustomerTeamWhere(session) },
    include: { commandRequest: { select: { status: true, canaryFirst: true, maxConcurrency: true, stopOnFailure: true } } },
  }) : null;
  if (existing) {
    if (existing.createdBy !== normalized.requesterId || existing.templateId !== normalized.templateId ||
        !isDeepStrictEqual(existing.serverIds, normalized.serverIds) || !isDeepStrictEqual(existing.variables, normalized.variables) ||
        (existing.dispatchFingerprint && existing.dispatchFingerprint !== fingerprint)) {
      throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
    }
    if (existing.commandRequest) {
      if (!isDeepStrictEqual(rolloutIdentity(existing.serverIds, existing.commandRequest), rolloutIdentity(normalized.serverIds, input.rollout))) {
        throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
      }
      const { commandRequest: _command, ...run } = existing;
      return { ...run, ...resolveDeploymentRunStatus(existing) };
    }
    if (existing.commandRequestId || existing.status !== "PENDING") return existing;
  }
  const prepared = await prepareDeployment(normalized, session);
  const { template, renderedCommand, renderedRollbackCommand, endpoints } = prepared;
  const preview = input.previewVersion ? await reviewDeployment(prepared, input, session) : null;
  if (preview && (preview.previewVersion !== input.previewVersion || (existing && existing.renderedCommand !== renderedCommand))) {
    throw new ConflictError(t("backend.deployment.previewChanged"));
  }
  const approval = preview ? {
    ...input.approval,
    reviewed: { endpoints, requiresApproval: preview.requiresApproval },
  } : input.approval;

  if (existing) {
    // Still pending with no matching command: this is a new dispatch, linked in the creating transaction.
    let linkedInTransaction = false;
    const command = await submitDeploymentCommand({
      title: commandRequestTitle("Deployment: ", template.name), command: existing.renderedCommand,
      reason: normalized.reason || "Recovered deployment request", submissionMode: "assistant",
      requesterId: normalized.requesterId, serverIds: existing.serverIds, teamId: existing.teamId,
      idempotencyKey: deploymentCommandKey(existing.id),
      ...rolloutFor(existing.serverIds, input.rollout),
    }, session, async (tx, commandRequestId) => {
      await linkSubmittedDeploymentRun(tx, existing, commandRequestId);
      linkedInTransaction = true;
    }, approval);
    if (!linkedInTransaction) {
      const recovered = await prisma.deploymentRun.updateMany({
        where: { id: existing.id, teamId: existing.teamId, commandRequestId: null, status: "PENDING", AND: activeCustomerTeamWhere(session) },
        data: { commandRequestId: command.id, status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING", completedAt: null, errorMessage: null },
      });
      if (!recovered.count) throw new NotFoundError(t("backend.deployment.deploymentRunNotFound"));
    }
    const recoveredRun = await prisma.deploymentRun.findFirst({ where: { id: existing.id, ...activeCustomerTeamWhere(session) } });
    if (!recoveredRun) throw new NotFoundError(t("backend.deployment.deploymentRunNotFound"));
    return recoveredRun;
  }

  // Refused before anything is recorded: a self-approval that is not allowed (or lacks its risk acknowledgement)
  // leaves no half-made run behind.
  await resolveDeploymentSelfApproval({ command: renderedCommand, serverIds: normalized.serverIds }, session, input.approval, "DEPLOYMENT");

  const run = await prisma.$transaction(async (tx) => {
    const created = await tx.deploymentRun.create({
      data: {
        templateId: template.id,
        idempotencyKey,
        dispatchFingerprint: fingerprint,
        variables: normalized.variables,
        renderedCommand,
        serverIds: normalized.serverIds,
        createdBy: normalized.requesterId,
        status: "PENDING",
        teamId,
      },
    });

    const snapshot = await tx.deploymentSnapshot.create({
      data: {
        sourceRunId: created.id,
        templateId: template.id,
        templateName: template.name,
        deployCommand: renderedCommand,
        rollbackCommand: renderedRollbackCommand,
        variables: normalized.variables,
        serverIds: normalized.serverIds,
        createdBy: normalized.requesterId,
      },
    });
    return tx.deploymentRun.update({ where: { id: created.id }, data: { snapshotId: snapshot.id } });
  });

  try {
    // The run is linked in the command's own transaction: the link is the durable
    // receipt that this run submitted a command, so a retry never submits it again.
    let linkedInTransaction = false;
    const command = await submitDeploymentCommand({
      title: commandRequestTitle("Deployment: ", template.name),
      command: renderedCommand,
      reason: normalized.reason || "Deployment template triggered",
      submissionMode: "assistant",
      requesterId: normalized.requesterId,
      serverIds: normalized.serverIds,
      teamId,
      idempotencyKey: deploymentCommandKey(run.id),
      ...rolloutFor(normalized.serverIds, input.rollout),
    }, session, async (tx, commandRequestId) => {
      await linkSubmittedDeploymentRun(tx, { id: run.id, teamId }, commandRequestId);
      linkedInTransaction = true;
    }, approval);
    // A replayed command (created earlier under the same key) is linked here instead.
    // Awaited so a failed link write is settled below too: unawaited, it
    // escaped this catch and left the run PENDING and unlinked for good.
    const linked = linkedInTransaction
      ? await prisma.deploymentRun.findUniqueOrThrow({ where: { id: run.id } })
      : await prisma.deploymentRun.update({
        where: { id: run.id, teamId, commandRequestId: null },
        data: {
          commandRequestId: command.id,
          status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING",
        },
      });
    publishOperationTasksUpdated({
      source: "deployment",
      teamId,
      ownerUserId: normalized.requesterId,
    });
    return linked;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to create command approval chain";
    // The command may exist although this failed (our link write failed, or
    // its creation committed but the reply was lost): link it instead of
    // reporting a deployment as failed while its command awaits approval or
    // runs.
    await linkOrFailDeploymentRun(run, message).catch(recoveryError => {
      if (recoveryError instanceof ConflictError) throw recoveryError;
    });
    throw error;
  }
}

/**
 * Link a still-PENDING run to the command just created for it, inside that command's transaction. If the run was
 * linked or settled meanwhile the command rolls back with it instead of running unrecorded.
 */
async function linkSubmittedDeploymentRun(
  tx: Prisma.TransactionClient,
  run: { id: string; teamId: string | null },
  commandRequestId: string,
) {
  const command = await tx.commandRequest.findUniqueOrThrow({ where: { id: commandRequestId }, select: { status: true } });
  const linked = await tx.deploymentRun.updateMany({
    where: { id: run.id, teamId: run.teamId, commandRequestId: null, status: "PENDING" },
    data: { commandRequestId, status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING" },
  });
  if (linked.count === 0) throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
}
