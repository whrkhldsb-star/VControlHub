/**
 * Unified "load a Server and build its SSH connection params" step.
 *
 * Three modules previously each inlined this lookup and threw three
 * different error types for the same condition (BusinessError /
 * ValidationError / raw Error → 500). Linux operations share one connection
 * builder; SFTP also supports Windows' separately configured OpenSSH endpoint.
 */
import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import type { SshEndpointIdentity } from "./server-connection-select";
import { prisma } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";

import { buildSshParamsFromServer, resolveRemoteHomeDirectory, type SshConnectionParams } from "./client";
import { createLogger } from "@/lib/logging";

const logger = createLogger("ssh-server-target");

/** The prisma projection every SSH-target consumer needs. */
const SSH_SERVER_SELECT = {
  id: true,
  teamId: true,
  // buildSshParamsFromServer / resolveStorageSshCredentials pin a customer-added
  // host to its resolved public IP only when they can see origin === "CUSTOMER".
  // Without it every SFTP/Docker/quick-service connection dialled the hostname
  // as stored, so a customer re-pointing its DNS reached loopback/LAN targets.
  origin: true,
  name: true,
  host: true,
  port: true,
  username: true,
  enabled: true,
  operatingSystem: true,
  connectionType: true,
  password: true,
  managementMode: true,
  agentTokenHash: true,
  hostKeySha256: true,
  sshKeyId: true,
  sshKey: { select: { teamId: true, privateKey: true, passphrase: true } },
} as const;

export type SshServerRow = {
  id: string;
  teamId: string | null;
  origin: string | null;
  name: string;
  host: string;
  port: number;
  username: string;
  enabled: boolean;
  operatingSystem: string;
  connectionType: string;
  password: string | null;
  managementMode: string;
  agentTokenHash: string | null;
  hostKeySha256: string | null;
  sshKeyId: string | null;
  sshKey: { teamId: string | null; privateKey: string | null; passphrase: string | null } | null;
};

export type SshServerTarget = {
  server: SshServerRow;
  ssh: SshConnectionParams;
};

/**
 * Resolve the credential presence a direct (non-agent) connection needs.
 * Agent-managed servers have no local credential by design and skip both
 * checks; consumers that only route agent traffic stay agnostic.
 */
export function assertDirectCredentialsConfigured(server: SshServerRow): void {
  const agentManaged = server.managementMode === "AGENT";
  if (!agentManaged) {
    if (server.connectionType === "SSH_KEY" && !server.sshKey?.privateKey) {
      throw new BusinessError(t("backend.ssh.keyNotConfigured"));
    }
    if (server.connectionType === "PASSWORD" && !server.password) {
      throw new BusinessError(t("backend.ssh.passwordNotConfigured"));
    }
  }
}

/**
 * Load one server by id, require it to exist and be enabled, and build the
 * decrypted SSH connection params. Throws typed BusinessErrors so API routes
 * surface 4xx with actionable copy instead of a generic 500.
 */
export async function loadEnabledServerForSsh(serverId: string, expectedTeamId?: string | null, expectedEndpoint?: SshEndpointIdentity): Promise<SshServerTarget> {
  const { server } = await loadEnabledServerRef(serverId, expectedTeamId, expectedEndpoint);
  return buildServerSshTarget(server, expectedTeamId);
}

async function buildServerSshTarget(server: SshServerRow, expectedTeamId?: string | null): Promise<SshServerTarget> {
  if (server.managementMode !== "AGENT" && !server.hostKeySha256?.trim()) throw new BusinessError(t("backend.ssh.hostKeyNotPinned"));
  const ssh = await buildSshParamsFromServer(server, server.sshKey, expectedTeamId);
  return { server, ssh };
}

/**
 * The real home of the SSH account, asked of the host once per ten minutes.
 * A restricted account must have a verified authorization root.
 */
const HOME_CACHE_MS = 10 * 60_000;
const HOME_CACHE_MAX = 500;
const homeCache = new Map<string, { home: string; at: number }>();

async function resolveLinuxHomeRoot(serverId: string, ssh: SshServerTarget["ssh"]): Promise<string | null> {
  const key = JSON.stringify([serverId, ssh.expectedIdentity?.teamId, ssh.expectedIdentity?.tokenHash, ssh.host, ssh.port, ssh.username, ssh.hostKeySha256, Boolean(ssh.agentServerId && !ssh.privateKey && !ssh.password)]);
  const cached = homeCache.get(key);
  if (cached && Date.now() - cached.at < HOME_CACHE_MS) return cached.home;
  try {
    const home = await resolveRemoteHomeDirectory(ssh);
    if (homeCache.size >= HOME_CACHE_MAX) homeCache.delete(homeCache.keys().next().value!);
    homeCache.set(key, { home, at: Date.now() });
    return home;
  } catch (error) {
    ssh.signal?.throwIfAborted();
    logger.warn("sftp home directory lookup failed", error, { serverId });
    return null;
  }
}

/** Windows file access uses OpenSSH credentials, never the RDP endpoint. */
export async function loadEnabledServerForSftp(serverId: string, expectedTeamId?: string | null, expectedEndpoint?: SshEndpointIdentity, signal?: AbortSignal): Promise<SshServerTarget & { rootPath: string; homeVerified?: boolean }> {
  signal?.throwIfAborted();
  const { server } = await loadEnabledServerRef(serverId, expectedTeamId, expectedEndpoint);
  if (server.operatingSystem !== "WINDOWS") {
    assertDirectCredentialsConfigured(server);
    const target = await buildServerSshTarget(server, expectedTeamId);
    if ((!target.ssh.agentServerId || target.ssh.password || target.ssh.privateKey) && !target.ssh.hostKeySha256?.trim()) {
      throw new BusinessError(t("backend.ssh.hostKeyNotPinned"));
    }
    const ssh = { ...target.ssh, signal };
    const home = await resolveLinuxHomeRoot(server.id, ssh);
    return {
      ...target,
      ssh,
      rootPath: home ?? "/", homeVerified: home !== null,
    };
  }

  const node = await prisma.storageNode.findUnique({
    where: { serverId },
    select: { teamId: true, driver: true, basePath: true, host: true, port: true, username: true, hostKeySha256: true },
  });
  if (!node || findStorageDriverCapabilities(node.driver)?.serverBinding !== "ssh") {
    throw new BusinessError(t("backend.server.windowsStorageRequiresSftp"));
  }
  const ssh = resolveStorageSshCredentials({ ...node, server });
  if (!ssh.hostKeySha256?.trim()) throw new BusinessError(t("backend.ssh.hostKeyNotPinned"));
  return { server, ssh: { ...ssh, signal, enforceHostKeyPin: true }, rootPath: node.basePath };
}

/**
 * Credential-free variant for consumers that only need the server row
 * (scope descriptors, display metadata): same typed existence/enabled
 * errors, no decryption work.
 */
export async function loadEnabledServerRef(
  serverId: string,
  expectedTeamId?: string | null,
  expectedEndpoint?: SshEndpointIdentity,
): Promise<{ server: SshServerRow }> {
  const server = (await prisma.server.findUnique({
    where: { ...expectedEndpoint, id: serverId, ...(expectedTeamId !== undefined && { teamId: expectedTeamId }) },
    select: SSH_SERVER_SELECT,
  })) as SshServerRow | null;
  if (!server) {
    throw new BusinessError(t("backend.ssh.serverNotFound", { serverId }));
  }
  if (!server.enabled) {
    throw new BusinessError(t("backend.ssh.serverDisabled", { name: server.name }));
  }
  return { server };
}
