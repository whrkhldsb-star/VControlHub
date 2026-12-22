import type { CommandOrigin } from "@prisma/client";

/** Shared by the settings form, stored defaults and the command policy engine. */
export type ApprovalPolicyMode = "always" | "high_risk" | "never";
export type ScopedApprovalPolicyMode = "inherit" | ApprovalPolicyMode;
export type SelfReviewPolicy = "platform_admins" | "approvers";
export type MaxAiAutomationMode = "plan" | "confirm" | "auto" | "full_auto";

export type ApprovalPolicySnapshot = {
  commandApprovalPolicy: ApprovalPolicyMode;
  aiCommandApprovalPolicy: ScopedApprovalPolicyMode;
  deployApprovalPolicy: ScopedApprovalPolicyMode;
  commandSelfReview: SelfReviewPolicy;
  aiMaxAutomationMode: MaxAiAutomationMode;
  aiFullAutoAllowCritical: boolean;
};

export const DEFAULT_APPROVAL_POLICIES = Object.freeze<ApprovalPolicySnapshot>({
  commandApprovalPolicy: "never",
  aiCommandApprovalPolicy: "high_risk",
  deployApprovalPolicy: "high_risk",
  commandSelfReview: "platform_admins",
  aiMaxAutomationMode: "full_auto",
  aiFullAutoAllowCritical: true,
});

/** Fail-closed values used whenever DB settings cannot be read or contain invalid data. */
export const FAIL_CLOSED_APPROVAL_POLICIES = Object.freeze<ApprovalPolicySnapshot>({
  commandApprovalPolicy: "always",
  aiCommandApprovalPolicy: "always",
  deployApprovalPolicy: "always",
  commandSelfReview: "platform_admins",
  aiMaxAutomationMode: "confirm",
  aiFullAutoAllowCritical: false,
});

export const APPROVAL_POLICY_SETTING_KEYS = Object.freeze([
  "command.approvalPolicy",
  "ai.commandApprovalPolicy",
  "deploy.approvalPolicy",
  "command.selfReview",
  "ai.maxAutomationMode",
  "ai.fullAutoAllowCritical",
] as const);

export type ApprovalPolicySettingKey = (typeof APPROVAL_POLICY_SETTING_KEYS)[number];

export function isApprovalPolicySettingKey(key: string): key is ApprovalPolicySettingKey {
  return (APPROVAL_POLICY_SETTING_KEYS as readonly string[]).includes(key);
}

export const MASK_OUTPUT_AT_REST_SETTING_KEY = "command.maskOutputAtRest";

/** Where an approval policy override applies. */
export type PolicyOverrideScope = "customer" | "tag" | "customer_tag";

/**
 * The approval-policy evidence a command request stores (`CommandRequest.policyEvidence`): written by the
 * command domain, rendered by the audit evidence chain.
 */
export type PolicyEvidenceRuleV1 = {
  id: string;
  version: number;
  scope: PolicyOverrideScope;
  scopeKey: string;
  teamId: string | null;
  serverTag: string | null;
};

export type PolicyEvidenceSnapshotFields = {
  command: ApprovalPolicyMode;
  ai: ApprovalPolicyMode;
  deploy: ApprovalPolicyMode;
  ceiling: MaxAiAutomationMode;
  allowCritical: boolean;
};

export type PolicyEvidenceV1 = {
  v: 1;
  degraded: boolean;
  overridden: boolean;
  origin: CommandOrigin;
  effectivePolicy: ApprovalPolicyMode;
  platform: PolicyEvidenceSnapshotFields;
  effective: PolicyEvidenceSnapshotFields;
  rules: PolicyEvidenceRuleV1[];
  /** Stored only when target count <= 20 to bound JSON column size. */
  perTarget?: Array<{ serverId: string; ruleIds: string[] }>;
};
