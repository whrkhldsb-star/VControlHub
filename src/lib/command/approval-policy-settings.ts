/**
 * Server-side loader for Command & AI Approval Policy settings.
 *
 * - Short TTL (5 s) for interactive reads, plus `fresh: true` option to read
 *   directly from the database inside critical creation transactions.
 * - Immediately invalidated in-process via `invalidateApprovalPolicyCache()`
 *   from `rememberSaved` in `src/lib/settings/service.ts`.
 * - Distinguishes:
 *   - missing row (unset) -> documented default (`DEFAULT_APPROVAL_POLICIES`)
 *   - invalid stored value or DB read error -> fail-closed (`FAIL_CLOSED_APPROVAL_POLICIES`)
 *   - unit test mock without `prisma.setting.findMany` -> documented defaults
 */
import { prisma } from "@/lib/db";
import {
  DEFAULT_APPROVAL_POLICIES,
  FAIL_CLOSED_APPROVAL_POLICIES,
  normalizePolicyTag,
  resolveScopedApprovalPolicies,
  type ApprovalPolicyMode,
  type ApprovalPolicyOverrideRule,
  type ApprovalPolicySnapshot,
  type MaxAiAutomationMode,
  type PolicyTarget,
  type ScopedApprovalPolicyMode,
  type ScopedPolicyResolution,
  type SelfReviewPolicy,
} from "./approval-policy";

export const APPROVAL_POLICY_SETTING_KEYS = [
  "command.approvalPolicy",
  "ai.commandApprovalPolicy",
  "deploy.approvalPolicy",
  "command.selfReview",
  "ai.maxAutomationMode",
  "ai.fullAutoAllowCritical",
] as const;

export type ApprovalPolicySettingKey = (typeof APPROVAL_POLICY_SETTING_KEYS)[number];

const CACHE_TTL_MS = 5_000;

let cached: { value: ApprovalPolicySnapshot; degraded: boolean; loadedAt: number } | null = null;
let inflight: Promise<{ value: ApprovalPolicySnapshot; degraded: boolean }> | null = null;
let generation = 0;

let overridesCached: {
  rules: ApprovalPolicyOverrideRule[];
  degraded: boolean;
  loadedAt: number;
} | null = null;
let overridesInflight: Promise<{
  rules: ApprovalPolicyOverrideRule[];
  degraded: boolean;
}> | null = null;
let overridesGeneration = 0;

export const MAX_LOADED_POLICY_OVERRIDES = 200;

function parsePolicy(raw: string | undefined, fallback: ApprovalPolicyMode, failClosed: ApprovalPolicyMode): ApprovalPolicyMode {
  if (raw === undefined || raw === "") return fallback;
  if (raw === "always" || raw === "high_risk" || raw === "never") return raw;
  return failClosed;
}

function parseScopedPolicy(
  raw: string | undefined,
  fallback: ScopedApprovalPolicyMode,
  failClosed: ScopedApprovalPolicyMode,
): ScopedApprovalPolicyMode {
  if (raw === undefined || raw === "") return fallback;
  if (raw === "inherit" || raw === "always" || raw === "high_risk" || raw === "never") return raw;
  return failClosed;
}

function parseSelfReview(raw: string | undefined): SelfReviewPolicy {
  if (raw === undefined || raw === "") return DEFAULT_APPROVAL_POLICIES.commandSelfReview;
  if (raw === "platform_admins" || raw === "approvers") return raw;
  return FAIL_CLOSED_APPROVAL_POLICIES.commandSelfReview;
}

function parseMaxMode(raw: string | undefined): MaxAiAutomationMode {
  if (raw === undefined || raw === "") return DEFAULT_APPROVAL_POLICIES.aiMaxAutomationMode;
  if (raw === "plan" || raw === "confirm" || raw === "auto" || raw === "full_auto") return raw;
  return FAIL_CLOSED_APPROVAL_POLICIES.aiMaxAutomationMode;
}

function parseBool(raw: string | undefined, fallback: boolean, failClosed: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return failClosed;
}

function parseSnapshotFromMap(map: Map<string, string>): ApprovalPolicySnapshot {
  return {
    commandApprovalPolicy: parsePolicy(
      map.get("command.approvalPolicy"),
      DEFAULT_APPROVAL_POLICIES.commandApprovalPolicy,
      FAIL_CLOSED_APPROVAL_POLICIES.commandApprovalPolicy,
    ),
    aiCommandApprovalPolicy: parseScopedPolicy(
      map.get("ai.commandApprovalPolicy"),
      DEFAULT_APPROVAL_POLICIES.aiCommandApprovalPolicy,
      FAIL_CLOSED_APPROVAL_POLICIES.aiCommandApprovalPolicy,
    ),
    deployApprovalPolicy: parseScopedPolicy(
      map.get("deploy.approvalPolicy"),
      DEFAULT_APPROVAL_POLICIES.deployApprovalPolicy,
      FAIL_CLOSED_APPROVAL_POLICIES.deployApprovalPolicy,
    ),
    commandSelfReview: parseSelfReview(map.get("command.selfReview")),
    aiMaxAutomationMode: parseMaxMode(map.get("ai.maxAutomationMode")),
    aiFullAutoAllowCritical: parseBool(
      map.get("ai.fullAutoAllowCritical"),
      DEFAULT_APPROVAL_POLICIES.aiFullAutoAllowCritical,
      FAIL_CLOSED_APPROVAL_POLICIES.aiFullAutoAllowCritical,
    ),
  };
}

async function readPoliciesFromDb(): Promise<{ value: ApprovalPolicySnapshot; degraded: boolean }> {
  const started = generation;
  const delegate = (prisma as unknown as {
    setting?: {
      findMany?: (args: {
        where: { key: { in: string[] } };
        select: { key: true; value: true };
      }) => Promise<Array<{ key: string; value: string }>>;
    };
  }).setting;
  if (!delegate?.findMany) {
    return { value: { ...DEFAULT_APPROVAL_POLICIES }, degraded: false };
  }
  try {
    const rows = await delegate.findMany({
      where: { key: { in: [...APPROVAL_POLICY_SETTING_KEYS] } },
      select: { key: true, value: true },
    });
    if (!Array.isArray(rows)) {
      return { value: { ...DEFAULT_APPROVAL_POLICIES }, degraded: false };
    }
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row && typeof row.key === "string" && typeof row.value === "string") {
        map.set(row.key, row.value.trim());
      }
    }
    const snapshot = parseSnapshotFromMap(map);
    if (started === generation) {
      cached = { value: snapshot, degraded: false, loadedAt: Date.now() };
    }
    return { value: snapshot, degraded: false };
  } catch {
    return { value: { ...FAIL_CLOSED_APPROVAL_POLICIES }, degraded: true };
  }
}

async function getApprovalPolicySettingsWithStatus(options?: {
  fresh?: boolean;
}): Promise<{ value: ApprovalPolicySnapshot; degraded: boolean }> {
  if (options?.fresh) {
    return readPoliciesFromDb();
  }
  if (cached && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
    return { value: cached.value, degraded: cached.degraded };
  }
  if (!inflight) {
    const started = generation;
    const promise = readPoliciesFromDb().finally(() => {
      if (inflight === promise) {
        inflight = null;
      }
    });
    if (started === generation) {
      inflight = promise;
    }
    return promise;
  }
  return inflight;
}

export async function getApprovalPolicySettings(options?: { fresh?: boolean }): Promise<ApprovalPolicySnapshot> {
  const result = await getApprovalPolicySettingsWithStatus(options);
  return result.value;
}

function parseOverridePolicyField(raw: string | null | undefined): ApprovalPolicyMode | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (raw === "always" || raw === "high_risk" || raw === "never") return raw;
  // Invalid stored value fails closed for this field.
  return FAIL_CLOSED_APPROVAL_POLICIES.commandApprovalPolicy;
}

function parseOverrideMaxMode(raw: string | null | undefined): MaxAiAutomationMode | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (raw === "plan" || raw === "confirm" || raw === "auto" || raw === "full_auto") return raw;
  return FAIL_CLOSED_APPROVAL_POLICIES.aiMaxAutomationMode;
}

function parseOverrideAllowCritical(raw: boolean | null | undefined): false | null {
  if (raw === null || raw === undefined) return null;
  // Tighten-only: any non-null value clamps to false.
  return false;
}

type OverrideRow = {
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
};

async function readOverrideRulesFromDb(): Promise<{
  rules: ApprovalPolicyOverrideRule[];
  degraded: boolean;
}> {
  const started = overridesGeneration;
  const delegate = (prisma as unknown as {
    approvalPolicyOverride?: {
      findMany?: (args: {
        where: { enabled: true };
        orderBy: Array<Record<string, "asc" | "desc">>;
        take: number;
        select: Record<string, true>;
      }) => Promise<OverrideRow[]>;
    };
  }).approvalPolicyOverride;

  if (!delegate?.findMany) {
    return { rules: [], degraded: false };
  }

  try {
    const rows = await delegate.findMany({
      where: { enabled: true },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: MAX_LOADED_POLICY_OVERRIDES + 1,
      select: {
        id: true,
        version: true,
        teamId: true,
        serverTag: true,
        commandApprovalPolicy: true,
        aiCommandApprovalPolicy: true,
        deployApprovalPolicy: true,
        aiMaxAutomationMode: true,
        aiFullAutoAllowCritical: true,
        description: true,
      },
    });
    if (!Array.isArray(rows)) {
      return { rules: [], degraded: false };
    }
    if (rows.length > MAX_LOADED_POLICY_OVERRIDES) {
      // Fail closed if the table ever exceeds the loaded cap so older tightening rules are never silently dropped.
      return { rules: [], degraded: true };
    }
    const rules: ApprovalPolicyOverrideRule[] = [];
    for (const row of rows) {
      const teamId = typeof row.teamId === "string" && row.teamId.trim() ? row.teamId.trim() : null;
      const serverTag = typeof row.serverTag === "string" ? normalizePolicyTag(row.serverTag) : null;
      if (!teamId && !serverTag) continue;
      rules.push({
        id: row.id,
        version: typeof row.version === "number" ? row.version : 1,
        teamId,
        serverTag,
        commandApprovalPolicy: parseOverridePolicyField(row.commandApprovalPolicy),
        aiCommandApprovalPolicy: parseOverridePolicyField(row.aiCommandApprovalPolicy),
        deployApprovalPolicy: parseOverridePolicyField(row.deployApprovalPolicy),
        aiMaxAutomationMode: parseOverrideMaxMode(row.aiMaxAutomationMode),
        aiFullAutoAllowCritical: parseOverrideAllowCritical(row.aiFullAutoAllowCritical),
        description: row.description ?? null,
      });
    }
    if (started === overridesGeneration) {
      overridesCached = { rules, degraded: false, loadedAt: Date.now() };
    }
    return { rules, degraded: false };
  } catch {
    return { rules: [], degraded: true };
  }
}

async function getEnabledPolicyOverrideRules(options?: {
  fresh?: boolean;
}): Promise<{ rules: ApprovalPolicyOverrideRule[]; degraded: boolean }> {
  if (options?.fresh) {
    return readOverrideRulesFromDb();
  }
  if (overridesCached && Date.now() - overridesCached.loadedAt < CACHE_TTL_MS) {
    return { rules: overridesCached.rules, degraded: overridesCached.degraded };
  }
  if (!overridesInflight) {
    const started = overridesGeneration;
    const promise = readOverrideRulesFromDb().finally(() => {
      if (overridesInflight === promise) {
        overridesInflight = null;
      }
    });
    if (started === overridesGeneration) {
      overridesInflight = promise;
    }
    return promise;
  }
  return overridesInflight;
}

export async function loadPolicyTargets(serverIds: readonly string[]): Promise<PolicyTarget[]> {
  const uniqueIds = Array.from(new Set(serverIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const delegate = (prisma as unknown as {
    server?: {
      findMany?: (args: {
        where: { id: { in: string[] } };
        select: { id: true; teamId: true; policyTags: true };
      }) => Promise<Array<{ id: string; teamId: string | null; policyTags?: string[] }>>;
    };
  }).server;
  if (!delegate?.findMany) {
    return uniqueIds.map((serverId) => ({ serverId, teamId: null, policyTags: [] }));
  }
  const rows = await delegate.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true, teamId: true, policyTags: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return uniqueIds.map((serverId) => {
    const row = byId.get(serverId);
    return {
      serverId,
      teamId: row?.teamId ?? null,
      policyTags: Array.isArray(row?.policyTags) ? row.policyTags : [],
    };
  });
}

export async function getScopedApprovalPolicies(
  input:
    | { targets: readonly PolicyTarget[]; fresh?: boolean }
    | { serverIds: readonly string[]; fresh?: boolean },
): Promise<ScopedPolicyResolution> {
  const fresh = input.fresh === true;
  const targets = "targets" in input ? input.targets : await loadPolicyTargets(input.serverIds);
  const [platformResult, overridesResult] = await Promise.all([
    getApprovalPolicySettingsWithStatus({ fresh }),
    getEnabledPolicyOverrideRules({ fresh }),
  ]);

  if (overridesResult.degraded) {
    return resolveScopedApprovalPolicies(
      { ...FAIL_CLOSED_APPROVAL_POLICIES },
      [],
      targets,
      { degraded: true },
    );
  }

  return resolveScopedApprovalPolicies(
    platformResult.value,
    overridesResult.rules,
    targets,
    { degraded: platformResult.degraded },
  );
}

export function invalidateApprovalPolicyOverrideCache(): void {
  overridesGeneration += 1;
  overridesCached = null;
  overridesInflight = null;
}

export function invalidateApprovalPolicyCache(): void {
  generation += 1;
  cached = null;
  inflight = null;
  invalidateApprovalPolicyOverrideCache();
}

export function isApprovalPolicySettingKey(key: string): key is ApprovalPolicySettingKey {
  return (APPROVAL_POLICY_SETTING_KEYS as readonly string[]).includes(key);
}
