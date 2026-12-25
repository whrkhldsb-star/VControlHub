/**
 * Smart AI ops — types.
 *
 * Built-in rules propose actions. In recommendation mode an operator
 * submits each one. Autonomous dispatch is restricted to the safe set,
 * independent of the provider's analysis.
 *
 * Source of truth is the `ai_ops_logs` Prisma table. Every scan / manual
 * trigger / recommendation follow-up writes one row with a status.
 */

export const AI_OPS_MODE_VALUES = ["recommendation", "autonomous"] as const;
export type AiOpsMode = (typeof AI_OPS_MODE_VALUES)[number];

export const AI_OPS_TRIGGER_VALUES = [
  "scheduled",
  "manual",
  "recommendation_followup",
] as const;
export type AiOpsTriggerType = (typeof AI_OPS_TRIGGER_VALUES)[number];

export const AI_OPS_STATUS_VALUES = [
  "ok",
  "warning",
  "error",
  "skipped",
  "running",
] as const;
export type AiOpsStatus = (typeof AI_OPS_STATUS_VALUES)[number];

export const AI_OPS_FINDING_SEVERITY_VALUES = [
  "info",
  "warning",
  "critical",
] as const;
export type AiOpsFindingSeverity =
  (typeof AI_OPS_FINDING_SEVERITY_VALUES)[number];

export interface AiOpsServerSample {
  serverId: string;
  name: string;
  sampledAt: string;
  value?: number;
}

/** A measured finding. Per-server samples stay local to the platform. */
export interface AiOpsFinding {
  id: string;
  severity: AiOpsFindingSeverity;
  title: string;
  body: string;
  /** Free-form hint at where the finding came from (e.g. "alert.rules:high-cpu"). */
  source?: string;
  /** Free-form pointer to a resource (e.g. "server:abc", "share:xyz"). */
  resourceRef?: string;
  count?: number | string;
  samples?: AiOpsServerSample[];
}

/** Persisted dispatch scope and optional receipt data. */
export interface AiOpsActionScope {
  jobStatus?: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | null;
  jobId?: string;
  cleanup?: { cutoff: string; ids: string[] };
  leaseId?: string;
  approvalNeedsReview?: boolean;
}
export interface AiOpsRecommendedAction extends AiOpsActionScope {
  id: string;
  action: string;
  risk: "low" | "medium" | "high";
  requiresApproval: boolean;
  reason?: string;
  // compat(remove by 2027-06-30): scans before 2026-12-22 asked a person to approve some recommendations first;
  // their receipt still names who approved them, and when.
  approved?: boolean;
  approvedBy?: string | null;
  approvedByName?: string;
  approvedAt?: string | null;
  /** Lease / terminal marker while or after executeRecommendation runs. */
  executedAt?: string;
  executed?: boolean;
  result?: string;
  errorMessage?: string;
}

/** Autonomous execution record (mode=autonomous) — already executed or attempted. */
export interface AiOpsExecutedAction extends AiOpsActionScope {
  id: string;
  action: string;
  risk: "low" | "medium" | "high";
  executed: boolean;
  executedAt?: string;
  result?: string;
  errorMessage?: string;
}

/** Shape of the log row as exposed to UI / API callers. */
export interface AiOpsLogRecord {
  id: string;
  triggerType: AiOpsTriggerType;
  mode: AiOpsMode;
  status: AiOpsStatus;
  findings: AiOpsFinding[];
  actions: AiOpsRecommendedAction[] | AiOpsExecutedAction[];
  notes: string | null;
  errorMessage: string | null;
  providerId: string | null;
  providerAnalysis?: string | null;
  providerHealth?: import("./provider-health").AiOpsProviderHealth | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  triggeredById: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Job type for the durable scan worker. */
export const AI_OPS_SCAN_JOB_TYPE = "ai.ops.scan";

/** Safe action set — these can run autonomously without explicit approval. */
export const AI_OPS_SAFE_AUTONOMOUS_ACTIONS = [
  "alert.evaluate",
  "cache.purge:stale",
] as const;

/** Default scan schedule (24h format, local time). 02:00 is the chosen quiet hour. */
export const AI_OPS_DEFAULT_SCHEDULE_HOUR = 2;

/** Keep the newest N AI ops logs when pruning (scan worker + cache.purge:stale). */
export const AI_OPS_LOG_RETENTION_KEEP = 200;

/** A submission that has not settled within this time may be claimed again (its run was interrupted). */
export const AI_OPS_ACTION_LEASE_MS = 10 * 60 * 1000;

