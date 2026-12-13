import type { SessionPayload } from "@/lib/auth/session";
import { assertHubHostDockerAccess } from "@/lib/docker/hub-host-access";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";

/** The daemon a Docker request acts on: a server pinned to the team and endpoint that were authorized, or the hub host. */
export type DockerTarget = { serverId?: string; expectedTeamId?: string | null; expectedEndpoint?: SshEndpointIdentity };

/**
 * Authorizes the Docker daemon a request addresses. With a server it needs that server's `connect` access for reads
 * and `manage` access for changes; the returned team and endpoint let the SSH layer refuse a server that changed
 * since. Without one it is the hub host's own daemon, shared platform infrastructure reserved for platform managers.
 */
export async function authorizeDockerTarget(
  session: SessionPayload,
  serverId: string | undefined,
  access: "connect" | "manage",
): Promise<{ ok: true; target: DockerTarget } | { ok: false; response: Response }> {
  if (!serverId) {
    const hubAccess = assertHubHostDockerAccess(session);
    return hubAccess.ok ? { ok: true, target: {} } : hubAccess;
  }
  const teamAccess = await assertServerTeamAccess(session, serverId, access);
  if (!teamAccess.ok) return teamAccess;
  return { ok: true, target: { serverId, expectedTeamId: teamAccess.server.teamId, expectedEndpoint: teamAccess.server } };
}
