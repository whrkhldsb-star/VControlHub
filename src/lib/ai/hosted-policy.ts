/**
 * Scoped (layered) approval policy resolution for AI hosted actions.
 *
 * Every AI decision that concerns a target — creating a card, claiming it, AUTO / FULL_AUTO auto-execution,
 * inline confirmation, approval and SoD — resolves the policy of THOSE targets through
 * `getScopedApprovalPolicies`: customer, tag and customer+tag overrides on top of the platform defaults,
 * strictest-wins across the targets (including the `target_policy_ceiling`: the lowest `aiMaxAutomationMode`
 * and `aiFullAutoAllowCritical` ANDed). With no target the result is the concrete platform snapshot.
 */
import type { PolicyTarget, ScopedPolicyResolution } from "@/lib/command/approval-policy";
import { getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { storedRecord } from "./hosted-snapshot";

export type HostedPolicyServer = {
  id: string;
  teamId?: string | null;
  policyTags?: readonly string[] | null;
};

function policyTargetsFromServers(servers: readonly HostedPolicyServer[]): PolicyTarget[] {
  const seen = new Set<string>();
  const targets: PolicyTarget[] = [];
  for (const server of servers) {
    if (!server?.id || seen.has(server.id)) continue;
    seen.add(server.id);
    targets.push({
      serverId: server.id,
      teamId: server.teamId ?? null,
      policyTags: Array.isArray(server.policyTags) ? server.policyTags : [],
    });
  }
  return targets;
}

/**
 * The effective approval policy for an AI action on these targets. Pass the servers already loaded (no extra
 * read), or ids to load. `fresh` reads settings and overrides from the database, as every decision that
 * commits something must.
 */
export function resolveHostedPolicies(input: {
  servers?: readonly HostedPolicyServer[];
  serverIds?: readonly string[];
  fresh?: boolean;
}): Promise<ScopedPolicyResolution> {
  const fresh = input.fresh === true;
  return getScopedApprovalPolicies(input.servers
    ? { targets: policyTargetsFromServers(input.servers), fresh }
    : { serverIds: input.serverIds ?? [], fresh });
}

/** The ordered target ids of a hosted action (multi-target `serverIds`, else its bound server). */
export function hostedActionTargetIds(action: {
  serverId: string | null;
  targetServerIds?: readonly string[] | null;
  params?: Record<string, unknown> | string | null;
}): string[] {
  if (Array.isArray(action.targetServerIds) && action.targetServerIds.length > 0) return [...action.targetServerIds];
  const params = typeof action.params === "string" ? storedRecord(action.params) : action.params ?? {};
  const fromParams = Array.isArray(params.serverIds)
    ? params.serverIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : Array.isArray(params.targetServerIds)
      ? params.targetServerIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
  if (fromParams.length > 0) return fromParams;
  return action.serverId ? [action.serverId] : [];
}
