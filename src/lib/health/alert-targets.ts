import { indexRuleTargets, type RuleTargets } from "@/lib/alert/rule-targets";
import { liveCustomerRowsWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { ServerHealth } from "@/lib/monitoring";
import type { SamplingClaim } from "@/lib/monitoring/sampling-claim";

type EvaluationScope = { session?: TeamSession; claim?: SamplingClaim };

/** Recheck current ownership and the manual caller's access only for servers seen in this sample. */
async function currentTeamSamples(teamId: string, candidates: ServerHealth[], scope: EvaluationScope) {
  const allowed = new Set<string>();
  for (let offset = 0; offset < candidates.length; offset += 500) {
    scope.claim?.signal.throwIfAborted();
    const ids = candidates.slice(offset, offset + 500).map(server => server.serverId);
    const current = await prisma.server.findMany({
      where: {
        teamId, id: { in: ids }, ...liveCustomerRowsWhere(),
        ...(scope.session ? { AND: [serverTeamWhere(scope.session)] } : {}),
      },
      select: { id: true },
    });
    for (const server of current) allowed.add(server.id);
  }
  return candidates.filter(server => allowed.has(server.serverId));
}

/** Only the current evaluation shares these indexes. A transferred server must belong to the team at both reads. */
export function liveAlertTargets(servers: ServerHealth[], scope: EvaluationScope = {}) {
  const sampled = Map.groupBy(servers, server => server.sampledTeamId);
  const selectors = new Map<string | null, ReturnType<typeof indexRuleTargets<ServerHealth>>>();
  return {
    hasSamples: servers.length > 0,
    async forRule(rule: RuleTargets & { teamId: string | null }) {
      const owner = rule.teamId ?? null;
      let select = selectors.get(owner);
      if (!select) {
        let rows = servers;
        if (owner !== null) {
          const candidates = sampled.has(undefined)
            ? servers.filter(server => server.sampledTeamId === undefined || server.sampledTeamId === owner)
            : sampled.get(owner) ?? [];
          rows = await currentTeamSamples(owner, candidates, scope);
        }
        // An explicit rule may name a disabled server. Fleet-wide rules skip those.
        select = indexRuleTargets(rows, server => server.serverId, server => server.enabled);
        selectors.set(owner, select);
      }
      return select(rule);
    },
  };
}
