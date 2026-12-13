import { overrideRelaxes, type OverrideField } from "@/lib/command/approval-policy";
import { type ApprovalPolicyMode, type ApprovalPolicySnapshot, type MaxAiAutomationMode } from "@/lib/settings/command-policy";
import type { TFn } from "@/lib/i18n/core";

export type Scope = "customer" | "tag" | "customer_tag";

export type ApprovalOverrideRow = {
  id: string;
  version: number;
  scopeKey: string;
  teamId: string | null;
  teamName: string | null;
  teamDeleted: boolean;
  serverTag: string | null;
  commandApprovalPolicy: ApprovalPolicyMode | null;
  aiCommandApprovalPolicy: ApprovalPolicyMode | null;
  deployApprovalPolicy: ApprovalPolicyMode | null;
  aiMaxAutomationMode: MaxAiAutomationMode | null;
  aiFullAutoAllowCritical: false | null;
  description: string | null;
  enabled: boolean;
  relaxes: OverrideField[];
};

export type ApprovalOverridesList = {
  overrides: ApprovalOverrideRow[];
  platform: ApprovalPolicySnapshot;
  customers: Array<{ id: string; name: string; deleted: boolean }>;
  knownPolicyTags: string[];
  canManageAiCeilings: boolean;
  limits?: { maxRules: number };
};

export type Draft = {
  id: string | null;
  version: number | null;
  scope: Scope;
  teamId: string;
  serverTag: string;
  commandApprovalPolicy: "" | ApprovalPolicyMode;
  aiCommandApprovalPolicy: "" | ApprovalPolicyMode;
  deployApprovalPolicy: "" | ApprovalPolicyMode;
  aiMaxAutomationMode: "" | MaxAiAutomationMode;
  aiFullAutoAllowCritical: "" | "false";
  description: string;
  enabled: boolean;
};

export const POLICY_MODES: ApprovalPolicyMode[] = ["always", "high_risk", "never"];
/** The assistant's tier a ceiling value is named after (the composer uses the same words). */
const CEILING_TIER: Record<MaxAiAutomationMode, "PLAN_ONLY" | "ASSISTED" | "AUTO" | "FULL_AUTO"> = {
  plan: "PLAN_ONLY",
  confirm: "ASSISTED",
  auto: "AUTO",
  full_auto: "FULL_AUTO",
};
export const STRICTNESS: Record<ApprovalPolicyMode, number> = { never: 0, high_risk: 1, always: 2 };
export const MAX_MODE_RANK: Record<MaxAiAutomationMode, number> = { plan: 0, confirm: 1, auto: 2, full_auto: 3 };

export const APPROVAL_FIELDS = [
  { field: "commandApprovalPolicy", labelKey: "settingsClient.field.command.approvalPolicy.label" },
  { field: "aiCommandApprovalPolicy", labelKey: "settingsClient.field.ai.commandApprovalPolicy.label" },
  { field: "deployApprovalPolicy", labelKey: "settingsClient.field.deploy.approvalPolicy.label" },
] as const;

export const EMPTY_DRAFT: Draft = {
  id: null,
  version: null,
  scope: "customer",
  teamId: "",
  serverTag: "",
  commandApprovalPolicy: "",
  aiCommandApprovalPolicy: "",
  deployApprovalPolicy: "",
  aiMaxAutomationMode: "",
  aiFullAutoAllowCritical: "",
  description: "",
  enabled: true,
};

/** The platform default of a field as it applies (an `inherit` AI / deploy policy means the command policy). */
export function concretePlatformValue(platform: ApprovalPolicySnapshot, field: (typeof APPROVAL_FIELDS)[number]["field"]): ApprovalPolicyMode {
  if (field === "commandApprovalPolicy") return platform.commandApprovalPolicy;
  const value = platform[field];
  return value === "inherit" ? platform.commandApprovalPolicy : value;
}

export function draftFromRow(row: ApprovalOverrideRow): Draft {
  return {
    id: row.id,
    version: row.version,
    scope: row.teamId && row.serverTag ? "customer_tag" : row.teamId ? "customer" : "tag",
    teamId: row.teamId ?? "",
    serverTag: row.serverTag ?? "",
    commandApprovalPolicy: row.commandApprovalPolicy ?? "",
    aiCommandApprovalPolicy: row.aiCommandApprovalPolicy ?? "",
    deployApprovalPolicy: row.deployApprovalPolicy ?? "",
    aiMaxAutomationMode: row.aiMaxAutomationMode ?? "",
    aiFullAutoAllowCritical: row.aiFullAutoAllowCritical === false ? "false" : "",
    description: row.description ?? "",
    enabled: row.enabled,
  };
}

export function draftBody(draft: Draft): {
  teamId: string | null;
  serverTag: string | null;
  commandApprovalPolicy: ApprovalPolicyMode | null;
  aiCommandApprovalPolicy: ApprovalPolicyMode | null;
  deployApprovalPolicy: ApprovalPolicyMode | null;
  aiMaxAutomationMode: MaxAiAutomationMode | null;
  aiFullAutoAllowCritical: false | null;
  description: string | null;
  enabled: boolean;
} {
  const usesTeam = draft.scope !== "tag";
  const usesTag = draft.scope !== "customer";
  return {
    teamId: usesTeam ? draft.teamId || null : null,
    serverTag: usesTag ? draft.serverTag.trim().toLowerCase() || null : null,
    commandApprovalPolicy: draft.commandApprovalPolicy || null,
    aiCommandApprovalPolicy: draft.aiCommandApprovalPolicy || null,
    deployApprovalPolicy: draft.deployApprovalPolicy || null,
    aiMaxAutomationMode: draft.aiMaxAutomationMode || null,
    aiFullAutoAllowCritical: draft.aiFullAutoAllowCritical === "false" ? false : null,
    description: draft.description.trim() || null,
    enabled: draft.enabled,
  };
}

/** Fields of a draft that relax the platform default (shown as a warning before saving). */
export function draftRelaxes(draft: Draft, platform: ApprovalPolicySnapshot): OverrideField[] {
  const body = draftBody(draft);
  return overrideRelaxes({ id: draft.id ?? "draft", version: draft.version ?? 1, ...body }, platform);
}

/** Whether the draft differs from what the form started with (a Cancel then asks first). */
export function draftChanged(draft: Draft, initial: Draft): boolean {
  return draft.scope !== initial.scope || JSON.stringify(draftBody(draft)) !== JSON.stringify(draftBody(initial));
}

export function approvalLabels(t: TFn) {
  const optionLabel = (value: string) => t(`settingsClient.option.approval.${value}`);
  // An AI ceiling reads as the assistant's tier: Manual / Auto / Full auto (a legacy plan ceiling: Manual, read-only).
  const ceilingLabel = (value: string) => {
    const tier = CEILING_TIER[value as MaxAiAutomationMode];
    return tier ? t(`aiPage.mode.${tier}.label`) : optionLabel(value);
  };
  return { optionLabel, ceilingLabel };
}
