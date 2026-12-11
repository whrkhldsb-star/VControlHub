import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { renderDeploymentCommand, type DeploymentShell } from "./variables";
import { deploymentCommandKey, rollbackCommandKey } from "./command-keys";
import { DISPATCH_EVIDENCE_SELECT, targetMayHaveRun } from "@/lib/command/dispatch-evidence";
import { apiCopy } from "@/lib/i18n/api-copy";
import { prisma } from "@/lib/db";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { createCommandRequest } from "@/lib/command/service";
import { clampRolloutConcurrency, commandRequestTitle } from "@/lib/command/schema";
import { decideCommandApproval, type ApprovalDecisionReason, type ApprovalPolicyMode } from "@/lib/command/approval-policy";
import { getApprovalPolicySettings, getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { maySelfReviewCommands } from "@/lib/command/review-scope";
import { commandRiskAckKind } from "@/lib/command/risk-ack";
import { classifyCommandRiskForTargets } from "@/lib/command/risk-classifier";
import { auditUserAction } from "@/lib/audit/service";
import { commandTemplateScopeWhere, seedBuiltinTemplates } from "@/lib/command-template/service";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { deploymentRunTeamWhere, serverTeamWhere, teamCreateData } from "@/lib/auth/team-scope";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";

// TR-039: pure DTO types live in ./dto so client code can reach them
// without pulling the whole server-only service module. We import them
// for in-file use AND re-export them so every existing call site
// 'from "@/lib/deployment/service"' keeps working.
import { t } from "@/lib/i18n/service-translations";
import { OPERATION_TARGET_SELECT, operationTargetAvailability } from "@/lib/server/availability";
import { publishOperationTasksUpdated } from "@/lib/ws/operation-task-events";

export type SessionScope = Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & Partial<Pick<SessionPayload, "permissions">>;

/**
 * Scope for `DeploymentRun` queries. Strict, not the loose `teamWhere`: a run
 * holds the rendered command, its rollback snapshot and the target server ids,
 * and `createDeploymentRollbackRun` replays that snapshot as a real command
 * request. A `teamId: null` row is quarantined legacy data, so it stays
 * invisible to every tenant instead of being readable (and roll-back-able) by
 * all of them.
 */
/**
 * Load a deployment run by id under optional team scope.
 * Mutate paths (rollback) use this so cross-team IDs resolve as not-found (no IDOR).
 */
async function getDeploymentRunForSession(
  id: string,
  session: SessionScope,
  include?: {
    snapshot?: boolean;
    template?: boolean;
  },
) {
  return prisma.deploymentRun.findFirst({
    where: { id, ...deploymentRunTeamWhere(session) },
    include: {
      snapshot: include?.snapshot ?? false,
      template: include?.template ?? false,
      commandRequest: { select: { status: true } },
    },
  });
}


/**
 * Load the targets, refusing any that the caller cannot see.
 *
 * Both launch and rollback need this: a snapshot stores raw server ids, so a
 * server that has since moved to another customer must not be reachable by
 * replaying an old run.
 */
async function loadDeploymentServersInScope(
  serverIds: string[],
  session: SessionScope,
) {
  const scope = serverTeamWhere(session, "connect");
  const servers = await prisma.server.findMany({
    where: { id: { in: serverIds }, ...scope },
    select: {
      id: true,
      enabled: true,
      ...OPERATION_TARGET_SELECT,
    },
  });
  if (servers.length !== serverIds.length) {
    throw new ValidationError(
      apiCopy("apiCopy.one.or.more.target.servers.were.not.found.or.are.outside.your.te.8f5645a2"),
    );
  }
  return servers;
}

async function deploymentShellForServers(
  serverIds: string[],
  session: SessionScope,
): Promise<DeploymentShell> {
  const servers = await loadDeploymentServersInScope(serverIds, session);
  if (servers.some((server) => server.enabled === false || !operationTargetAvailability(server).available)) {
    throw new ValidationError(t("backend.deployment.targetUnavailable"));
  }
  const windows = servers.filter(server => server.operatingSystem === "WINDOWS").length;
  return windows === 0 ? "posix" : windows === servers.length ? "cmd" : "mixed";
}

/** How a multi-server deployment is rolled out. Meaningless (and ignored) for a single target. */
export type DeploymentRolloutOptions = {
  /** Run on the first selected server alone, and continue only if it succeeds. */
  canaryFirst?: boolean;
  maxConcurrency?: number;
  /** Stop dispatching to the remaining servers once one fails. */
  stopOnFailure?: boolean;
};

/**
 * The launcher's own approval of what it launches. Honoured only for an account that may approve its own command
 * requests (the same rule the approvals page applies); everyone else's deployment still waits for a reviewer.
 */
export type DeploymentApprovalOptions = {
  autoApprove?: boolean;
  /** Required with `autoApprove` when the command is critical-risk or denylisted. */
  acknowledgeRisk?: boolean;
};

type DeploymentOrigin = "DEPLOYMENT" | "DEPLOYMENT_ROLLBACK";

function rolloutFor(serverIds: string[], rollout?: DeploymentRolloutOptions) {
  // One target has nothing to stage: no canary to go first, no one else to stop for.
  if (!rollout || serverIds.length < 2) return {};
  return {
    ...(rollout.canaryFirst ? { canaryFirst: true } : {}),
    ...(rollout.maxConcurrency !== undefined ? { maxConcurrency: clampRolloutConcurrency(rollout.maxConcurrency) } : {}),
    ...(rollout.stopOnFailure ? { stopOnFailure: true } : {}),
  };
}

/**
 * What the approval policy says about one deployment command on its targets, and what this caller may do about it.
 * The same resolution createCommandRequest makes (scoped policies, risk on the targets' operating systems), read
 * ahead of time so the launcher can show it and so a self-approval is granted on the same facts.
 */
async function assessDeploymentCommand(command: string, serverIds: string[], session: SessionScope, origin: DeploymentOrigin) {
  const servers = await prisma.server.findMany({
    where: { id: { in: serverIds }, ...serverTeamWhere(session, "connect") },
    select: { id: true, teamId: true, policyTags: true, operatingSystem: true },
  });
  const systems = servers.map((server) => server.operatingSystem);
  const assessment = classifyCommandRiskForTargets(command, systems);
  const resolution = await getScopedApprovalPolicies({
    targets: servers.map((server) => ({
      serverId: server.id,
      teamId: server.teamId ?? null,
      policyTags: Array.isArray(server.policyTags) ? server.policyTags : [],
    })),
    fresh: true,
  });
  const submitterMayExecute = sessionHasPermission(session, "command:execute");
  const decision = decideCommandApproval({
    policies: resolution.policies,
    origin,
    riskLevel: assessment.level,
    denylisted: assessment.denylisted,
    submitterMayExecute,
    requestedReview: false,
  });
  // The approvals page lets an account approve its own request only under this rule; launching is no way around it.
  const canSelfApprove = submitterMayExecute
    && sessionHasPermission(session, "command:approve")
    && maySelfReviewCommands(session, resolution.policies.commandSelfReview);
  return {
    assessment,
    decision,
    resolution,
    canSelfApprove,
    requiresRiskAck: commandRiskAckKind({ riskLevel: assessment.level, command }, systems) !== null,
  };
}

/**
 * Whether this account could approve its own deployments at all (platform policy; the targets may still be under a
 * stricter rule, which the launch itself checks). The page uses it to offer "approve and run now".
 */
export async function canSelfApproveDeployments(session: SessionScope): Promise<boolean> {
  if (!sessionHasPermission(session, "command:execute") || !sessionHasPermission(session, "command:approve")) return false;
  const policies = await getApprovalPolicySettings();
  return maySelfReviewCommands(session, policies.commandSelfReview);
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
  const shell = await deploymentShellForServers(normalized.serverIds, session);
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

const templateOrder = [{ isBuiltin: "desc" }, { name: "asc" }, { id: "asc" }] satisfies Prisma.CommandTemplateOrderByWithRelationInput[];
const templatePageSize = 200;

export async function listDeploymentTemplates(session: SessionScope) {
  await seedBuiltinTemplates();
  const where = commandTemplateScopeWhere(session);
  return prisma.commandTemplate.findMany({ where, orderBy: templateOrder, take: templatePageSize });
}

/** The first and subsequent launch-picker pages use the same scope, body policy and localized labels. */
export async function listDeploymentTemplatePage(session: SessionScope, translate: (key: string) => string, after?: string) {
  await seedBuiltinTemplates();
  const where = commandTemplateScopeWhere(session);
  if (after && !await prisma.commandTemplate.findFirst({ where: { ...where, id: after }, select: { id: true } })) {
    throw new ValidationError(apiCopy("apiCopy.alertIncident.invalidCursor"));
  }
  const rows = await prisma.commandTemplate.findMany({ where, orderBy: templateOrder, take: templatePageSize + 1,
    ...(after && { cursor: { id: after }, skip: 1 }),
    select: { id: true, name: true, description: true, isBuiltin: true, createdById: true, command: true, variables: true },
  });
  const canRead = sessionHasPermission(session, "command:read");
  const templates = rows.slice(0, templatePageSize).map(row => {
    const { id, name, description, variables } = localizeBuiltinTemplate(row, translate);
    return { id, name, description, variables, command: row.isBuiltin || (canRead && canReadTemplateBody(row, session)) ? row.command : "" };
  });
  return { templates, nextCursor: rows.length > templatePageSize ? templates[templatePageSize - 1]!.id : null };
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
  legacyKey?: string,
) {
  const normalized = normalizeDeploymentInput(input);
  const teamId = teamCreateData(session).teamId ?? null;
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const existing = idempotencyKey ? await prisma.deploymentRun.findFirst({
    where: { idempotencyKey: { in: legacyKey ? [idempotencyKey, legacyKey] : [idempotencyKey] }, teamId, ...deploymentRunTeamWhere(session) },
  }) : null;
  if (existing) {
    if (existing.createdBy !== normalized.requesterId || existing.templateId !== normalized.templateId ||
        !sameTargets(existing.serverIds, normalized.serverIds) || !isDeepStrictEqual(existing.variables, normalized.variables)) {
      throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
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
  const shell = await deploymentShellForServers(normalized.serverIds, session);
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
 * The self-approval to record with a deployment command, or nothing.
 *
 * Asked for and not allowed is refused outright (never quietly turned into "wait for approval"): the launcher
 * expected the deployment to start. Allowed means exactly what approving the same request on the approvals page
 * takes: command:approve, command:execute, the self-review rule in force for these targets, and for a
 * critical-risk or denylisted command the explicit acknowledgement. A command the policy lets run directly needs no
 * approval, so none is recorded for it.
 */
async function resolveDeploymentSelfApproval(
  input: { command: string; serverIds: string[] },
  session: SessionScope,
  approval: DeploymentApprovalOptions | undefined,
  origin: DeploymentOrigin,
) {
  if (!approval?.autoApprove) return undefined;
  const { decision, canSelfApprove, requiresRiskAck } = await assessDeploymentCommand(input.command, input.serverIds, session, origin);
  if (!decision.requiresApproval) return undefined;
  if (!canSelfApprove) throw new ForbiddenError(t("backend.command.cannotSelfReview"));
  if (requiresRiskAck && approval.acknowledgeRisk !== true) throw new BusinessError(t("backend.command.riskAckRequired"));
  return { approverId: session.userId, decisionSource: "SELF_REVIEW" as const };
}

async function submitDeploymentCommand(
  input: Parameters<typeof createCommandRequest>[0],
  session?: SessionScope,
  recordCreation?: (tx: Prisma.TransactionClient, commandRequestId: string) => Promise<void>,
  approval?: DeploymentApprovalOptions,
  origin: DeploymentOrigin = "DEPLOYMENT",
) {
  const approveOnCreate = session ? await resolveDeploymentSelfApproval(input, session, approval, origin) : undefined;
  const internalOptions = session
    ? { submitterMayExecute: sessionHasPermission(session, "command:execute"), ...(approveOnCreate ? { approveOnCreate } : {}) }
    : undefined;
  const command = internalOptions || recordCreation
    ? await createCommandRequest(input, undefined, undefined, recordCreation, internalOptions)
    : await createCommandRequest(input);
  // The approval is the launcher's own decision: it is on the audit trail like one made on the approvals page.
  if (session && approveOnCreate && command.status !== "PENDING_APPROVAL" && "decisionSource" in command && command.decisionSource === "SELF_REVIEW") {
    await auditUserAction(session.userId, "command.approve", {
      commandRequestId: command.id, comment: null, selfApprovedOnCreate: true, origin,
    }, undefined, command.teamId ?? null);
  }
  if (command.initiatedByType !== "ASSISTANT" || command.requesterId !== input.requesterId ||
    command.teamId !== (input.teamId ?? null) || command.idempotencyKey !== input.idempotencyKey) {
    throw new ConflictError(t("backend.command.idempotencyKeyInUse"));
  }
  return command;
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

/**
 * Settle a run whose command creation or link was interrupted: link the
 * command carrying the run's key (the run takes its status), or, if none was
 * ever created, mark the run FAILED. Only unlinked runs are touched.
 */
type RecoveryRun = { id: string; teamId: string | null; createdBy: string | null; renderedCommand: string; idempotencyKey: string | null; serverIds: string[] };

function sameTargets(expected: string[], actual: string[]) {
  const wanted = new Set(expected);
  const found = new Set(actual);
  return wanted.size === found.size && [...wanted].every(id => found.has(id));
}

const recoveryCommandSelect = { id: true, status: true, targets: { select: { serverId: true } } } as const;

async function linkExistingDeploymentCommand(run: RecoveryRun) {
  const runId = run.id;
  const commandKey = deploymentCommandKey(runId, run.idempotencyKey);
  const command = run.createdBy ? await prisma.commandRequest.findUnique({
    where: { idempotencyKey: commandKey, teamId: run.teamId, initiatedByType: "ASSISTANT", requesterId: run.createdBy,
      command: run.renderedCommand, deploymentRuns: { none: { id: { not: runId } } }, deploymentRollbackRuns: { none: {} } },
    select: recoveryCommandSelect,
  }) : null;
  if (command && sameTargets(run.serverIds, command.targets.map(target => target.serverId))) {
    const resolved = resolveDeploymentRunStatus({
      id: runId,
      status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING",
      commandRequest: { status: command.status },
    });
    await prisma.deploymentRun.updateMany({
      where: { id: runId, teamId: run.teamId, commandRequestId: null },
      data: {
        commandRequestId: command.id,
        status: resolved.status,
        errorMessage: resolved.errorMessage,
        completedAt: TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) ? new Date() : null,
      },
    });
    return "linked";
  }
  return command ? "collision" : "missing";
}

async function linkOrFailDeploymentRun(run: RecoveryRun, failureMessage: string) {
  const receipt = await linkExistingDeploymentCommand(run);
  if (receipt === "linked") return;
  const runId = run.id;
  const collision = receipt === "collision" || await prisma.commandRequest.count({ where: { idempotencyKey: deploymentCommandKey(runId, run.idempotencyKey) } }) > 0;
  const message = collision ? t("backend.command.idempotencyKeyInUse") : failureMessage;
  await prisma.deploymentRun.updateMany({
    where: { id: runId, teamId: run.teamId, commandRequestId: null },
    data: { status: "FAILED", errorMessage: message.slice(0, 2000), completedAt: new Date() },
  });
  if (collision) throw new ConflictError(message);
}

/** A run still unlinked after this long lost its creating request. */
const UNLINKED_RUN_GRACE_MS = 5 * 60_000;

async function healUnlinkedDeploymentRuns(runs: Array<RecoveryRun & { status: string; commandRequestId: string | null; createdAt: Date }>) {
  const stale = runs.filter((run) => !run.commandRequestId && run.status === "PENDING" && Date.now() - run.createdAt.getTime() > UNLINKED_RUN_GRACE_MS);
  for (const run of stale) {
    await linkOrFailDeploymentRun(
      run,
      "Deployment was interrupted before its command was created; nothing was executed.",
    ).catch(() => undefined);
  }
  return stale.length > 0;
}

type DeploymentRunWithCommand = {
  id: string;
  status: string;
  errorMessage?: string | null;
  completedAt?: Date | null;
  commandRequest?: { status: string } | null;
};

const DEPLOYMENT_RUN_INCLUDE = {
  template: true,
  creator: { select: { username: true, displayName: true } },
  commandRequest: { select: { status: true } },
  snapshot: true,
  rollbackAttempts: {
    orderBy: { createdAt: "desc" },
    take: 5,
    include: { commandRequest: { select: { status: true } } },
  },
} as const;

const TERMINAL_DEPLOYMENT_STATUSES = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REJECTED",
]);

function resolveDeploymentRunStatus(run: DeploymentRunWithCommand) {
  const commandStatus = run.commandRequest?.status;
  if (!commandStatus)
    return { status: run.status, errorMessage: run.errorMessage ?? null };

  if (commandStatus === "REJECTED") {
    return {
      status: "REJECTED",
      errorMessage: run.errorMessage ?? "Associated command request has been rejected; deployment will not execute.",
    };
  }
  if (commandStatus === "FAILED" || commandStatus === "CANCELLED") {
    return {
      status: commandStatus,
      errorMessage:
        run.errorMessage ??
        `Associated command request has ${commandStatus === "FAILED" ? "failed" : "been cancelled"}.`,
    };
  }
  if (["RUNNING", "COMPLETED", "APPROVED"].includes(commandStatus)) {
    return {
      status: commandStatus === "APPROVED" ? "RUNNING" : commandStatus,
      errorMessage: run.errorMessage ?? null,
    };
  }
  return { status: run.status, errorMessage: run.errorMessage ?? null };
}

async function persistResolvedDeploymentRunStatus<
  T extends DeploymentRunWithCommand,
>(run: T) {
  const resolved = resolveDeploymentRunStatus(run);
  const shouldPersist =
    run.commandRequest?.status &&
    TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) &&
    (run.status !== resolved.status ||
      (resolved.errorMessage && run.errorMessage !== resolved.errorMessage) ||
      !run.completedAt);

  if (!shouldPersist) return { ...run, ...resolved };

  const updated = await prisma.deploymentRun.update({
    where: { id: run.id },
    data: {
      status: resolved.status,
      errorMessage: resolved.errorMessage,
      completedAt: run.status === resolved.status ? run.completedAt ?? new Date() : new Date(),
    },
    include: DEPLOYMENT_RUN_INCLUDE,
  });
  publishOperationTasksUpdated({
    source: "deployment",
    teamId: updated.teamId ?? null,
    ownerUserId: updated.createdBy ?? null,
  });
  return { ...updated, ...resolveDeploymentRunStatus(updated) };
}

/** Previous releases could reattach a live command while keeping the failed attempt's timestamp. */
async function clearRecoveredCompletionTimes(runs: Array<DeploymentRunWithCommand & { rollbackAttempts?: RollbackRunWithCommand[] }>) {
  const activeCommands = ["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"] as const;
  const staleIds = (rows: DeploymentRunWithCommand[]) => rows.filter(row =>
    row.completedAt && !TERMINAL_DEPLOYMENT_STATUSES.has(row.status)
    && activeCommands.some(status => status === row.commandRequest?.status),
  ).map(row => row.id);
  const deployments = staleIds(runs);
  const rollbacks = staleIds(runs.flatMap(run => run.rollbackAttempts ?? []));
  if (!deployments.length && !rollbacks.length) return false;
  // A command can finish between the history read and this repair.
  const stillActive = { completedAt: { not: null }, status: { notIn: [...TERMINAL_DEPLOYMENT_STATUSES] },
    commandRequest: { is: { status: { in: [...activeCommands] } } } };
  if (deployments.length) await prisma.deploymentRun.updateMany({
    where: { id: { in: deployments }, ...stillActive }, data: { completedAt: null },
  });
  if (rollbacks.length) await prisma.deploymentRollbackRun.updateMany({
    where: { id: { in: rollbacks }, ...stillActive }, data: { completedAt: null },
  });
  return true;
}

export async function listDeploymentRuns(session: SessionScope,
  pagination?: { skip?: number; take?: number },) {
  const page = () => prisma.deploymentRun.findMany({
    where: deploymentRunTeamWhere(session),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(pagination?.skip ? { skip: pagination.skip } : {}),
    take: pagination?.take ?? 100,
    include: DEPLOYMENT_RUN_INCLUDE,
  });
  let runs = await page();
  // Runs whose command was created but never linked (or never created) are
  // settled here instead of showing "pending" forever.
  const repairedCompletion = await clearRecoveredCompletionTimes(runs);
  if (await healUnlinkedDeploymentRuns(runs) || repairedCompletion) runs = await page();
  await refreshDeploymentRollbackStatuses(runs.flatMap((run) => run.rollbackAttempts ?? []));
  const resolved = await Promise.all(
    runs.map((run) =>
      persistResolvedDeploymentRunStatus({
        ...run,
        rollbackAttempts: (run.rollbackAttempts ?? []).map((rollback) => ({
          ...rollback,
          ...resolveRollbackRunStatus(rollback),
        })),
      }),
    ),
  );
  return withVisibleDeploymentTargets(resolved, session);
}

type DeploymentTargetLists = {
  teamId: string | null;
  serverIds: string[];
  snapshot?: { serverIds: string[] } | null;
  rollbackAttempts?: Array<{ serverIds: string[] }>;
};

/**
 * A run, its snapshot and its rollback attempts keep the raw server ids frozen at launch. History lists only the
 * servers this viewer may read now (server:read and its server scope) that still belong to the run's customer: a
 * server since moved to another customer, or hidden from this user by a per-server grant, is left out of every list.
 * Without server:read none are listed. Done after the bookkeeping above, which compares the full lists.
 */
async function withVisibleDeploymentTargets<Run extends DeploymentTargetLists>(runs: Run[], session: SessionScope): Promise<Run[]> {
  const listed = (serverIds: string[] | null | undefined) => (Array.isArray(serverIds) ? serverIds : []);
  const ids = [...new Set(runs.flatMap((run) => [
    ...listed(run.serverIds),
    ...listed(run.snapshot?.serverIds),
    ...(run.rollbackAttempts ?? []).flatMap((attempt) => listed(attempt.serverIds)),
  ]))];
  const readable = ids.length > 0 && sessionHasPermission(session, "server:read")
    ? await prisma.server.findMany({ where: { id: { in: ids }, AND: serverTeamWhere(session) }, select: { id: true, teamId: true } })
    : [];
  const teamOfServer = new Map(readable.map((server) => [server.id, server.teamId ?? null]));
  return runs.map((run) => {
    const visible = (serverIds: string[]) => (Array.isArray(serverIds)
      ? serverIds.filter((id) => teamOfServer.has(id) && teamOfServer.get(id) === (run.teamId ?? null))
      : serverIds);
    return {
      ...run,
      serverIds: visible(run.serverIds),
      ...(run.snapshot ? { snapshot: { ...run.snapshot, serverIds: visible(run.snapshot.serverIds) } } : {}),
      ...(run.rollbackAttempts ? { rollbackAttempts: run.rollbackAttempts.map((attempt) => ({ ...attempt, serverIds: visible(attempt.serverIds) })) } : {}),
    };
  });
}

type RollbackRunWithCommand = {
  id: string;
  status: string;
  errorMessage?: string | null;
  completedAt?: Date | null;
  commandRequest?: { status: string } | null;
};

function resolveRollbackRunStatus(run: RollbackRunWithCommand) {
  const commandStatus = run.commandRequest?.status;
  if (!commandStatus) return { status: run.status, errorMessage: run.errorMessage ?? null };
  if (commandStatus === "REJECTED") {
    return { status: "REJECTED", errorMessage: run.errorMessage ?? "Associated command request has been rejected; rollback will not execute." };
  }
  if (commandStatus === "FAILED" || commandStatus === "CANCELLED") {
    return {
      status: commandStatus,
      errorMessage: run.errorMessage ?? `Associated command request has ${commandStatus === "FAILED" ? "failed" : "been cancelled"}.`,
    };
  }
  if (["RUNNING", "COMPLETED", "APPROVED"].includes(commandStatus)) {
    return { status: commandStatus === "APPROVED" ? "RUNNING" : commandStatus, errorMessage: run.errorMessage ?? null };
  }
  return { status: run.status, errorMessage: run.errorMessage ?? null };
}

async function refreshDeploymentRollbackStatuses(runs: RollbackRunWithCommand[]) {
  await Promise.all(runs.map(async (run) => {
    const resolved = resolveRollbackRunStatus(run);
    const shouldPersist =
      run.commandRequest?.status &&
      TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) &&
      (run.status !== resolved.status || (resolved.errorMessage && run.errorMessage !== resolved.errorMessage) || !run.completedAt);
    if (!shouldPersist) return;
    await prisma.deploymentRollbackRun.update({
      where: { id: run.id },
      data: {
        status: resolved.status,
        errorMessage: resolved.errorMessage,
        completedAt: run.status === resolved.status ? run.completedAt ?? new Date() : new Date(),
      },
    });
  }));
}

const ACTIVE_ROLLBACK_STATUSES = new Set(["PENDING", "APPROVED", "RUNNING"]);

/**
 * Resolve a rollback whose command creation or link was interrupted. If a
 * command carries the rollback's key it is linked (and the rollback takes its
 * status); otherwise nothing was ever submitted and the rollback is retired as
 * FAILED. Callers must hold the per-source-run rollback lock.
 */
async function recoverUnlinkedRollback(rollback: { id: string; createdBy: string | null; rollbackCommand: string; serverIds: string[] }, teamId: string | null, failureMessage?: string) {
  const rollbackId = rollback.id;
  const where = { id: rollbackId, commandRequestId: null, sourceRun: { teamId } };
  const command = rollback.createdBy ? await prisma.commandRequest.findUnique({
    where: { idempotencyKey: rollbackCommandKey(rollbackId), teamId, initiatedByType: "ASSISTANT", requesterId: rollback.createdBy,
      command: rollback.rollbackCommand, deploymentRollbackRuns: { none: { id: { not: rollbackId } } }, deploymentRuns: { none: {} } },
    select: recoveryCommandSelect,
  }) : null;
  if (command && sameTargets(rollback.serverIds, command.targets.map(target => target.serverId))) {
    const resolved = resolveRollbackRunStatus({
      id: rollbackId,
      status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING",
      commandRequest: { status: command.status },
    });
    return prisma.deploymentRollbackRun.update({
      where,
      data: {
        commandRequestId: command.id,
        status: resolved.status,
        errorMessage: resolved.errorMessage,
        completedAt: TERMINAL_DEPLOYMENT_STATUSES.has(resolved.status) ? new Date() : null,
      },
      select: { id: true, status: true },
    });
  }
  const collision = command !== null || await prisma.commandRequest.count({ where: { idempotencyKey: rollbackCommandKey(rollbackId) } }) > 0;
  const message = collision ? t("backend.command.idempotencyKeyInUse")
    : (failureMessage ?? "Rollback was interrupted before its command was created; nothing was executed.");
  const retired = await prisma.deploymentRollbackRun.update({
    where,
    data: {
      status: "FAILED",
      errorMessage: message.slice(0, 2000),
      completedAt: new Date(),
    },
    select: { id: true, status: true },
  });
  if (collision) throw new ConflictError(message);
  return retired;
}

/**
 * A run can be rolled back once its command ran. Operation-task retention later
 * deletes old commands and the link is cleared (SetNull); a run that already
 * settled COMPLETED got that status only from its command, so it stays
 * rollbackable. A FAILED run without its command remains refused: that is also
 * how a run whose command was never created is settled.
 */
export function canRollbackSourceCommand(command: { status: string } | null, runStatus?: string | null) {
  if (command) return command.status === "COMPLETED" || command.status === "FAILED";
  return runStatus === "COMPLETED";
}

/**
 * The snapshot servers a rollback may run on: only those where the deployment can actually have run. A deployment
 * whose command failed partway (refused on one server before dispatch, a halted canary or rollout, a revoked grant)
 * never touched some of its targets, and rolling back there runs the undo of something that never happened, on a
 * server that may hold an unrelated installation. Per-target dispatch evidence decides (see targetMayHaveRun).
 * A run whose command retention has deleted is rollbackable only when it settled COMPLETED, and a completed command
 * completed on every target; operation-task retention keeps the command of a FAILED run, whose targets are the only
 * record of where it ran.
 */
async function rollbackTargetServerIds(
  sourceRun: { status: string; commandRequestId: string | null },
  snapshotServerIds: string[],
): Promise<string[]> {
  if (!sourceRun.commandRequestId) return sourceRun.status === "COMPLETED" ? snapshotServerIds : [];
  const targets = await prisma.commandTarget.findMany({
    where: { commandRequestId: sourceRun.commandRequestId },
    select: DISPATCH_EVIDENCE_SELECT,
  });
  const ran = new Set(targets.filter(targetMayHaveRun).map((target) => target.serverId));
  return snapshotServerIds.filter((serverId) => ran.has(serverId));
}

export async function createDeploymentRollbackRun(
  input: { sourceRunId: string; requesterId: string; reason?: string; approval?: DeploymentApprovalOptions },
  session: SessionScope,
) {
  const sourceRun = await getDeploymentRunForSession(input.sourceRunId, session, {
    snapshot: true,
    template: true,
  });
  if (!sourceRun) throw new NotFoundError(t("backend.deployment.deploymentRunNotFound"));
  if (!canRollbackSourceCommand(sourceRun.commandRequest, sourceRun.status)) {
    throw new ValidationError(t("backend.deployment.rollbackRequiresExecutedRun"));
  }
  const snapshot = sourceRun.snapshot;
  if (!snapshot) throw new NotFoundError(t("backend.deployment.thisDeploymentHasNoSnapshotAvailableForRollback"));
  if (!snapshot.rollbackCommand?.trim()) throw new ValidationError(t("backend.deployment.thisDeploymentSnapshotHasNoRollbackCommand"));
  // Only the servers the deployment can have run on; none at all means there is nothing to roll back.
  const rollbackServerIds = await rollbackTargetServerIds(
    { status: sourceRun.status, commandRequestId: sourceRun.commandRequestId ?? null },
    Array.isArray(snapshot.serverIds) ? snapshot.serverIds : [],
  );
  if (rollbackServerIds.length === 0) throw new ValidationError(t("backend.deployment.rollbackRequiresExecutedRun"));
  // The snapshot froze raw server ids at launch time. Re-check visibility (not
  // availability — a rollback is exactly what you run when a target is sick) so
  // a server that has since moved to another customer cannot be commanded through an old
  // run.
  await loadDeploymentServersInScope(rollbackServerIds, session);

  // Serialize concurrent rollback POSTs for the same source run.
  const releaseLock = await acquireAdvisoryLock("deployment-rollback", sourceRun.id);
  try {
    const activeRollbacks = await prisma.deploymentRollbackRun.findMany({
      where: {
        sourceRunId: sourceRun.id,
        status: { in: [...ACTIVE_ROLLBACK_STATUSES] },
      },
      select: { id: true, createdBy: true, rollbackCommand: true, serverIds: true, status: true, errorMessage: true, completedAt: true, commandRequestId: true, commandRequest: { select: { status: true } } },
      orderBy: { createdAt: "desc" },
    });
    // A rollback's own status only catches up with its command when the list
    // is read: a rollback whose command had finished still blocked a new one
    // until someone reloaded the page. Settle it from the command first.
    await refreshDeploymentRollbackStatuses(activeRollbacks.filter((active) => active.commandRequestId));
    for (const active of activeRollbacks) {
      // We hold the per-run lock, so no request is still creating this
      // rollback's command: an unlinked one was interrupted. Resolve it from
      // its command key instead of letting it block every future rollback.
      const status = active.commandRequestId ? resolveRollbackRunStatus(active).status : (await recoverUnlinkedRollback(active, sourceRun.teamId)).status;
      if (ACTIVE_ROLLBACK_STATUSES.has(status)) {
        throw new ConflictError(t("backend.deployment.aRollbackTaskIsAlreadyInProgressPlease"));
      }
    }

    const reason = input.reason?.trim() || `Rollback: ${snapshot.templateName}`;
    const rollbackTeamId = sourceRun.teamId ?? null;
    // Refused before the rollback is recorded (see the launch): a refusal is not a failed rollback attempt.
    await resolveDeploymentSelfApproval({ command: snapshot.rollbackCommand, serverIds: rollbackServerIds }, session, input.approval, "DEPLOYMENT_ROLLBACK");
    const rollback = await prisma.deploymentRollbackRun.create({
      data: {
        sourceRunId: sourceRun.id,
        snapshotId: snapshot.id,
        rollbackCommand: snapshot.rollbackCommand,
        serverIds: rollbackServerIds,
        reason,
        createdBy: input.requesterId,
        status: "PENDING",
      },
    });

    try {
      // Propagate parent DeploymentRun.teamId onto the CommandRequest (system path, no session).
      // The request is the rollback starter's; its text stays the deployment author's
      // (resolveCommandBodyOwners keeps it from a starter who may not read it).
      const command = await submitDeploymentCommand({
        title: commandRequestTitle("Rollback deployment: ", snapshot.templateName),
        command: snapshot.rollbackCommand,
        reason,
        submissionMode: "assistant",
        requesterId: input.requesterId,
        serverIds: rollbackServerIds,
        teamId: rollbackTeamId,
        // Stable link from the rollback to its command: recovery finds the
        // command by this key if the link below is never written.
        idempotencyKey: rollbackCommandKey(rollback.id),
        // An emergency rollback by someone who may approve their own requests starts at once.
      }, session, undefined, input.approval, "DEPLOYMENT_ROLLBACK");

      const saved = await prisma.deploymentRollbackRun.update({
        where: { id: rollback.id, commandRequestId: null, sourceRun: { teamId: rollbackTeamId } },
        data: {
          commandRequestId: command.id,
          status: command.status === "PENDING_APPROVAL" ? "PENDING" : "RUNNING",
        },
        include: { commandRequest: { select: { status: true } }, snapshot: true },
      });
      const [visible] = await withVisibleDeploymentTargets([{ ...saved, teamId: rollbackTeamId }], session);
      return { ...saved, serverIds: visible!.serverIds, snapshot: visible!.snapshot };
    } catch (error) {
      // The command may exist although this call failed (created, then the
      // link failed). Marking the rollback FAILED would then allow a second
      // rollback to run the same command again: link it if it exists, retire
      // it only if it was never created. If even that fails the row stays
      // PENDING and the next rollback request recovers it under the lock.
      const errMsg = error instanceof Error ? error.message : String(error);
      await recoverUnlinkedRollback(rollback, rollbackTeamId, errMsg).catch(recoveryError => {
        if (recoveryError instanceof ConflictError) throw recoveryError;
        // A transient bookkeeping failure can be recovered by the next request.
      });
      throw error;
    }
  } finally {
    await releaseLock();
  }
}
