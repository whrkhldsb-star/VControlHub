import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { auditSystemAction, auditUserAction } from "@/lib/auth/audit-log";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { canonicalHostKeyFingerprint } from "@/lib/ssh/fingerprint";
import { probeSshHostKey, SshHostKeyApprovalRequiredError } from "@/lib/ssh/host-key";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { findServerProfileForSession, probeEndpointWhere, type ServerProfileRecord } from "./service-profile-includes";

type TeamSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

export type HostKeyReverifyResult = {
  previousHostKeySha256: string | null;
  hostKeySha256: string;
  /** False when the host still presents the saved fingerprint: nothing was written. */
  changed: boolean;
  storageNodesUpdated: number;
};

/** The SSH endpoint whose host key the profile pins. Windows nodes pin their OpenSSH (SFTP) endpoint. */
export function hostKeyEndpoint(server: Pick<ServerProfileRecord, "operatingSystem" | "host" | "port" | "username" | "origin" | "storageNode">) {
  const customer = server.origin === "CUSTOMER" ? { pinCustomerHost: true as const } : {};
  if (server.operatingSystem === "WINDOWS") {
    const sftp = findStorageDriverCapabilities(server.storageNode?.driver)?.serverBinding === "ssh" ? server.storageNode : null;
    if (!sftp) return null;
    return { host: server.host, port: sftp.port ?? 22, username: sftp.username ?? server.username, ...customer };
  }
  return { host: server.host, port: server.port, username: server.username, ...customer };
}

/**
 * Storage nodes that reach the server through the endpoint that was just
 * probed. A node with its own host or port talks to another SSH daemon with
 * another key, so the server's new pin must not be copied onto it.
 */
export function boundStorageNodeWhere(
  server: Pick<ServerProfileRecord, "id" | "teamId" | "host" | "operatingSystem">,
  probedPort: number,
): Prisma.StorageNodeWhereInput {
  const defaultPort = server.operatingSystem === "WINDOWS" ? 22 : probedPort;
  return {
    serverId: server.id,
    teamId: server.teamId,
    AND: [
      { OR: [{ host: null }, { host: { equals: server.host, mode: "insensitive" } }] },
      { OR: [{ port: probedPort }, ...(probedPort === defaultPort ? [{ port: null }] : [])] },
    ],
  };
}

/** WARNING audit entry for every replaced host-key pin, whichever flow replaced it. */
export async function auditHostKeyRetrust(input: {
  session?: Pick<TeamSession, "userId" | "currentTeamId"> | null;
  serverId: string;
  teamId: string | null;
  previousHostKeySha256: string | null;
  hostKeySha256: string | null;
  storageNodesUpdated?: number;
  via: "reverify" | "update" | "enable";
}): Promise<void> {
  const detail = {
    serverId: input.serverId,
    previousHostKeySha256: input.previousHostKeySha256,
    hostKeySha256: input.hostKeySha256,
    storageNodesUpdated: input.storageNodesUpdated ?? 0,
    via: input.via,
  };
  if (input.session?.userId) {
    await auditUserAction(input.session.userId, "server.host_key.retrust", detail, "WARNING", input.teamId ?? input.session.currentTeamId);
  } else {
    await auditSystemAction("server.host_key.retrust", detail, "WARNING", input.teamId);
  }
}

/**
 * Ask the host for its current SSH key and, once the operator has confirmed
 * that exact fingerprint, replace the saved pin on the server and on the
 * storage nodes that use the same endpoint.
 *
 * Without `approvedHostKeySha256` (or when it is not what the host presents
 * now) nothing is written: `SshHostKeyApprovalRequiredError` carries the old
 * and the new fingerprint for the confirmation step.
 */
export async function reverifyServerHostKey(
  serverId: string,
  session?: TeamSession | null,
  approvedHostKeySha256?: string | null,
): Promise<HostKeyReverifyResult> {
  return withServerLifecycleLock(serverId, async () => {
    const t = await serviceT();
    const current = await findServerProfileForSession(serverId, session);
    if (!current) throw new NotFoundError(t("backend.server.nodeNotFound"));
    const endpoint = hostKeyEndpoint(current);
    if (!endpoint) throw new ValidationError(t("backend.ssh.hostKeyReverifyNoSshEndpoint"));

    const previous = canonicalHostKeyFingerprint(current.hostKeySha256);
    const live = (await probeSshHostKey(endpoint)).fingerprint;
    if (previous && live === previous) {
      return { previousHostKeySha256: previous, hostKeySha256: live, changed: false, storageNodesUpdated: 0 };
    }
    const approved = canonicalHostKeyFingerprint(approvedHostKeySha256);
    if (!approved || approved !== live) throw new SshHostKeyApprovalRequiredError(live, previous);

    let storageNodesUpdated = 0;
    try {
      storageNodesUpdated = await prisma.$transaction(async (tx) => {
        // The row must still be the one that was probed: an edit to the endpoint in between means another host.
        await tx.server.update({ where: probeEndpointWhere(current, current.enabled), data: { hostKeySha256: live } });
        const nodes = await tx.storageNode.updateMany({
          where: boundStorageNodeWhere(current, endpoint.port),
          data: { hostKeySha256: live, healthStatus: "UNKNOWN", lastHealthCheckAt: null, lastHealthError: null, lastHealthLatencyMs: null },
        });
        return nodes.count;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new ConflictError(t("backend.command.connectionChanged"));
      }
      throw error;
    }

    await auditHostKeyRetrust({
      session, serverId, teamId: current.teamId,
      previousHostKeySha256: previous, hostKeySha256: live, storageNodesUpdated, via: "reverify",
    });
    return { previousHostKeySha256: previous, hostKeySha256: live, changed: true, storageNodesUpdated };
  });
}
