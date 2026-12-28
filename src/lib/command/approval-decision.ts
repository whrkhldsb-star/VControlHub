import type { CommandOrigin } from "@prisma/client";
import type { ApprovalPolicyMode, ApprovalPolicySnapshot } from "@/lib/settings/command-policy";
import { isHighOrCriticalRisk, type CommandRiskLevel } from "./risk-level";

export const POLICY_STRICTNESS: Record<ApprovalPolicyMode, number> = { never: 0, high_risk: 1, always: 2 };

export function stricterPolicy(a: ApprovalPolicyMode, b: ApprovalPolicyMode): ApprovalPolicyMode {
  return POLICY_STRICTNESS[a] >= POLICY_STRICTNESS[b] ? a : b;
}

export type CommandDecisionSource =
  | "POLICY_DIRECT"
  | "REQUESTER_CONFIRMED"
  | "AI_MODE_AUTO"
  | "AI_MODE_FULL_AUTO"
  | "REVIEWER"
  | "SELF_REVIEW"
  | "STANDING_APPROVAL"
  | "PLAYBOOK_EXEMPT";

export function resolveEffectivePolicyForOrigin(
  policies: ApprovalPolicySnapshot,
  origin: CommandOrigin,
): ApprovalPolicyMode {
  switch (origin) {
    case "AI_CHAT":
    case "AI_AUTOMATION":
      return policies.aiCommandApprovalPolicy === "inherit"
        ? policies.commandApprovalPolicy
        : policies.aiCommandApprovalPolicy;
    case "DEPLOYMENT":
    case "DEPLOYMENT_ROLLBACK":
      return policies.deployApprovalPolicy === "inherit"
        ? policies.commandApprovalPolicy
        : policies.deployApprovalPolicy;
    case "USER_UI":
    case "API":
    case "SCHEDULED_TASK":
    case "PLAYBOOK":
    default:
      return policies.commandApprovalPolicy;
  }
}

export type ApprovalDecisionReason =
  | "playbook_exempt"
  | "no_execute_permission"
  | "requested"
  | "denylisted_command"
  | "policy_always"
  | "risk_acknowledgement"
  | "risk_high"
  | "policy_never"
  | "policy_low_risk";

export type CommandApprovalDecision = {
  requiresApproval: boolean;
  reason: ApprovalDecisionReason;
  effectivePolicy: ApprovalPolicyMode;
};

/** A chat card has only the policy resolved for its origin. The first matching rule supplies the recorded reason. */
export function decideCommandApproval(input: {
  riskLevel: CommandRiskLevel;
  denylisted?: boolean;
  submitterMayExecute: boolean;
  requestedReview?: boolean;
  /** The verified token may require more review than the target policy. */
  tokenApprovalMode?: ApprovalPolicyMode;
} & (
  | { origin: CommandOrigin; policies: ApprovalPolicySnapshot }
  | { origin: "AI_CHAT"; effectivePolicy: ApprovalPolicyMode }
)): CommandApprovalDecision {
  const targetPolicy = "policies" in input ? resolveEffectivePolicyForOrigin(input.policies, input.origin) : input.effectivePolicy;
  const effectivePolicy = input.tokenApprovalMode ? stricterPolicy(targetPolicy, input.tokenApprovalMode) : targetPolicy;

  if (input.origin === "PLAYBOOK") {
    return { requiresApproval: false, reason: "playbook_exempt", effectivePolicy };
  }
  if (!input.submitterMayExecute) {
    return { requiresApproval: true, reason: "no_execute_permission", effectivePolicy };
  }
  if (input.requestedReview === true) {
    return { requiresApproval: true, reason: "requested", effectivePolicy };
  }
  if (effectivePolicy === "always") {
    return { requiresApproval: true, reason: "policy_always", effectivePolicy };
  }
  if (targetPolicy === "never" && input.tokenApprovalMode === "high_risk" && isHighOrCriticalRisk(input.riskLevel)) {
    return { requiresApproval: true, reason: "risk_acknowledgement", effectivePolicy };
  }
  if (input.denylisted && effectivePolicy !== "never") {
    return { requiresApproval: true, reason: "denylisted_command", effectivePolicy };
  }
  if (effectivePolicy === "high_risk" && isHighOrCriticalRisk(input.riskLevel)) {
    return { requiresApproval: true, reason: "risk_high", effectivePolicy };
  }
  if (effectivePolicy === "never") {
    return { requiresApproval: false, reason: "policy_never", effectivePolicy };
  }
  return { requiresApproval: false, reason: "policy_low_risk", effectivePolicy };
}

export function isAiCommandOrigin(origin: CommandOrigin): boolean {
  return origin === "AI_CHAT" || origin === "AI_AUTOMATION";
}
