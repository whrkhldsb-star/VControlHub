/**
 * Pure AI execution mode & auto-execution decision rules.
 *
 * Hierarchy: PLAN_ONLY (0) < ASSISTED (1) < AUTO (2) < FULL_AUTO (3).
 *
 * Effective mode is ALWAYS bounded by the lowest of:
 * 1. Conversation's requested mode
 * 2. Platform ceiling (`ai.maxAutomationMode`)
 * 3. User's live RBAC permissions (`ai:action:auto` + `command:execute`, or
 *    `ai:action:full-auto` + `command:execute`)
 * 4. API bearer token cap (`ASSISTED` max)
 * 5. Expiry (`automationModeExpiresAt` elapsed, or missing or invalid in Full auto -> falls back to `ASSISTED`)
 * 6. Target policy ceiling: the strictest `aiMaxAutomationMode` of the layered (customer / tag /
 *    customer+tag) overrides of every target an action names, and `aiFullAutoAllowCritical` ANDed across them.
 */
import type { AiAutomationMode } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { Permission, RoleKey } from "@/lib/auth/rbac";
import type { ApprovalPolicySnapshot, MaxAiAutomationMode } from "@/lib/settings/command-policy";
import { isHighOrCriticalRisk, type CommandRiskLevel } from "@/lib/command/risk-classifier";
import type { HostedActionType } from "./hosted-tools";
import { MAX_AUTO_MULTI_TARGETS, maxMutatingStepsForMode } from "./execution-mode-limits";

// The budgets live in a module the page can import too (no authorization or risk classifier behind it).
export {
  DEFAULT_FULL_AUTO_TTL_MINUTES,
  MAX_AUTO_MULTI_TARGETS,
  MAX_FULL_AUTO_TTL_MINUTES,
  MAX_MUTATING_STEPS_ANY_MODE,
  MAX_MUTATING_STEPS_FULL_AUTO,
  MAX_MUTATING_STEPS_PER_TURN,
  maxMutatingStepsForMode,
  maxToolRoundsForMode,
} from "./execution-mode-limits";

/** Well below the 90-minute chat-generation lock expiry. */
export const MAX_INLINE_TURN_WAIT_BUDGET_MS = 10 * 60_000;

export const MODE_RANK: Record<AiAutomationMode, number> = {
  PLAN_ONLY: 0,
  ASSISTED: 1,
  AUTO: 2,
  FULL_AUTO: 3,
};

/** With no pins, any otherwise permitted target is in scope. The first pin therefore narrows a grant. */
export function widensAutomationScope(previous: readonly string[], next: readonly string[]): boolean {
  return previous.length > 0 && (next.length === 0 || next.some((id) => !previous.includes(id)));
}

const RANK_TO_MODE: Record<number, AiAutomationMode> = {
  0: "PLAN_ONLY",
  1: "ASSISTED",
  2: "AUTO",
  3: "FULL_AUTO",
};

export function mapSettingCeilingToMode(ceiling: MaxAiAutomationMode): AiAutomationMode {
  switch (ceiling) {
    case "plan":
      return "PLAN_ONLY";
    case "confirm":
      return "ASSISTED";
    case "auto":
      return "AUTO";
    case "full_auto":
      return "FULL_AUTO";
    default:
      return "ASSISTED";
  }
}

export type ModeSession = {
  userId: string;
  roles: RoleKey[];
  permissions?: Permission[];
  currentTeamId?: string | null;
};

export type EffectiveModeDowngradeReason =
  | "platform_ceiling"
  | "missing_permission"
  | "api_token_cap"
  | "expired"
  | "stream_start_cap"
  | "target_policy_ceiling";

export type EffectiveAutomationModeResult = {
  effectiveMode: AiAutomationMode;
  requestedMode: AiAutomationMode;
  userCeiling: AiAutomationMode;
  platformCeiling: AiAutomationMode;
  downgraded: boolean;
  reasons: EffectiveModeDowngradeReason[];
};

export function userModeCeiling(session: ModeSession, viaToken = false): AiAutomationMode {
  if (viaToken) return "ASSISTED";
  const canExecute = sessionHasPermission(session, "command:execute");
  if (!canExecute) return "ASSISTED";
  if (sessionHasPermission(session, "ai:action:full-auto")) return "FULL_AUTO";
  if (sessionHasPermission(session, "ai:action:auto")) return "AUTO";
  return "ASSISTED";
}

/**
 * Cap a mode by the target policy ceiling: `policies` is the scoped (layered, strictest-wins across all
 * targets) snapshot of the servers an action names.
 */
export function applyTargetPolicyCeiling(
  mode: AiAutomationMode,
  policies: Pick<ApprovalPolicySnapshot, "aiMaxAutomationMode">,
): { mode: AiAutomationMode; capped: boolean } {
  const ceiling = mapSettingCeilingToMode(policies.aiMaxAutomationMode);
  if (MODE_RANK[mode] > MODE_RANK[ceiling]) return { mode: ceiling, capped: true };
  return { mode, capped: false };
}

export function resolveEffectiveAutomationMode(input: {
  requestedMode: AiAutomationMode;
  expiresAt?: Date | string | null;
  policies: ApprovalPolicySnapshot;
  session: ModeSession;
  viaToken?: boolean;
  now?: Date;
  streamStartMode?: AiAutomationMode;
  /** Scoped policies of the targets in question: their ceiling caps the mode (`target_policy_ceiling`). */
  targetPolicies?: Pick<ApprovalPolicySnapshot, "aiMaxAutomationMode">;
}): EffectiveAutomationModeResult {
  const now = input.now ?? new Date();
  const platformCeiling = mapSettingCeilingToMode(input.policies.aiMaxAutomationMode);
  const uCeiling = userModeCeiling(input.session, Boolean(input.viaToken));
  const reasons: EffectiveModeDowngradeReason[] = [];

  let rank = MODE_RANK[input.requestedMode] ?? MODE_RANK.ASSISTED;

  // Full auto is a window: without a valid end it has expired. No grant writes such a row; direct SQL or a restored dump can.
  if (input.requestedMode === "FULL_AUTO") {
    const exp = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt ?? Number.NaN);
    if (Number.isNaN(exp.getTime()) || exp.getTime() <= now.getTime()) {
      rank = Math.min(rank, MODE_RANK.ASSISTED);
      reasons.push("expired");
    }
  }

  if (input.viaToken && rank > MODE_RANK.ASSISTED) {
    rank = MODE_RANK.ASSISTED;
    reasons.push("api_token_cap");
  }

  if (rank > MODE_RANK[platformCeiling]) {
    rank = MODE_RANK[platformCeiling];
    reasons.push("platform_ceiling");
  }

  if (rank > MODE_RANK[uCeiling]) {
    rank = MODE_RANK[uCeiling];
    reasons.push("missing_permission");
  }

  if (input.streamStartMode && rank > MODE_RANK[input.streamStartMode]) {
    rank = MODE_RANK[input.streamStartMode];
    reasons.push("stream_start_cap");
  }

  if (input.targetPolicies) {
    const capped = applyTargetPolicyCeiling(RANK_TO_MODE[rank] ?? "ASSISTED", input.targetPolicies);
    if (capped.capped) {
      rank = MODE_RANK[capped.mode];
      reasons.push("target_policy_ceiling");
    }
  }

  const effectiveMode = RANK_TO_MODE[rank] ?? "ASSISTED";
  return {
    effectiveMode,
    requestedMode: input.requestedMode,
    userCeiling: uCeiling,
    platformCeiling,
    downgraded: effectiveMode !== input.requestedMode,
    reasons,
  };
}

/** Lasting automation tools always show an explicit confirmation card regardless of mode. */
export const ALWAYS_CONFIRM_ACTION_TYPES = new Set<HostedActionType>([
  "create_automation_task",
  "manage_cron",
  "run_playbook",
]);

/** Server-mutating tools eligible for AUTO / FULL_AUTO inline execution via CommandRequest. */
export const INLINE_MUTATING_ACTION_TYPES = new Set<HostedActionType>([
  "execute_command",
  "restart_service",
  "modify_config",
  "deploy_docker",
]);

/** Every reason `decideAiAutoExecution` gives for not running a change by itself. */
export const AUTO_DECLINE_REASONS = [
  "mode_requires_confirm",
  "target_policy_ceiling",
  "no_execute_permission",
  "lasting_automation_always_confirms",
  "not_inline_mutating_tool",
  "explicit_ack_required",
  "turn_mutation_cap_reached",
  "denylisted_command",
  "policy_always",
  "target_outside_pinned_servers",
  "full_auto_requires_customer_or_pins",
  "auto_multi_target_cap",
  "auto_multi_target_requires_canary",
  "full_auto_multi_target_requires_canary",
  "risk_requires_confirm_in_auto",
  "critical_requires_confirm",
] as const;
export type AutoDeclineReason = (typeof AUTO_DECLINE_REASONS)[number];
/** What a card says when the conversation asked for Auto / Full auto but a ceiling holds the stream in Confirm. */
export type CardAutoDeclineReason = Exclude<AutoDeclineReason, "mode_requires_confirm"> | "mode_capped";

export type AutoExecutionDecision =
  | { autoRun: true; decisionSource: "AI_MODE_AUTO" | "AI_MODE_FULL_AUTO" }
  | { autoRun: false; reason: AutoDeclineReason };

/**
 * Why a confirmation card is shown in a conversation that asked for Auto / Full auto: the decision's own reason,
 * or `mode_capped` when the mode in effect was lowered to Confirm before any action was looked at (platform
 * ceiling, a missing permission, an ended Full auto window, the pinned servers' policy). Null when the
 * conversation simply is in Confirm (or Plan) mode: there is nothing to explain.
 */
export function autoDeclineReasonForCard(input: {
  decision: AutoExecutionDecision;
  effectiveMode: AiAutomationMode;
  requestedMode: AiAutomationMode;
}): CardAutoDeclineReason | null {
  if (input.decision.autoRun) return null;
  if (input.decision.reason !== "mode_requires_confirm") return input.decision.reason;
  const asked = input.requestedMode === "AUTO" || input.requestedMode === "FULL_AUTO";
  return asked && input.effectiveMode === "ASSISTED" ? "mode_capped" : null;
}

/**
 * Decide whether a single mutating tool call may auto-run inline during the
 * chat stream, or must pause and show an inline confirmation card.
 *
 * `policies` must be the scoped policy of the action's targets: its `aiMaxAutomationMode` caps the mode
 * (`target_policy_ceiling`) and its `aiFullAutoAllowCritical` is already ANDed across every target.
 */
export function decideAiAutoExecution(input: {
  effectiveMode: AiAutomationMode;
  actionType: HostedActionType;
  effectiveRisk: CommandRiskLevel;
  denylisted: boolean;
  policies: ApprovalPolicySnapshot;
  submitterMayExecute: boolean;
  targetServerId: string | null;
  /** Every target of a multi-server command, in order (defaults to `[targetServerId]`). */
  targetServerIds?: readonly string[];
  /** The rollout of a multi-server command. */
  rollout?: { canaryFirst: boolean; stopOnFailure: boolean };
  /** A change that always needs a person's explicit acknowledgement (a protected config file). */
  requiresExplicitAck?: boolean;
  pinnedServerIds: readonly string[];
  hasSelectedCustomer: boolean;
  mutatingStepsThisTurn: number;
}): AutoExecutionDecision {
  if (input.effectiveMode !== "AUTO" && input.effectiveMode !== "FULL_AUTO") {
    return { autoRun: false, reason: "mode_requires_confirm" };
  }
  const ceiling = applyTargetPolicyCeiling(input.effectiveMode, input.policies);
  if (ceiling.mode !== "AUTO" && ceiling.mode !== "FULL_AUTO") {
    return { autoRun: false, reason: "target_policy_ceiling" };
  }
  const effectiveMode = ceiling.mode;
  if (!input.submitterMayExecute) {
    return { autoRun: false, reason: "no_execute_permission" };
  }
  if (ALWAYS_CONFIRM_ACTION_TYPES.has(input.actionType)) {
    return { autoRun: false, reason: "lasting_automation_always_confirms" };
  }
  if (!INLINE_MUTATING_ACTION_TYPES.has(input.actionType)) {
    return { autoRun: false, reason: "not_inline_mutating_tool" };
  }
  if (input.requiresExplicitAck) {
    return { autoRun: false, reason: "explicit_ack_required" };
  }
  // The budget of the mode in effect after the target ceiling: a Full auto turn capped to Auto spends Auto's.
  if (input.mutatingStepsThisTurn >= maxMutatingStepsForMode(effectiveMode)) {
    return { autoRun: false, reason: "turn_mutation_cap_reached" };
  }
  // Never auto-run denylisted catastrophic commands even in FULL_AUTO
  if (input.denylisted) {
    return { autoRun: false, reason: "denylisted_command" };
  }
  // Platform AI policy `always` overrides AUTO / FULL_AUTO completely
  const aiPolicy =
    input.policies.aiCommandApprovalPolicy === "inherit"
      ? input.policies.commandApprovalPolicy
      : input.policies.aiCommandApprovalPolicy;
  if (aiPolicy === "always") {
    return { autoRun: false, reason: "policy_always" };
  }
  const targets = input.targetServerIds && input.targetServerIds.length > 0
    ? input.targetServerIds
    : input.targetServerId ? [input.targetServerId] : [];
  // If pinned servers exist, every target must be in the pinned set (all or nothing).
  if (input.pinnedServerIds.length > 0 && (targets.length === 0 || targets.some((id) => !input.pinnedServerIds.includes(id)))) {
    return { autoRun: false, reason: "target_outside_pinned_servers" };
  }
  // FULL_AUTO with no active customer requires pinned servers so platform admin cannot span all customers blindly
  if (effectiveMode === "FULL_AUTO" && targets.length > 1 && !input.hasSelectedCustomer && input.pinnedServerIds.length === 0) {
    return { autoRun: false, reason: "full_auto_requires_customer_or_pins" };
  }
  if (targets.length > 1) {
    // A rollout the model left out is the staged default every multi-server run gets (normalizeHostedRollout: the
    // first server alone first, stop at the first failure); only an explicit opt-out is refused.
    const rollout = input.rollout ?? { canaryFirst: true, stopOnFailure: true };
    const canary = rollout.canaryFirst === true;
    const stop = rollout.stopOnFailure === true;
    if (effectiveMode === "AUTO") {
      if (targets.length > MAX_AUTO_MULTI_TARGETS) return { autoRun: false, reason: "auto_multi_target_cap" };
      if (!canary || !stop) return { autoRun: false, reason: "auto_multi_target_requires_canary" };
    } else if (!canary) {
      return { autoRun: false, reason: "full_auto_multi_target_requires_canary" };
    }
  }

  if (effectiveMode === "AUTO") {
    if (isHighOrCriticalRisk(input.effectiveRisk)) {
      return { autoRun: false, reason: "risk_requires_confirm_in_auto" };
    }
    return { autoRun: true, decisionSource: "AI_MODE_AUTO" };
  }

  // FULL_AUTO
  if (input.effectiveRisk === "critical" && !input.policies.aiFullAutoAllowCritical) {
    return { autoRun: false, reason: "critical_requires_confirm" };
  }
  return { autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" };
}
