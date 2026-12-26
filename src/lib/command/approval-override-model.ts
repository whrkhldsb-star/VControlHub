import { z } from "zod";
import { refineApprovalOverride } from "./approval-override-refinement";
import {
  overrideRelaxes,
  POLICY_TAG_REGEX,
  type ApprovalPolicyOverrideRule,
  type OverrideField,
} from "./approval-policy";
import type {
  ApprovalPolicyMode,
  ApprovalPolicySnapshot,
  MaxAiAutomationMode,
} from "@/lib/settings/command-policy";

const nullablePolicyMode = z.enum(["always", "high_risk", "never"]).nullable().optional().default(null);
const nullableMaxMode = z.enum(["plan", "confirm", "auto", "full_auto"]).nullable().optional().default(null);
const nullableTagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(POLICY_TAG_REGEX, "Invalid policy tag format")
  .nullable()
  .optional()
  .default(null);

export const approvalPolicyOverrideBodySchema = z
  .object({
    teamId: z.string().trim().min(1).nullable().optional().default(null),
    serverTag: nullableTagSchema,
    commandApprovalPolicy: nullablePolicyMode,
    aiCommandApprovalPolicy: nullablePolicyMode,
    deployApprovalPolicy: nullablePolicyMode,
    aiMaxAutomationMode: nullableMaxMode,
    aiFullAutoAllowCritical: z.literal(false).nullable().optional().default(null),
    description: z.string().trim().max(200).nullable().optional().default(null),
    enabled: z.boolean().optional().default(true),
  })
  .superRefine(refineApprovalOverride);

export const approvalPolicyOverridePatchSchema = approvalPolicyOverrideBodySchema.safeExtend({
  expectedVersion: z.number().int().min(1),
});

export const approvalPolicyOverrideDeleteSchema = z.object({
  expectedVersion: z.number().int().min(1),
});

export const approvalPolicyOverrideResolveSchema = z.object({
  serverIds: z.array(z.string().trim().min(1)).min(1).max(100),
});

export type ApprovalPolicyOverrideBody = z.infer<typeof approvalPolicyOverrideBodySchema>;

export type ApprovalPolicyOverrideDTO = {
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
  createdById: string;
  updatedById: string | null;
  createdAt: string;
  updatedAt: string;
};

export function toRule(row: {
  id: string;
  version: number;
  teamId: string | null;
  serverTag: string | null;
  commandApprovalPolicy: string | null;
  aiCommandApprovalPolicy: string | null;
  deployApprovalPolicy: string | null;
  aiMaxAutomationMode: string | null;
  aiFullAutoAllowCritical: boolean | null;
  description: string | null;
}): ApprovalPolicyOverrideRule {
  return {
    id: row.id,
    version: row.version,
    teamId: row.teamId,
    serverTag: row.serverTag,
    commandApprovalPolicy: row.commandApprovalPolicy as ApprovalPolicyMode | null,
    aiCommandApprovalPolicy: row.aiCommandApprovalPolicy as ApprovalPolicyMode | null,
    deployApprovalPolicy: row.deployApprovalPolicy as ApprovalPolicyMode | null,
    aiMaxAutomationMode: row.aiMaxAutomationMode as MaxAiAutomationMode | null,
    aiFullAutoAllowCritical: row.aiFullAutoAllowCritical === false ? false : null,
    description: row.description,
  };
}

export function toDto(
  row: {
    id: string;
    version: number;
    scopeKey: string;
    teamId: string | null;
    serverTag: string | null;
    commandApprovalPolicy: string | null;
    aiCommandApprovalPolicy: string | null;
    deployApprovalPolicy: string | null;
    aiMaxAutomationMode: string | null;
    aiFullAutoAllowCritical: boolean | null;
    description: string | null;
    enabled: boolean;
    createdById: string;
    updatedById: string | null;
    createdAt: Date;
    updatedAt: Date;
  },
  platform: ApprovalPolicySnapshot,
  teamsById: Map<string, { name: string; deleted: boolean }>,
): ApprovalPolicyOverrideDTO {
  const team = row.teamId ? teamsById.get(row.teamId) : undefined;
  return {
    id: row.id,
    version: row.version,
    scopeKey: row.scopeKey,
    teamId: row.teamId,
    teamName: row.teamId ? (team?.name ?? null) : null,
    teamDeleted: row.teamId ? (team ? team.deleted : true) : false,
    serverTag: row.serverTag,
    commandApprovalPolicy: row.commandApprovalPolicy as ApprovalPolicyMode | null,
    aiCommandApprovalPolicy: row.aiCommandApprovalPolicy as ApprovalPolicyMode | null,
    deployApprovalPolicy: row.deployApprovalPolicy as ApprovalPolicyMode | null,
    aiMaxAutomationMode: row.aiMaxAutomationMode as MaxAiAutomationMode | null,
    aiFullAutoAllowCritical: row.aiFullAutoAllowCritical === false ? false : null,
    description: row.description,
    enabled: row.enabled,
    relaxes: overrideRelaxes(toRule(row), platform),
    createdById: row.createdById,
    updatedById: row.updatedById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function isTighteningRule(rule: ApprovalPolicyOverrideRule, platform: ApprovalPolicySnapshot): boolean {
  if (rule.aiMaxAutomationMode !== null || rule.aiFullAutoAllowCritical === false) return true;
  const relaxes = overrideRelaxes(rule, platform);
  const hasApprovalField =
    rule.commandApprovalPolicy !== null ||
    rule.aiCommandApprovalPolicy !== null ||
    rule.deployApprovalPolicy !== null;
  return hasApprovalField && relaxes.length === 0;
}
