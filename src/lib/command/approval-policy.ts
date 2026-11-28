/**
 * Pure command approval policy & origin decision engine.
 *
 * Replaces the legacy actor-only `isProtectedByApproval` check across:
 * - POST /api/commands & POST /api/commands/preview
 * - createCommandRequest (single server choke point)
 * - AI chat inline confirm, AUTO, and FULL_AUTO
 * - Deployments & rollbacks
 * - Scheduled tasks & AI automations
 */
import type { CommandOrigin } from "@prisma/client";
import { isHighOrCriticalRisk, type CommandRiskLevel } from "./risk-classifier";
import type { PolicyEvidenceV1 } from "./policy-evidence";

export type ApprovalPolicyMode = "always" | "high_risk" | "never";
export type ScopedApprovalPolicyMode = "inherit" | ApprovalPolicyMode;
export type SelfReviewPolicy = "platform_admins" | "approvers";
export type MaxAiAutomationMode = "plan" | "confirm" | "auto" | "full_auto";

/** Single shared format for admin-only `Server.policyTags` and `ApprovalPolicyOverride.serverTag`. */
export const POLICY_TAG_REGEX = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
export const MAX_SERVER_POLICY_TAGS = 10;

export function normalizePolicyTag(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !POLICY_TAG_REGEX.test(normalized)) return null;
  return normalized;
}

export function normalizePolicyTags(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const tag = normalizePolicyTag(item);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_SERVER_POLICY_TAGS) break;
  }
  return out;
}

export type OverrideField =
  | "commandApprovalPolicy"
  | "aiCommandApprovalPolicy"
  | "deployApprovalPolicy"
  | "aiMaxAutomationMode"
  | "aiFullAutoAllowCritical";

export type PolicyOverrideScope = "customer" | "tag" | "customer_tag";

export type ApprovalPolicyOverrideRule = {
  id: string;
  version: number;
  teamId: string | null;
  serverTag: string | null;
  commandApprovalPolicy: ApprovalPolicyMode | null;
  aiCommandApprovalPolicy: ApprovalPolicyMode | null;
  deployApprovalPolicy: ApprovalPolicyMode | null;
  aiMaxAutomationMode: MaxAiAutomationMode | null;
  aiFullAutoAllowCritical: false | null;
  description?: string | null;
};

export type PolicyTarget = {
  serverId: string;
  teamId: string | null;
  policyTags: readonly string[];
};

export type ResolvedTargetPolicy = {
  serverId: string;
  command: ApprovalPolicyMode;
  ai: ApprovalPolicyMode;
  deploy: ApprovalPolicyMode;
  aiMaxAutomationMode: MaxAiAutomationMode;
  aiFullAutoAllowCritical: boolean;
  ruleIds: string[];
};

export type MatchedPolicyRule = {
  id: string;
  version: number;
  scope: PolicyOverrideScope;
  scopeKey: string;
  teamId: string | null;
  serverTag: string | null;
  fields: OverrideField[];
  serverIds: string[];
  description?: string | null;
};

export type ScopedPolicyResolution = {
  /** Drop-in for every existing `policies` consumer (ai/deploy concrete, commandSelfReview = platform). */
  policies: ApprovalPolicySnapshot;
  /** Alias for callers expecting `{ snapshot, evidence }` ergonomics. */
  snapshot: ApprovalPolicySnapshot;
  platform: ApprovalPolicySnapshot;
  overridden: boolean;
  degraded: boolean;
  matchedRules: MatchedPolicyRule[];
  perTarget: ResolvedTargetPolicy[];
};

export function buildApprovalOverrideScopeKey(
  teamId: string | null,
  serverTag: string | null,
): string {
  const cleanTeam = teamId?.trim() || null;
  const cleanTag = serverTag ? normalizePolicyTag(serverTag) : null;
  if (!cleanTeam && !cleanTag) {
    throw new Error("Approval policy override requires at least teamId or serverTag");
  }
  if (cleanTeam && cleanTag) return `team:${cleanTeam}|tag:${cleanTag}`;
  if (cleanTeam) return `team:${cleanTeam}`;
  return `tag:${cleanTag!}`;
}

export function classifyOverrideScope(
  teamId: string | null,
  serverTag: string | null,
): PolicyOverrideScope {
  if (teamId && serverTag) return "customer_tag";
  if (teamId) return "customer";
  return "tag";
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

export type ApprovalPolicySnapshot = {
  commandApprovalPolicy: ApprovalPolicyMode;
  aiCommandApprovalPolicy: ScopedApprovalPolicyMode;
  deployApprovalPolicy: ScopedApprovalPolicyMode;
  commandSelfReview: SelfReviewPolicy;
  aiMaxAutomationMode: MaxAiAutomationMode;
  aiFullAutoAllowCritical: boolean;
};

export const DEFAULT_APPROVAL_POLICIES: ApprovalPolicySnapshot = {
  commandApprovalPolicy: "never",
  aiCommandApprovalPolicy: "high_risk",
  deployApprovalPolicy: "always",
  commandSelfReview: "platform_admins",
  aiMaxAutomationMode: "full_auto",
  aiFullAutoAllowCritical: false,
};

/** Fail-closed values used whenever DB settings cannot be read or contain invalid data. */
export const FAIL_CLOSED_APPROVAL_POLICIES: ApprovalPolicySnapshot = {
  commandApprovalPolicy: "always",
  aiCommandApprovalPolicy: "always",
  deployApprovalPolicy: "always",
  commandSelfReview: "platform_admins",
  aiMaxAutomationMode: "confirm",
  aiFullAutoAllowCritical: false,
};

const POLICY_STRICTNESS: Record<ApprovalPolicyMode, number> = {
  never: 0,
  high_risk: 1,
  always: 2,
};

const AI_MAX_MODE_RANK: Record<MaxAiAutomationMode, number> = {
  plan: 0,
  confirm: 1,
  auto: 2,
  full_auto: 3,
};

export function stricterPolicy(a: ApprovalPolicyMode, b: ApprovalPolicyMode): ApprovalPolicyMode {
  return POLICY_STRICTNESS[a] >= POLICY_STRICTNESS[b] ? a : b;
}

export function stricterMaxAutomationMode(
  a: MaxAiAutomationMode,
  b: MaxAiAutomationMode,
): MaxAiAutomationMode {
  return AI_MAX_MODE_RANK[a] <= AI_MAX_MODE_RANK[b] ? a : b;
}

function concretePlatformPolicies(platform: ApprovalPolicySnapshot): {
  command: ApprovalPolicyMode;
  ai: ApprovalPolicyMode;
  deploy: ApprovalPolicyMode;
  aiMaxAutomationMode: MaxAiAutomationMode;
  aiFullAutoAllowCritical: boolean;
} {
  return {
    command: platform.commandApprovalPolicy,
    ai:
      platform.aiCommandApprovalPolicy === "inherit"
        ? platform.commandApprovalPolicy
        : platform.aiCommandApprovalPolicy,
    deploy:
      platform.deployApprovalPolicy === "inherit"
        ? platform.commandApprovalPolicy
        : platform.deployApprovalPolicy,
    aiMaxAutomationMode: platform.aiMaxAutomationMode,
    aiFullAutoAllowCritical: platform.aiFullAutoAllowCritical,
  };
}

function ruleDefinedFields(rule: ApprovalPolicyOverrideRule): OverrideField[] {
  const fields: OverrideField[] = [];
  if (rule.commandApprovalPolicy !== null) fields.push("commandApprovalPolicy");
  if (rule.aiCommandApprovalPolicy !== null) fields.push("aiCommandApprovalPolicy");
  if (rule.deployApprovalPolicy !== null) fields.push("deployApprovalPolicy");
  if (rule.aiMaxAutomationMode !== null) fields.push("aiMaxAutomationMode");
  if (rule.aiFullAutoAllowCritical === false) fields.push("aiFullAutoAllowCritical");
  return fields;
}

/**
 * Returns which approval fields in `rule` relax below the platform L0 baseline.
 * Used for UI warning badges and `WARNING`-severity audit entries.
 */
export function overrideRelaxes(
  rule: ApprovalPolicyOverrideRule,
  platform: ApprovalPolicySnapshot,
): OverrideField[] {
  const l0 = concretePlatformPolicies(platform);
  const relaxed: OverrideField[] = [];
  if (
    rule.commandApprovalPolicy !== null &&
    POLICY_STRICTNESS[rule.commandApprovalPolicy] < POLICY_STRICTNESS[l0.command]
  ) {
    relaxed.push("commandApprovalPolicy");
  }
  if (
    rule.aiCommandApprovalPolicy !== null &&
    POLICY_STRICTNESS[rule.aiCommandApprovalPolicy] < POLICY_STRICTNESS[l0.ai]
  ) {
    relaxed.push("aiCommandApprovalPolicy");
  }
  if (
    (rule.deployApprovalPolicy !== null &&
      POLICY_STRICTNESS[rule.deployApprovalPolicy] < POLICY_STRICTNESS[l0.deploy]) ||
    (rule.teamId !== null &&
      platform.deployApprovalPolicy === "inherit" &&
      rule.deployApprovalPolicy === null &&
      rule.commandApprovalPolicy !== null &&
      POLICY_STRICTNESS[rule.commandApprovalPolicy] < POLICY_STRICTNESS[l0.deploy])
  ) {
    relaxed.push("deployApprovalPolicy");
  }
  // aiMaxAutomationMode and aiFullAutoAllowCritical are strictly tighten-only.
  return relaxed;
}

function strictestInLayer(
  rules: readonly ApprovalPolicyOverrideRule[],
  field: "commandApprovalPolicy" | "aiCommandApprovalPolicy" | "deployApprovalPolicy",
): ApprovalPolicyMode | null {
  let result: ApprovalPolicyMode | null = null;
  for (const rule of rules) {
    const value = rule[field];
    if (value === null) continue;
    result = result === null ? value : stricterPolicy(result, value);
  }
  return result;
}

/**
 * Pure layered approval & AI ceiling resolver (R20 Item 1).
 *
 * Layer precedence per target T(teamId, policyTags):
 *   L3 (customer + tag) > L2 (global tag) > L1 (customer) > L0 (platform)
 *
 * - Approval fields (`command`, `ai`, `deploy`): first layer with a non-null
 *   value wins; multiple matching rules within the same layer take the
 *   strictest value. `inherit` on L0 `ai`/`deploy` resolves against T's
 *   resolved `command` policy before multi-target merging.
 * - `aiMaxAutomationMode`: minimum across L0 and every matching rule (tighten-only).
 * - `aiFullAutoAllowCritical`: logical AND across L0 and every matching rule (tighten-only).
 * - `commandSelfReview`: platform L0 only (SoD cannot be overridden).
 * - Across multiple targets: strictest approval mode, lowest ceiling, ANDed allow-critical.
 * - When `opts.degraded` is true (L0 failed closed), overrides may only tighten.
 */
export function resolveScopedApprovalPolicies(
  platform: ApprovalPolicySnapshot,
  rules: readonly ApprovalPolicyOverrideRule[],
  targets: readonly PolicyTarget[],
  opts?: { degraded?: boolean },
): ScopedPolicyResolution {
  const degraded = opts?.degraded === true;
  const l0 = concretePlatformPolicies(platform);
  const concreteL0Snapshot: ApprovalPolicySnapshot = {
    commandApprovalPolicy: l0.command,
    aiCommandApprovalPolicy: l0.ai,
    deployApprovalPolicy: l0.deploy,
    commandSelfReview: platform.commandSelfReview,
    aiMaxAutomationMode: l0.aiMaxAutomationMode,
    aiFullAutoAllowCritical: l0.aiFullAutoAllowCritical,
  };

  if (targets.length === 0) {
    return {
      policies: concreteL0Snapshot,
      snapshot: concreteL0Snapshot,
      platform,
      overridden: false,
      degraded,
      matchedRules: [],
      perTarget: [],
    };
  }

  const ruleServerMap = new Map<string, { rule: ApprovalPolicyOverrideRule; serverIds: Set<string> }>();
  const perTarget: ResolvedTargetPolicy[] = [];

  for (const target of targets) {
    const tagSet = new Set(
      target.policyTags
        .map((tag) => normalizePolicyTag(tag))
        .filter((tag): tag is string => Boolean(tag)),
    );
    const l1: ApprovalPolicyOverrideRule[] = [];
    const l2: ApprovalPolicyOverrideRule[] = [];
    const l3: ApprovalPolicyOverrideRule[] = [];

    for (const rule of rules) {
      const ruleTag = rule.serverTag ? normalizePolicyTag(rule.serverTag) : null;
      if (rule.teamId && ruleTag) {
        if (target.teamId && rule.teamId === target.teamId && tagSet.has(ruleTag)) {
          l3.push(rule);
        }
      } else if (!rule.teamId && ruleTag) {
        if (tagSet.has(ruleTag)) {
          l2.push(rule);
        }
      } else if (rule.teamId && !ruleTag) {
        if (target.teamId && rule.teamId === target.teamId) {
          l1.push(rule);
        }
      }
    }

    const matchingAll = [...l3, ...l2, ...l1];
    const matchingRuleIds: string[] = [];
    for (const rule of matchingAll) {
      matchingRuleIds.push(rule.id);
      let entry = ruleServerMap.get(rule.id);
      if (!entry) {
        entry = { rule, serverIds: new Set() };
        ruleServerMap.set(rule.id, entry);
      }
      entry.serverIds.add(target.serverId);
    }

    const pickApproval = (
      field: "commandApprovalPolicy" | "aiCommandApprovalPolicy" | "deployApprovalPolicy",
      fallback: ApprovalPolicyMode,
    ): ApprovalPolicyMode => {
      const l3Val = strictestInLayer(l3, field);
      const l2Raw = strictestInLayer(l2, field);
      // Tag-only (L2, teamId === null) rules may tighten deployApprovalPolicy, never relax it below platform L0.
      const l2Val =
        field === "deployApprovalPolicy" && l2Raw !== null
          ? stricterPolicy(l2Raw, l0.deploy)
          : l2Raw;
      const l1Val = strictestInLayer(l1, field);
      const layered = l3Val ?? l2Val ?? l1Val;
      if (layered === null) return fallback;
      return degraded ? stricterPolicy(layered, fallback) : layered;
    };

    const l3Cmd = strictestInLayer(l3, "commandApprovalPolicy");
    const l2Cmd = strictestInLayer(l2, "commandApprovalPolicy");
    const l1Cmd = strictestInLayer(l1, "commandApprovalPolicy");
    const commandFromTagOnly = l3Cmd === null && l2Cmd !== null;
    const command = pickApproval("commandApprovalPolicy", l0.command);
    const aiFallback =
      platform.aiCommandApprovalPolicy === "inherit" ? command : l0.ai;
    // Tag-only (L2) rules must never indirectly relax deployApprovalPolicy when platform deploy is `inherit`.
    const deployFallback =
      platform.deployApprovalPolicy === "inherit"
        ? (commandFromTagOnly ? stricterPolicy(command, l1Cmd ?? l0.deploy) : command)
        : l0.deploy;
    const ai = pickApproval("aiCommandApprovalPolicy", aiFallback);
    const deploy = pickApproval("deployApprovalPolicy", deployFallback);

    let aiMaxAutomationMode = l0.aiMaxAutomationMode;
    let aiFullAutoAllowCritical = l0.aiFullAutoAllowCritical;
    for (const rule of matchingAll) {
      if (rule.aiMaxAutomationMode !== null) {
        aiMaxAutomationMode = stricterMaxAutomationMode(
          aiMaxAutomationMode,
          rule.aiMaxAutomationMode,
        );
      }
      if (rule.aiFullAutoAllowCritical === false) {
        aiFullAutoAllowCritical = false;
      }
    }

    perTarget.push({
      serverId: target.serverId,
      command,
      ai,
      deploy,
      aiMaxAutomationMode,
      aiFullAutoAllowCritical,
      ruleIds: matchingRuleIds,
    });
  }

  // Merge across targets: strictest approval mode, lowest AI ceiling, ANDed allow-critical.
  let mergedCommand = perTarget[0]!.command;
  let mergedAi = perTarget[0]!.ai;
  let mergedDeploy = perTarget[0]!.deploy;
  let mergedCeiling = perTarget[0]!.aiMaxAutomationMode;
  let mergedAllowCritical = perTarget[0]!.aiFullAutoAllowCritical;

  for (let i = 1; i < perTarget.length; i++) {
    const t = perTarget[i]!;
    mergedCommand = stricterPolicy(mergedCommand, t.command);
    mergedAi = stricterPolicy(mergedAi, t.ai);
    mergedDeploy = stricterPolicy(mergedDeploy, t.deploy);
    mergedCeiling = stricterMaxAutomationMode(mergedCeiling, t.aiMaxAutomationMode);
    mergedAllowCritical = mergedAllowCritical && t.aiFullAutoAllowCritical;
  }

  const effectivePolicies: ApprovalPolicySnapshot = {
    commandApprovalPolicy: mergedCommand,
    aiCommandApprovalPolicy: mergedAi,
    deployApprovalPolicy: mergedDeploy,
    commandSelfReview: platform.commandSelfReview,
    aiMaxAutomationMode: mergedCeiling,
    aiFullAutoAllowCritical: mergedAllowCritical,
  };

  const matchedRules: MatchedPolicyRule[] = [...ruleServerMap.values()].map(({ rule, serverIds }) => ({
    id: rule.id,
    version: rule.version,
    scope: classifyOverrideScope(rule.teamId, rule.serverTag),
    scopeKey: buildApprovalOverrideScopeKey(rule.teamId, rule.serverTag),
    teamId: rule.teamId,
    serverTag: rule.serverTag,
    fields: ruleDefinedFields(rule),
    serverIds: [...serverIds],
    ...(rule.description !== undefined ? { description: rule.description } : {}),
  }));

  const overridden =
    matchedRules.length > 0 &&
    (effectivePolicies.commandApprovalPolicy !== concreteL0Snapshot.commandApprovalPolicy ||
      effectivePolicies.aiCommandApprovalPolicy !== concreteL0Snapshot.aiCommandApprovalPolicy ||
      effectivePolicies.deployApprovalPolicy !== concreteL0Snapshot.deployApprovalPolicy ||
      effectivePolicies.aiMaxAutomationMode !== concreteL0Snapshot.aiMaxAutomationMode ||
      effectivePolicies.aiFullAutoAllowCritical !== concreteL0Snapshot.aiFullAutoAllowCritical);

  return {
    policies: effectivePolicies,
    snapshot: effectivePolicies,
    platform,
    overridden,
    degraded,
    matchedRules,
    perTarget,
  };
}

export function buildPolicyEvidenceV1(
  resolution: ScopedPolicyResolution,
  origin: CommandOrigin,
): PolicyEvidenceV1 {
  const l0 = concretePlatformPolicies(resolution.platform);
  const eff = concretePlatformPolicies(resolution.policies);
  return {
    v: 1,
    degraded: resolution.degraded,
    overridden: resolution.overridden,
    origin,
    effectivePolicy: resolveEffectivePolicyForOrigin(resolution.policies, origin),
    platform: {
      command: l0.command,
      ai: l0.ai,
      deploy: l0.deploy,
      ceiling: l0.aiMaxAutomationMode,
      allowCritical: l0.aiFullAutoAllowCritical,
    },
    effective: {
      command: eff.command,
      ai: eff.ai,
      deploy: eff.deploy,
      ceiling: eff.aiMaxAutomationMode,
      allowCritical: eff.aiFullAutoAllowCritical,
    },
    rules: resolution.matchedRules.map((rule) => ({
      id: rule.id,
      version: rule.version,
      scope: rule.scope,
      scopeKey: rule.scopeKey,
      teamId: rule.teamId,
      serverTag: rule.serverTag,
    })),
    ...(resolution.perTarget.length > 0 && resolution.perTarget.length <= 20
      ? {
          perTarget: resolution.perTarget.map((target) => ({
            serverId: target.serverId,
            ruleIds: target.ruleIds,
          })),
        }
      : {}),
  };
}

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
  | "risk_high"
  | "policy_never"
  | "policy_low_risk";

export type CommandApprovalDecision = {
  requiresApproval: boolean;
  reason: ApprovalDecisionReason;
  effectivePolicy: ApprovalPolicyMode;
};

/**
 * Single authoritative decision rule for whether a command requires human
 * approval before execution.
 *
 * Precedence:
 * 1. PLAYBOOK origin -> exempt (gated by playbook:run at launch).
 * 2. Submitter lacks `command:execute` -> ALWAYS requires approval.
 * 3. Caller explicitly requested review (`requestedReview === true`) -> requires approval.
 * 4. Denylisted critical command under `high_risk` or `always` -> requires approval.
 * 5. Effective policy is `always` -> requires approval.
 * 6. Effective policy is `high_risk` and risk is high/critical -> requires approval.
 * 7. Otherwise -> direct execution permitted.
 */
export function decideCommandApproval(input: {
  policies: ApprovalPolicySnapshot;
  origin: CommandOrigin;
  riskLevel: CommandRiskLevel;
  denylisted?: boolean;
  submitterMayExecute: boolean;
  requestedReview?: boolean;
}): CommandApprovalDecision {
  const effectivePolicy = resolveEffectivePolicyForOrigin(input.policies, input.origin);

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

/**
 * Infer a truthful CommandOrigin for legacy CommandRequest rows written before
 * the `origin` column existed (no migration backfill required).
 */
export function inferCommandOrigin(row: {
  origin?: CommandOrigin | null;
  idempotencyKey?: string | null;
  initiatedByType?: string | null;
}): CommandOrigin {
  if (row.origin) return row.origin;
  const key = row.idempotencyKey ?? "";
  if (key.startsWith("deployment-rollback:")) return "DEPLOYMENT_ROLLBACK";
  if (key.startsWith("deployment:")) return "DEPLOYMENT";
  if (key.startsWith("ai-hosted-action:")) return "AI_CHAT";
  if (key.startsWith("ai-automation:")) return "AI_AUTOMATION";
  if (key.startsWith("scheduled-task:")) return "SCHEDULED_TASK";
  if (key.startsWith("playbook:")) return "PLAYBOOK";
  if (key.startsWith("api:")) return "API";
  if (row.initiatedByType === "ASSISTANT") return "AI_CHAT";
  return "USER_UI";
}

export function isAiCommandOrigin(origin: CommandOrigin): boolean {
  return origin === "AI_CHAT" || origin === "AI_AUTOMATION";
}
