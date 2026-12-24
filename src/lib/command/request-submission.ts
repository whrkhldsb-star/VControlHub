import type { CommandOrigin, Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { RoleKey } from "@/lib/auth/rbac";
import { isGlobalTeamManager, serverTeamWhere, teamCreateDataForServers, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { isUnmanageable } from "@/lib/monitoring/manageability";
import { decideCommandApproval, resolveEffectivePolicyForOrigin, type CommandDecisionSource } from "./approval-policy";
import { getScopedApprovalPolicies } from "./approval-policy-settings";
import type { CommandReview } from "./reviewed-content";
import { classifyCommandRiskForTargets } from "./risk-classifier";
import { clampRolloutConcurrency } from "./schema";
import { OPERATION_TARGET_SELECT, operationTargetAvailability } from "./target-availability";
import { commandRefusal } from "./windows-command-line";

export const commandLogger = createLogger("command-requests");

/** Resolve availability here so credentials and metric rows stay out of the composer DTO. */
export async function listCommandTargetOptions(session: TeamSession) {
  if (!sessionHasPermission(session, "server:read")) return [];
  const rows = await prisma.server.findMany({
    where: { AND: [serverTeamWhere(session), serverTeamWhere(session, "connect")] },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, host: true, enabled: true, ...OPERATION_TARGET_SELECT },
  });
  return rows.map((row) => {
    const { available, reason } = operationTargetAvailability(row);
    return {
      id: row.id,
      name: row.name,
      host: row.host,
      operatingSystem: row.operatingSystem === "WINDOWS" ? "WINDOWS" as const : "LINUX" as const,
      available: row.enabled && available,
      reason: row.enabled ? reason : "disabled" as const,
    };
  });
}

/** Minimal session shape for multi-tenant command request scoping. */
export type CommandSessionScope = {
  userId: string;
  roles: RoleKey[];
  currentTeamId: string | null;
};

/**
 * Resolve teamId for a new CommandRequest.
 * - Explicit payload.teamId is only honoured for team:manage (admin).
 * - Otherwise the selected customer; an administrator who selected none files it under the target servers' customer.
 * - System callers without session keep payload.teamId or null.
 */
export async function resolveCommandTeamId(
  payloadTeamId: string | null | undefined,
  session: CommandSessionScope | null | undefined,
  serverIds: readonly string[],
): Promise<string | null> {
  if (session && sessionHasPermission(session, "team:manage") && payloadTeamId !== undefined) {
    return payloadTeamId;
  }
  if (session) {
    return (await teamCreateDataForServers(session, serverIds)).teamId ?? null;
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
export async function assertCommandTargetServersInScope(
  serverIds: string[],
  session?: CommandSessionScope | null,
  teamId?: string | null,
): Promise<Array<{ id: string; teamId: string | null; policyTags: string[]; operatingSystem: string; agentCapabilities: string[] }>> {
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
      name: true,
      enabled: true,
      teamId: true,
      policyTags: true,
      agentCapabilities: true,
      ...OPERATION_TARGET_SELECT,
    },
  });
  if (servers.length !== serverIds.length) {
    throw new ValidationError(t("backend.command.targetsOutOfScope"));
  }
  if (servers.some((server) => server.enabled === false)) {
    throw new ValidationError(t("backend.command.targetsDisabled"));
  }
  const unavailable = servers.filter((server) => !operationTargetAvailability(server).available);
  if (unavailable.length > 0) throw new ValidationError(unavailableTargetsSentence(unavailable));
  const byId = new Map(servers.map((server) => [server.id, server]));
  return serverIds.map((id) => {
    const server = byId.get(id)!;
    return {
      id: server.id,
      teamId: server.teamId ?? null,
      policyTags: Array.isArray(server.policyTags) ? server.policyTags : [],
      operatingSystem: typeof server.operatingSystem === "string" && server.operatingSystem ? server.operatingSystem : "LINUX",
      agentCapabilities: server.agentCapabilities,
    };
  });
}

/**
 * Why the targets cannot run a command. A single target is named with its own reason. An offline sample whose probe
 * did not fail was an SSH or collection failure, so that server is "not manageable" (`isUnmanageable`), as the node
 * status page and the offline alert call it: the host answers, the platform cannot log in.
 */
function unavailableTargetsSentence(servers: Array<Parameters<typeof operationTargetAvailability>[0] & { name: string }>) {
  const [server] = servers;
  if (!server || servers.length > 1) return t("backend.command.targetsUnavailable");
  const { reason } = operationTargetAvailability(server);
  const latest = server.metricSnapshots[0];
  const unmanageable = reason === "recently-offline" && latest !== undefined && isUnmanageable({ probeStatus: latest.probeStatus, errorKind: "ssh" });
  return t(`backend.command.targetUnavailable.${unmanageable ? "unmanageable" : reason}`, { server: server.name });
}

export function deriveCommandOrigin(input: {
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
  /**
   * An outside agent files it with a person's API token and cannot answer for that person: a command of high or critical
   * risk, which the website asks its user about, waits for a reviewer even where the policy would run it directly.
   */
  filedByAgent?: boolean;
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
  const serverIds = Array.from(new Set((input.serverIds ?? []).map((id) => id.trim()).filter(Boolean)));
  const teamId = await resolveCommandTeamId(undefined, session, serverIds);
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
    refusal: commandRefusal(input.command, targets),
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
