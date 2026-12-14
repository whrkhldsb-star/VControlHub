import { sshBoundDrivers } from "@/lib/storage/drivers/capabilities";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import { DIRECT_GATEWAY_DEFAULT_PORT } from "./direct-gateway";

export type DirectGatewaySession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

export async function loadServerForDirectGateway(
  serverId: string,
  session?: DirectGatewaySession | null,
  db: Prisma.TransactionClient = prisma,
) {
  const include = {
    sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
    storageNode: {
      select: {
        id: true,
        basePath: true,
        teamId: true,
        driver: true,
        host: true,
        hostKeySha256: true,
        port: true,
        username: true,
        fileEntries: { select: { id: true }, take: 1 },
        mediaItems: { select: { id: true }, take: 1 },
      },
    },
  } as const;
  if (session) {
    return db.server.findFirst({
      where: { id: serverId, ...serverProfileTeamWhere(session) },
      include,
    });
  }
  return db.server.findUnique({
    where: { id: serverId },
    include,
  });
}

export async function clearDirectGatewayDbState(serverId: string, confirmedStopVersion?: number) {
  await prisma.server.update({
    where: { id: serverId },
    data: {
      fileProxyPort: 0, publicUrl: null,
      // Mark a legacy deployment stopped only after its remote check succeeds.
      ...(confirmedStopVersion !== undefined ? { directGatewayKeyVersion: confirmedStopVersion } : {}),
    },
  });
  await prisma.storageNode.updateMany({
    where: { serverId },
    data: { directAccessMode: "PROXY", publicBaseUrl: null },
  });
}

export async function markDirectGatewayEnabledDb(input: {
  serverId: string;
  keyVersion: number;
  publicBaseUrl: string;
}) {
  await prisma.server.update({
    where: { id: input.serverId },
    data: {
      fileProxyPort: DIRECT_GATEWAY_DEFAULT_PORT,
      publicUrl: input.publicBaseUrl,
      // The gateway just installed verifies with this server's own key: sign its links with that key from now on.
      directGatewayKeyVersion: input.keyVersion,
    },
  });
  await prisma.storageNode.updateMany({
    where: {
      serverId: input.serverId,
      driver: { in: sshBoundDrivers },
    },
    data: {
      directAccessMode: "AUTO",
      publicBaseUrl: input.publicBaseUrl,
      directAccessExpiresSeconds: 300,
    },
  });
}

export type GatewayOptions = {
  expectedTeamId?: string | null;
  serverId: string;
  enabled: boolean;
  session?: DirectGatewaySession | null;
  bestEffort?: boolean;
  publicProtocol?: "http" | "https";
  /**
   * Listen address on the remote node.
   * Prefer publicListen for product path; bindAddress is the low-level override.
   */
  bindAddress?: string;
  /**
   * When enabling: if true (default), bind 0.0.0.0 so publicUrl is reachable.
   * If false, bind 127.0.0.1 (requires reverse proxy / VPN).
   */
  publicListen?: boolean;
  /** Skip control-plane public health probe (tests only). */
  skipPublicHealthProbe?: boolean;
  /**
   * When publicProtocol=https, install Caddy reverse-proxy automatically
   * (default true). Set false only for advanced manual TLS setups.
   */
  autoReverseProxy?: boolean;
  /** HTTPS public hostname; empty uses server.host (IP). */
  publicDomain?: string | null;
};

export type GatewayServer = NonNullable<Awaited<ReturnType<typeof loadServerForDirectGateway>>>;
