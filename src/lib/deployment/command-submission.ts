import type { Prisma } from "@prisma/client";
import { auditUserAction } from "@/lib/auth/audit-log";
import { verifiedBearerToken } from "@/lib/auth/bearer-token";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { decideCommandApproval } from "@/lib/command/approval-policy";
import { getApprovalPolicySettings, getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { maySelfReviewCommands } from "@/lib/command/review-scope";
import { commandRiskAckKind } from "@/lib/command/risk-ack";
import { classifyCommandRiskForTargets } from "@/lib/command/risk-classifier";
import { createCommandRequest } from "@/lib/command/service";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import type { SessionScope } from "./run-scope";

/**
 * The launcher's own approval of what it launches. Honoured only for an account that may approve its own command
 * requests (the same rule the approvals page applies); everyone else's deployment still waits for a reviewer.
 */
export type DeploymentApprovalOptions = {
  autoApprove?: boolean;
  reviewed?: { endpoints: Map<string, string>; requiresApproval: boolean };
  /** Required with `autoApprove` when the command is critical-risk or denylisted. */
  acknowledgeRisk?: boolean;
};

type DeploymentOrigin = "DEPLOYMENT" | "DEPLOYMENT_ROLLBACK";

/**
 * What the approval policy says about one deployment command on its targets, and what this caller may do about it.
 * The same resolution createCommandRequest makes (scoped policies, risk on the targets' operating systems), read
 * ahead of time so the launcher can show it and so a self-approval is granted on the same facts.
 */
export async function assessDeploymentCommand(command: string, serverIds: string[], session: SessionScope, origin: DeploymentOrigin) {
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
    tokenApprovalMode: verifiedBearerToken(session)?.approvalMode,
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

/**
 * The self-approval to record with a deployment command, or nothing.
 *
 * Asked for and not allowed is refused outright (never quietly turned into "wait for approval"): the launcher
 * expected the deployment to start. Allowed means exactly what approving the same request on the approvals page
 * takes: command:approve, command:execute, the self-review rule in force for these targets, and for a
 * critical-risk or denylisted command the explicit acknowledgement. A command the policy lets run directly needs no
 * approval, so none is recorded for it.
 */
export async function resolveDeploymentSelfApproval(
  input: { command: string; serverIds: string[] },
  session: SessionScope,
  approval: DeploymentApprovalOptions | undefined,
  origin: DeploymentOrigin,
) {
  if (!approval?.autoApprove) return undefined;
  const { decision, canSelfApprove, requiresRiskAck } = await assessDeploymentCommand(input.command, input.serverIds, session, origin);
  if (!decision.requiresApproval) return undefined;
  if (!canSelfApprove) throw new ForbiddenError(t("backend.command.cannotSelfReview"));
  if (requiresRiskAck && approval.acknowledgeRisk !== true) throw new BusinessError(t("backend.command.riskAckRequired"), { requiresRiskAck: true });
  return { approverId: session.userId, decisionSource: "SELF_REVIEW" as const };
}

export async function submitDeploymentCommand(
  input: Parameters<typeof createCommandRequest>[0],
  session?: SessionScope,
  recordCreation?: (tx: Prisma.TransactionClient, commandRequestId: string) => Promise<void>,
  approval?: DeploymentApprovalOptions,
  origin: DeploymentOrigin = "DEPLOYMENT",
) {
  const approveOnCreate = session ? await resolveDeploymentSelfApproval(input, session, approval, origin) : undefined;
  // The queue needs the original verified session to apply the token's policy and record its identity.
  const tokenSession = session && verifiedBearerToken(session) ? session : undefined;
  const command = await createCommandRequest(input, tokenSession, undefined, recordCreation, {
    ...(approval?.reviewed && {
      reviewedEndpoints: approval.reviewed.endpoints,
      expectedPending: approval.reviewed.requiresApproval && !approveOnCreate,
      recordEndpointReceipts: true,
    }),
    origin, ...(session && { submitterMayExecute: sessionHasPermission(session, "command:execute") }), ...(approveOnCreate && { approveOnCreate }),
  });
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
