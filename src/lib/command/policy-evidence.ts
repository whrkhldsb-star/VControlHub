/**
 * Serializable evidence snapshot persisted on `CommandRequest.policyEvidence`
 * and rendered inside the Audit Evidence Chain drawer.
 *
 * Pure, client-safe: carries a viewer sanitization helper so admin-only
 * `policyTags` names and override metadata are never disclosed to non-admin
 * viewers, and invisible server IDs are stripped.
 */
import type { CommandOrigin } from "@prisma/client";
import type {
  ApprovalPolicyMode, MaxAiAutomationMode, PolicyEvidenceRuleV1, PolicyEvidenceSnapshotFields, PolicyEvidenceV1, PolicyOverrideScope,
} from "@/lib/settings/command-policy";
import { isRecord } from "@/lib/type-guards";

function isPolicyMode(v: unknown): v is ApprovalPolicyMode {
  return v === "always" || v === "high_risk" || v === "never";
}

function isMaxMode(v: unknown): v is MaxAiAutomationMode {
  return v === "plan" || v === "confirm" || v === "auto" || v === "full_auto";
}

function isScope(v: unknown): v is PolicyOverrideScope {
  return v === "customer" || v === "tag" || v === "customer_tag";
}

function parseSnapshotFields(raw: unknown): PolicyEvidenceSnapshotFields | null {
  if (!isRecord(raw)) return null;
  if (
    !isPolicyMode(raw.command) ||
    !isPolicyMode(raw.ai) ||
    !isPolicyMode(raw.deploy) ||
    !isMaxMode(raw.ceiling) ||
    typeof raw.allowCritical !== "boolean"
  ) {
    return null;
  }
  return {
    command: raw.command,
    ai: raw.ai,
    deploy: raw.deploy,
    ceiling: raw.ceiling,
    allowCritical: raw.allowCritical,
  };
}

export function parsePolicyEvidenceV1(raw: unknown): PolicyEvidenceV1 | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  const platform = parseSnapshotFields(raw.platform);
  const effective = parseSnapshotFields(raw.effective);
  if (
    !platform ||
    !effective ||
    typeof raw.degraded !== "boolean" ||
    typeof raw.overridden !== "boolean" ||
    typeof raw.origin !== "string" ||
    !isPolicyMode(raw.effectivePolicy) ||
    !Array.isArray(raw.rules)
  ) {
    return null;
  }

  const rules: PolicyEvidenceRuleV1[] = [];
  for (const item of raw.rules) {
    if (!isRecord(item)) continue;
    if (
      typeof item.id !== "string" ||
      typeof item.version !== "number" ||
      !isScope(item.scope) ||
      typeof item.scopeKey !== "string"
    ) {
      continue;
    }
    rules.push({
      id: item.id,
      version: item.version,
      scope: item.scope,
      scopeKey: item.scopeKey,
      teamId: typeof item.teamId === "string" ? item.teamId : null,
      serverTag: typeof item.serverTag === "string" ? item.serverTag : null,
    });
  }

  let perTarget: Array<{ serverId: string; ruleIds: string[] }> | undefined;
  if (Array.isArray(raw.perTarget)) {
    perTarget = raw.perTarget
      .filter(
        (entry): entry is { serverId: string; ruleIds: string[] } =>
          isRecord(entry) &&
          typeof entry.serverId === "string" &&
          Array.isArray(entry.ruleIds),
      )
      .map((entry) => ({
        serverId: entry.serverId,
        ruleIds: entry.ruleIds.filter((id): id is string => typeof id === "string"),
      }));
  }

  return {
    v: 1,
    degraded: raw.degraded,
    overridden: raw.overridden,
    origin: raw.origin as CommandOrigin,
    effectivePolicy: raw.effectivePolicy,
    platform,
    effective,
    rules,
    ...(perTarget ? { perTarget } : {}),
  };
}

/** The API token a request was filed with, as its token page shows it: its name and hint, never its id. */
export type CommandApiToken = { name: string; hint: string };

export function readCommandApiToken(raw: unknown): CommandApiToken | null {
  const token = isRecord(raw) ? raw.apiToken : null;
  if (!isRecord(token) || typeof token.name !== "string" || typeof token.tokenPrefix !== "string" || typeof token.tokenSuffix !== "string") {
    return null;
  }
  return { name: token.name, hint: `${token.tokenPrefix}…${token.tokenSuffix}` };
}

/**
 * Redact admin-only `policyTags` names and out-of-scope server IDs before
 * returning `policyEvidence` to a non-admin viewer.
 */
export function sanitizePolicyEvidenceForViewer(
  raw: unknown,
  options: {
    isGlobalAdmin: boolean;
    visibleServerIds?: ReadonlySet<string>;
  },
): PolicyEvidenceV1 | null {
  const parsed = parsePolicyEvidenceV1(raw);
  if (!parsed) return null;

  const rules = parsed.rules.map((rule) =>
    options.isGlobalAdmin
      ? rule
      : {
          ...rule,
          // Hide admin-only policy tag names and raw scopeKey from non-admins.
          serverTag: null,
          scopeKey: rule.scope === "customer" ? "customer_override" : "policy_override",
        },
  );

  const perTarget = parsed.perTarget
    ? options.visibleServerIds
      ? parsed.perTarget.filter((entry) => options.visibleServerIds!.has(entry.serverId))
      : parsed.perTarget
    : undefined;

  return {
    ...parsed,
    rules,
    ...(perTarget ? { perTarget } : {}),
  };
}
