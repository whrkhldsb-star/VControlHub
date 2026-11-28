/**
 * Scoped (layered) approval policy resolution for AI hosted actions (R20 Item 1).
 *
 * Every AI decision that concerns a target — creating a card, claiming it, AUTO / FULL_AUTO auto-execution,
 * inline confirmation, approval and SoD — resolves the policy of THOSE targets through
 * `getScopedApprovalPolicies`: customer, tag and customer+tag overrides on top of the platform defaults,
 * strictest-wins across the targets (including the `target_policy_ceiling`: the lowest `aiMaxAutomationMode`
 * and `aiFullAutoAllowCritical` ANDed). With no target the result is the concrete platform snapshot.
 */
import type { PolicyTarget, ScopedPolicyResolution } from "@/lib/command/approval-policy";
import { getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { prisma } from "@/lib/db";

export type HostedPolicyServer = {
  id: string;
  teamId?: string | null;
  policyTags?: readonly string[] | null;
};

export function policyTargetsFromServers(servers: readonly HostedPolicyServer[]): PolicyTarget[] {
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

/** Load the policy-relevant fields of the named servers (ids are kept in the order given). */
export async function loadHostedPolicyTargets(serverIds: readonly string[]): Promise<PolicyTarget[]> {
  const ids = [...new Set(serverIds.map((id) => id?.trim()).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return [];
  // Same tolerance as the platform loader: a client without the delegate yields untagged, team-less targets.
  const delegate = (prisma as unknown as {
    server?: { findMany?: (args: unknown) => Promise<Array<{ id: string; teamId: string | null; policyTags?: string[] }>> };
  }).server;
  const rows = delegate?.findMany
    ? await delegate.findMany({ where: { id: { in: ids } }, select: { id: true, teamId: true, policyTags: true } })
    : [];
  const byId = new Map((Array.isArray(rows) ? rows : []).map((row) => [row.id, row]));
  return ids.map((id) => {
    const row = byId.get(id);
    return { serverId: id, teamId: row?.teamId ?? null, policyTags: Array.isArray(row?.policyTags) ? row.policyTags : [] };
  });
}

/**
 * The effective approval policy for an AI action on these targets. Pass the servers already loaded (no extra
 * read), or ids to load. `fresh` reads settings and overrides from the database, as every decision that
 * commits something must.
 */
export async function resolveHostedPolicies(input: {
  servers?: readonly HostedPolicyServer[];
  serverIds?: readonly string[];
  fresh?: boolean;
}): Promise<ScopedPolicyResolution> {
  const targets = input.servers
    ? policyTargetsFromServers(input.servers)
    : await loadHostedPolicyTargets(input.serverIds ?? []);
  return getScopedApprovalPolicies({ targets, fresh: input.fresh === true });
}

/** The ordered target ids of a hosted action (multi-target `serverIds`, else its bound server). */
export function hostedActionTargetIds(action: {
  serverId: string | null;
  targetServerIds?: readonly string[] | null;
  params?: Record<string, unknown> | string | null;
}): string[] {
  if (Array.isArray(action.targetServerIds) && action.targetServerIds.length > 0) return [...action.targetServerIds];
  let params: Record<string, unknown> = {};
  if (typeof action.params === "string") {
    try {
      const parsed: unknown = JSON.parse(action.params);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) params = parsed as Record<string, unknown>;
    } catch {
      params = {};
    }
  } else if (action.params && typeof action.params === "object") {
    params = action.params;
  }
  const fromParams = Array.isArray(params.serverIds)
    ? params.serverIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : Array.isArray(params.targetServerIds)
      ? params.targetServerIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
  if (fromParams.length > 0) return fromParams;
  return action.serverId ? [action.serverId] : [];
}
