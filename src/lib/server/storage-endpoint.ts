import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";

type BoundEndpoint = { teamId: string | null; hostKeySha256: string | null };

export function isServerStorageEndpoint(
  server: BoundEndpoint & { host: string; port: number; operatingSystem: string },
  node: BoundEndpoint & { host: string | null; port: number | null },
) {
  if (node.teamId !== server.teamId || (node.host != null && node.host.toLowerCase() !== server.host.toLowerCase())) {
    return false;
  }
  // Windows stores the profile's verified OpenSSH port on the bound node. The
  // server's own port is RDP. An override trusting another SSH key is a separate endpoint.
  if (server.operatingSystem === "WINDOWS") {
    return Boolean(server.hostKeySha256) && (!node.hostKeySha256 || node.hostKeySha256 === server.hostKeySha256);
  }
  return node.port == null || node.port === server.port;
}

export function matchesReloadEndpoint(
  server: Parameters<typeof isServerStorageEndpoint>[0] & { id: string; username: string },
  node: Parameters<typeof isServerStorageEndpoint>[1] & { serverId: string | null; username: string | null; driver: string },
) {
  return node.serverId === server.id && server.operatingSystem !== "WINDOWS"
    && findStorageDriverCapabilities(node.driver)?.serverBinding === "ssh"
    && isServerStorageEndpoint(server, node) && (node.username ?? server.username) === server.username
    && (!node.host || !node.hostKeySha256 || node.hostKeySha256 === server.hostKeySha256);
}

/** A storage URL may survive an interrupted gateway uninstall. */
export function hasPublishedGateway(node?: { driver: string; directAccessMode?: string; publicBaseUrl?: string | null } | null) {
  return Boolean(node?.publicBaseUrl && node.directAccessMode !== "PROXY"
    && findStorageDriverCapabilities(node.driver)?.supportsDirectAccess);
}
