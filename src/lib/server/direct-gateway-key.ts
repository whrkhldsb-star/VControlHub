import { createHmac } from "node:crypto";

/**
 * The key a managed server's direct-download gateway verifies links with.
 *
 * The hub has one configured secret (`STORAGE_DIRECT_ACCESS_SECRET`). Handing
 * that same secret to every gateway meant that root on any one managed server,
 * a customer's own VPS included, could sign links for every other server's
 * gateway. Each gateway installed since therefore receives a key derived from
 * the secret and the server's id: knowing one server's key says nothing about
 * another's, and the hub signs each server's links with that server's key.
 *
 * Gateways installed before this change still hold the shared secret; the
 * server row records which key its gateway runs (`directGatewayKeyVersion`),
 * and enabling the gateway again moves it to its own key.
 */
export const DIRECT_GATEWAY_KEY_SHARED = 1;
export const DIRECT_GATEWAY_KEY_PER_SERVER = 2;
// First generation installed with a Windows-specific key derivation domain.
export const DIRECT_GATEWAY_KEY_WINDOWS = 3;

export function firstDirectGatewayKeyVersion(operatingSystem?: string) {
  return operatingSystem === "WINDOWS" ? DIRECT_GATEWAY_KEY_WINDOWS : DIRECT_GATEWAY_KEY_PER_SERVER;
}

// Gateways of the first per-server key generation (2 on Linux, 3 on Windows) were installed by releases whose uninstaller
// did not verify the remote shutdown. Such a gateway runs on its host until it is reinstalled, whatever release the hub
// runs: it may outlive its public markers, so its stop is always verified (and a verified stop moves the key on).
export function gatewayPredatesVerifiedUninstall(server: { operatingSystem?: string; directGatewayKeyVersion?: number }) {
  const version = server.directGatewayKeyVersion ?? DIRECT_GATEWAY_KEY_SHARED;
  return version >= DIRECT_GATEWAY_KEY_PER_SERVER && version <= firstDirectGatewayKeyVersion(server.operatingSystem);
}

/** A failed install, or an uninstall that did not verify the remote shutdown, may have cleared both public markers. */
export function mayHaveManagedGateway(server: { operatingSystem: string; directGatewayKeyVersion: number;
  fileProxyPort: number; publicUrl: string | null; directGatewayDesiredEnabled: boolean }) {
  return server.fileProxyPort > 0 || Boolean(server.publicUrl) || server.directGatewayDesiredEnabled || gatewayPredatesVerifiedUninstall(server);
}

export function deriveDirectGatewayServerKey(
  secret: string,
  serverId: string,
  keyVersion = DIRECT_GATEWAY_KEY_PER_SERVER,
  operatingSystem = "LINUX",
): string {
  if (!secret) throw new Error("Direct gateway secret is required");
  if (!serverId) throw new Error("Server id is required to derive a direct gateway key");
  const domain = operatingSystem === "WINDOWS" ? `v${keyVersion}:windows` : `v${keyVersion}`;
  return createHmac("sha256", secret).update(`vcontrolhub-direct-gateway:${domain}:${serverId}`).digest("hex");
}

/**
 * The key the hub signs links for this gateway with: its own key, or the shared secret, which a gateway installed with
 * it (generation 1) holds on its host until it is reinstalled.
 */
export function directGatewaySigningKey(secret: string, gateway: { serverId: string | null; keyVersion: number; operatingSystem?: string }): string {
  if (gateway.keyVersion >= DIRECT_GATEWAY_KEY_PER_SERVER && gateway.serverId) {
    return deriveDirectGatewayServerKey(secret, gateway.serverId, gateway.keyVersion, gateway.operatingSystem);
  }
  return secret;
}
