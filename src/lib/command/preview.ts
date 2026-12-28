import type { CommandOrigin } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifiedBearerToken } from "@/lib/auth/bearer-token";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { decideCommandApproval, resolveEffectivePolicyForOrigin } from "./approval-policy";
import { getScopedApprovalPolicies } from "./approval-policy-settings";
import { assertCommandTargetServersInScope, resolveCommandTeamId, type CommandSessionScope } from "./request-submission";
import { classifyCommandRiskForTargets } from "./risk-classifier";
import { clampRolloutConcurrency } from "./schema";
import { commandRefusal } from "./windows-command-line";

export async function previewCommandSubmission(
  input: {
    command: string;
    serverIds?: string[];
    approvalRequired?: boolean;
    canaryFirst?: boolean;
    maxConcurrency?: number;
    stopOnFailure?: boolean;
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
  const token = verifiedBearerToken(session);
  const origin: CommandOrigin = token ? "API" : "USER_UI";
  const submitterMayExecute = sessionHasPermission(session, "command:execute");
  const facts = {
    policies,
    origin,
    riskLevel: assessment.level,
    denylisted: assessment.denylisted,
    submitterMayExecute,
    tokenApprovalMode: token?.approvalMode,
  };
  const directCheck = decideCommandApproval(facts);
  const decision = input.approvalRequired ? decideCommandApproval({ ...facts, requestedReview: true }) : directCheck;
  const platformPolicy = resolveEffectivePolicyForOrigin(resolution.platform, origin);
  const isGlobalAdmin = isGlobalTeamManager(session);
  const canManageUsers = sessionHasPermission(session, "user:manage");
  const strictestTargetIds = resolution.perTarget
    .filter((target) => target.command === policies.commandApprovalPolicy)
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
