import type { CommandHaltReason, CommandOrigin } from "@prisma/client";
import type { ApprovalPolicyMode, MaxAiAutomationMode } from "@/lib/settings/command-policy";
import { isRecord } from "@/lib/type-guards";

export type PolicyEvidenceRuleV1 = {
  id: string;
  version: number;
  scope: "customer" | "tag" | "customer_tag";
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

export type AuditChainConfigChangeSummary = {
  v: 1;
  path: string;
  protected: boolean;
  beforeSha256: string | null;
  afterSha256: string | null;
  backupId: string | null;
  status?: string | null;
};

export type AuditChainRollbackSummary = {
  v: 1;
  sourceActionId: string | null;
  backupId: string | null;
  restoredSha256: string | null;
  actionId?: string | null;
  requestedAt?: string | null;
};

export type AuditEvidenceChainDTO = {
  commandRequestId: string;
  commandRequest: {
    id: string;
    /** Empty when it repeats a command the viewer may not read (see titleHidden). */
    title: string;
    /** True when the title was withheld with the command body (always set by the service). */
    titleHidden?: boolean;
    command: string;
    commandHidden: boolean;
    reason: string | null;
    status: string;
    origin: CommandOrigin;
    riskLevel: string | null;
    riskReasons: string[];
    decisionSource: string | null;
    policyEvidence: PolicyEvidenceV1 | null;
    canaryFirst: boolean;
    maxConcurrency: number;
    stopOnFailure: boolean;
    haltReason: CommandHaltReason | null;
    haltedAt: string | null;
    requester: { id: string; username: string; displayName: string | null };
    createdAt: string;
    updatedAt: string;
  };
  aiOrigin: {
    actionId: string;
    conversationId: string;
    actionType: string;
    actionName: string;
    status: string;
    riskLevel: string;
    effectiveRisk: string | null;
    decisionSource: string | null;
    modeAtDecision: string | null;
    createdAt: string;
    approvedAt: string | null;
    executedAt: string | null;
    completedAt: string | null;
    rollbackOf: string | null;
    configChange: AuditChainConfigChangeSummary | null;
    rollback: AuditChainRollbackSummary | null;
    /** Strictly creator-only: false for non-creators, messages & params redacted. */
    conversationVisible: boolean;
    conversationTitle: string | null;
    messages: Array<{ id: string; role: string; content: string; createdAt: string }>;
    paramsSummary: Record<string, unknown> | null;
  } | null;
  approvals: {
    visible: boolean;
    count: number;
    items: Array<{
      id: string;
      approved: boolean;
      comment: string | null;
      createdAt: string;
      approver: { id: string; username: string; displayName: string | null };
    }>;
  };
  targets: {
    totalCount: number;
    hiddenTargetCount: number;
    items: Array<{
      id: string;
      dispatchOrder: number;
      status: string;
      skipReason: CommandHaltReason | null;
      executionChannel: string | null;
      fallbackReason: string | null;
      outcomeUnknown: boolean;
      exitCode: number | null;
      stdout: string | null;
      stderr: string | null;
      startedAt: string | null;
      finishedAt: string | null;
      server: { id: string; name: string; host: string; port: number };
    }>;
  };
  executionLogs: Array<{
    id: string;
    serverId: string | null;
    summary: string;
    createdAt: string;
  }>;
  auditLogs: Array<{
    id: string;
    action: string;
    severity: string;
    createdAt: string;
    actor: { id: string; username: string; displayName: string | null } | null;
    detail: Record<string, unknown>;
  }>;
  deployments: {
    runs: Array<{
      id: string;
      templateName: string | null;
      status: string;
      renderedCommand: string | null;
      createdAt: string;
    }>;
    rollbacks: Array<{
      id: string;
      sourceRunId: string;
      status: string;
      createdAt: string;
    }>;
  };
  tickets: Array<{
    id: string;
    ticketNo: string;
    title: string;
    status: string;
    priority: string;
    description?: string | null;
    createdAt: string;
  }>;
};

const CURATED_AUDIT_DETAIL_KEYS = [
  "commandRequestId",
  "status",
  "title",
  "targetCount",
  "completedCount",
  "totalCount",
  "skippedCount",
  "haltReason",
  "requiresApproval",
  "decisionSource",
  "submissionMode",
  "actionType",
  "sourceActionId",
  "rollbackActionId",
  "backupId",
  "phase",
] as const;

export function projectAuditDetail(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const key of CURATED_AUDIT_DETAIL_KEYS) {
    if (key in raw && raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  return out;
}
