import { Prisma } from "@prisma/client";
import { rawLiveCustomerScope } from "@/lib/auth/team-scope";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";

export type HealthEndpoint = SshEndpointIdentity & { teamId: string | null; enabled: boolean };
/** Process-local evidence for cached reads and sampler writes. JSON responses omit symbol keys. */
export const sampledEndpoint = Symbol("sampledEndpoint");

type SampleSource = { serverId: string; [sampledEndpoint]?: HealthEndpoint };

/** SQL for the current servers (aliased s) that supplied these samples. */
export function sampledServerScope(samples: SampleSource[]) {
  if (!samples.some(sample => sample[sampledEndpoint])) return Prisma.empty;
  const live = rawLiveCustomerScope(Prisma.sql`s."teamId"`);
  if (samples.length === 1) {
    const sample = samples[0]!;
    const endpoint = sample[sampledEndpoint]!;
    return Prisma.sql`AND s.id = ${sample.serverId} AND s."teamId" IS NOT DISTINCT FROM ${endpoint.teamId}
      AND s.enabled = ${endpoint.enabled} AND s.host = ${endpoint.host} AND s.port = ${endpoint.port}
      AND s.username = ${endpoint.username} AND s."hostKeySha256" IS NOT DISTINCT FROM ${endpoint.hostKeySha256}
      AND s."managementMode"::text = ${endpoint.managementMode} AND s."agentTokenHash" IS NOT DISTINCT FROM ${endpoint.agentTokenHash}
      AND ${live}`;
  }
  // One parameter for the fleet. Nine binds per endpoint exceeded the PostgreSQL protocol limit.
  const endpoints = samples.map(sample => {
    const endpoint = sample[sampledEndpoint];
    if (!endpoint) return { id: sample.serverId, bound: false };
    const { teamId, enabled, host, port, username, hostKeySha256, managementMode, agentTokenHash } = endpoint;
    return { id: sample.serverId, bound: true, teamId, enabled, host, port, username, hostKeySha256, managementMode, agentTokenHash };
  });
  return Prisma.sql`AND ${live} AND EXISTS (
    SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(endpoints)}::jsonb) AS e(
      id text, bound boolean, "teamId" text, enabled boolean, host text, port int, username text,
      "hostKeySha256" text, "managementMode" text, "agentTokenHash" text)
    WHERE e.id = s.id AND (NOT e.bound OR (
      s."teamId" IS NOT DISTINCT FROM e."teamId" AND s.enabled = e.enabled AND s.host = e.host AND s.port = e.port
      AND s.username = e.username AND s."hostKeySha256" IS NOT DISTINCT FROM e."hostKeySha256"
      AND s."managementMode"::text = e."managementMode" AND s."agentTokenHash" IS NOT DISTINCT FROM e."agentTokenHash"
    )))`;
}

/** A platform rule can span customers. A customer rule stays within its own. */
export function canAlertRuleTargetTeam(ruleTeamId: string | null | undefined, targetTeamId: string | null): boolean {
  return ruleTeamId == null || ruleTeamId === targetTeamId;
}
