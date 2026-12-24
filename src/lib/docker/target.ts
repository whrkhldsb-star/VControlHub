import type { SessionPayload } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { assertHubHostDockerAccess } from "./hub-host-access";

/** The daemon a Docker request acts on: a server pinned to the team and endpoint that were authorized, or (no `serverId`) the hub host. */
export type DockerTarget = { serverId?: string; expectedTeamId?: string | null; expectedEndpoint?: SshEndpointIdentity };

/**
 * The server whose Docker daemon a request addresses, authorized: `connect` access to read, `manage` to change; its team
 * and endpoint let the SSH layer refuse a server that changed since. Without a `serverId` it is the hub host's own
 * daemon, reserved for platform managers, and the answer is null. Refused: ForbiddenError for the hub host,
 * NotFoundError for a server out of reach.
 */
export async function authorizeDockerServer(session: SessionPayload, serverId: string | undefined, access: "connect" | "manage") {
  if (!serverId) {
    assertHubHostDockerAccess(session);
    return null;
  }
  const teamAccess = await assertServerTeamAccess(session, serverId, access);
  if (!teamAccess.ok) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
  return teamAccess.server;
}

/** The authorized daemon as the Docker pages' requests take it. */
export async function authorizeDockerTarget(session: SessionPayload, serverId: string | undefined, access: "connect" | "manage"): Promise<DockerTarget> {
  const server = await authorizeDockerServer(session, serverId, access);
  return server ? { serverId: server.id, expectedTeamId: server.teamId, expectedEndpoint: server } : {};
}
