import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { deploymentRunTeamWhere, teamCreateData } from "@/lib/auth/team-scope";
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
import { linkExistingDeploymentCommand, linkOrFailDeploymentRun, resolveDeploymentRunStatus, sameTargets } from "./run-reconciliation";
import { prepareDeploymentTargets, type SessionScope } from "./run-scope";
import { renderDeploymentCommand } from "./variables";

export { canSelfApproveDeployments, type DeploymentApprovalOptions } from "./command-submission";
export { canRollbackSourceCommand, createDeploymentRollbackRun } from "./rollback";
export { getVisibleDeploymentRun, listDeploymentRuns } from "./run-reconciliation";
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
  input: { templateId: string; serverIds: string[]; variables: Record<string, string> },
  session: SessionScope,
): Promise<DeploymentPreview> {
  const normalized = normalizeDeploymentInput({ ...input, requesterId: session.userId });
  const { shell, targets } = await prepareDeploymentTargets(normalized.serverIds, session);
  const template = await prisma.commandTemplate.findFirst({ where: { id: normalized.templateId, ...commandTemplateScopeWhere(session) } });
  if (!template) throw new NotFoundError(t("backend.deployment.deploymentTemplateNotFound"));
  if (template.createdById !== undefined && !canReadTemplateBody(template, session)) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
  assertTemplateVariables(template.command, template.variables, normalized.variables, template.rollbackCommand);
  const renderedCommand = renderDeploymentCommand(template.command, normalized.variables, shell);
  const { assessment, decision, resolution, canSelfApprove, requiresRiskAck } = await assessDeploymentCommand(
    renderedCommand, normalized.serverIds, session, "DEPLOYMENT",
  );
  return {
    riskLevel: assessment.level,
    riskReasons: assessment.reasons,
    denylisted: assessment.denylisted,
    requiresApproval: decision.requiresApproval,
    reason: decision.reason,
    effectivePolicy: decision.effectivePolicy,
    canSelfApprove: decision.requiresApproval && canSelfApprove,
    requiresRiskAck,
    renderedCommand,
    hasRollbackCommand: Boolean(template.rollbackCommand?.trim()),
    targetCount: normalized.serverIds.length,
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

export async function createDeploymentRunFromTemplate(
  input: {
    templateId: string;
    serverIds: string[];
    variables: Record<string, string>;
    requesterId: string;
    reason?: string;
    idempotencyKey?: string;
    rollout?: DeploymentRolloutOptions;
    approval?: DeploymentApprovalOptions;
  },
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
    return await createDeploymentRunFromTemplateUnlocked({ ...input, idempotencyKey }, session, `${idempotencyScope}:${rawIdempotencyKey}`);
  } finally {
    await release();
  }
}

async function createDeploymentRunFromTemplateUnlocked(
  input: {
    templateId: string;
    serverIds: string[];
    variables: Record<string, string>;
    requesterId: string;
    reason?: string;
    idempotencyKey?: string;
    rollout?: DeploymentRolloutOptions;
    approval?: DeploymentApprovalOptions;
  },
  session: SessionScope,
  // compat(remove by 2027-03-31): deployment runs requested before idempotency keys were namespaced replay under their old key.
  legacyKey?: string,
) {
  const normalized = normalizeDeploymentInput(input);
  const teamId = teamCreateData(session).teamId ?? null;
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const existing = idempotencyKey ? await prisma.deploymentRun.findFirst({
    where: { idempotencyKey: { in: legacyKey ? [idempotencyKey, legacyKey] : [idempotencyKey] }, teamId, ...deploymentRunTeamWhere(session) },
    include: { commandRequest: { select: { status: true } } },
  }) : null;
  if (existing) {
    if (existing.createdBy !== normalized.requesterId || existing.templateId !== normalized.templateId ||
        !sameTargets(existing.serverIds, normalized.serverIds) || !isDeepStrictEqual(existing.variables, normalized.variables)) {
      throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
    }
    if (existing.commandRequest) {
      const { commandRequest: _command, ...run } = existing;
      return { ...run, ...resolveDeploymentRunStatus(existing) };
    }
    if (existing.commandRequestId || existing.status !== "PENDING") return existing;
    // Also recover a legacy command whose creation committed before its link. This is bookkeeping,
    // not permission to dispatch another command against a changed endpoint.
    const receipt = await linkExistingDeploymentCommand(existing);
    if (receipt === "collision") throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
    if (receipt === "linked") {
      const linked = await prisma.deploymentRun.findFirst({ where: { id: existing.id, ...deploymentRunTeamWhere(session) } });
      if (!linked) throw new NotFoundError(t("backend.deployment.deploymentRunNotFound"));
      return linked;
    }
  }
  const { shell } = await prepareDeploymentTargets(normalized.serverIds, session);
  const template = await prisma.commandTemplate.findFirst({ where: { id: normalized.templateId, ...commandTemplateScopeWhere(session) } });
  if (!template) throw new NotFoundError(t("backend.deployment.deploymentTemplateNotFound"));
  if (template.createdById !== undefined && !canReadTemplateBody(template, session)) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
  assertTemplateVariables(
    template.command,
    template.variables,
    normalized.variables,
    template.rollbackCommand,
  );
  const renderedCommand = renderDeploymentCommand(template.command, normalized.variables, shell);
  const renderedRollbackCommand = template.rollbackCommand
    ? renderDeploymentCommand(template.rollbackCommand, normalized.variables, shell)
    : null;

  if (existing) {
    // Still pending with no matching command: this is a new dispatch, linked in the creating transaction.
    let linkedInTransaction = false;
    const command = await submitDeploymentCommand({
      title: commandRequestTitle("Deployment: ", template.name), command: existing.renderedCommand,
      reason: normalized.reason || "Recovered deployment request", submissionMode: "assistant",
      requesterId: normalized.requesterId, serverIds: existing.serverIds, teamId: existing.teamId,
      idempotencyKey: deploymentCommandKey(existing.id, existing.idempotencyKey),
      ...rolloutFor(existing.serverIds, input.rollout),
    }, session, async (tx, commandRequestId) => {
      await linkSubmittedDeploymentRun(tx, existing, commandRequestId);
      linkedInTransaction = true;
    }, input.approval);
    if (!linkedInTransaction) {
      const recovered = await prisma.deploymentRun.updateMany({
        where: { id: existing.id, teamId: existing.teamId, commandRequestId: null, status: "PENDING", AND: deploymentRunTeamWhere(session) },
        data: { commandRequestId: command.id, status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING", completedAt: null, errorMessage: null },
      });
      if (!recovered.count) throw new NotFoundError(t("backend.deployment.deploymentRunNotFound"));
    }
    const recoveredRun = await prisma.deploymentRun.findFirst({ where: { id: existing.id, ...deploymentRunTeamWhere(session) } });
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
    // No session on createCommandRequest: stamp teamId from the DeploymentRun so the
    // spawned CommandRequest is not null-team (shared across all tenants in list views).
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
      idempotencyKey: deploymentCommandKey(run.id, idempotencyKey),
      ...rolloutFor(normalized.serverIds, input.rollout),
    }, session, async (tx, commandRequestId) => {
      await linkSubmittedDeploymentRun(tx, { id: run.id, teamId }, commandRequestId);
      linkedInTransaction = true;
    }, input.approval);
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
