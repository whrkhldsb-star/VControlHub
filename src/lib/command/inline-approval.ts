import type { ApprovalPolicyMode, SelfReviewPolicy } from "@/lib/settings/command-policy";
import { decideCommandApproval } from "./approval-policy";
import type { CommandRiskLevel } from "./risk-level";

type ReviewCapabilities = {
  isPlatformAdmin: boolean;
  canApprove: boolean;
  selfReviewPolicy: SelfReviewPolicy;
};

export type AiCommandCapabilities = ReviewCapabilities & {
  canExecute: boolean;
  aiCommandPolicy: ApprovalPolicyMode;
};

/** A platform administrator may decide their own requests. Other approvers need the platform's opt-in. */
export function maySelfReview(caps: ReviewCapabilities): boolean {
  return caps.isPlatformAdmin || (caps.selfReviewPolicy === "approvers" && caps.canApprove);
}

/** How a confirmed command may run immediately. A missing source means it waits for another approver. */
export function inlineCommandDecision(
  caps: AiCommandCapabilities,
  riskLevel: CommandRiskLevel,
  denylisted?: boolean,
): "REQUESTER_CONFIRMED" | "SELF_REVIEW" | undefined {
  const decision = decideCommandApproval({
    origin: "AI_CHAT",
    effectivePolicy: caps.aiCommandPolicy,
    submitterMayExecute: caps.canExecute,
    riskLevel,
    denylisted,
  });
  if (!decision.requiresApproval) return "REQUESTER_CONFIRMED";
  return caps.canExecute && maySelfReview(caps) ? "SELF_REVIEW" : undefined;
}
