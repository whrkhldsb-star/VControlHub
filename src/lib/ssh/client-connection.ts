import { isIP } from "node:net";
import { Client, type ConnectConfig } from "ssh2";
import { config as appConfig } from "@/lib/config/env";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isBlockedIpAddress } from "@/lib/security/ip-blocklist";
import { resolveOutboundAddresses } from "@/lib/security/outbound-dns";
import { getSshEnforceHostKeyPin } from "@/lib/settings/cached-flags";
import type { AgentIdentity } from "./agent-transport";
import { canonicalHostKeyFingerprint } from "./fingerprint";
import { decryptServerPassword, decryptStoredSshKey, type StoredSshKey } from "@/lib/ssh/ssh-key-crypto";
import { HostKeyNotPinnedError } from "./refusals";

export type SshConnectionParams = {
  signal?: AbortSignal;
  host: string;
  /** Resolved public IP pinned for customer-added servers (keeps `host` as the logical DB hostname). */
  connectHost?: string;
  /** Resolve and pin `host` to a public IP before dialing (blocks DNS rebinding on customer servers). */
  pinCustomerHost?: boolean;
  port: number;
  username: string;
  privateKey?: string;
  passphrase?: string;
  password?: string;
  hostKeySha256?: string | null;
  /** Credential verification must perform a new SSH handshake. */
  freshConnection?: boolean;
  /** Capture the remote SHA256 host key hash during TOFU discovery. */
  onHostKeySha256?: (fingerprint: string) => void;
  /** Abort immediately after host-key capture so first-contact TOFU never sends credentials. */
  rejectUnknownHostKeyAfterCapture?: boolean;
  /** When true, reject connection if hostKeySha256 is not pinned.
   *  The fingerprint is still captured via onHostKeySha256 before rejection. */
  enforceHostKeyPin?: boolean;
  /** Agent transport fallback used when no SSH credential is stored. */
  agentServerId?: string;
  /** Server identity captured when loading a tenant-authorized operation. */
  expectedIdentity?: AgentIdentity & { serverId: string };
};

export function usesAgentOnly(input: SshConnectionParams) {
  return Boolean(input.agentServerId && !input.privateKey && !input.password);
}

/**
 * Strip the optional `SHA256:` prefix from an OpenSSH fingerprint so the raw
 * base64 digest can be compared with ssh2's hostkey.format().digest output.
 * (The inverse of `canonicalHostKeyFingerprint` in ./host-key, which keeps the
 * prefix — same old name, opposite behaviour, hence the split names.)
 */
export function stripHostKeyFingerprintPrefix(fingerprint?: string | null): string | null {
 const value = canonicalHostKeyFingerprint(fingerprint);
 if (!value) return null;
 return value.replace(/^SHA256:/i, "");
}

function standardSha256Fingerprint(hexDigest: string): string | null {
 const normalized = hexDigest.trim();
 if (!/^[a-f0-9]{64}$/i.test(normalized)) return null;
 return Buffer.from(normalized, "hex").toString("base64").replace(/=+$/, "");
}

const PIN_CUSTOMER_HOST_SYMBOL = Symbol("vch.pinCustomerHost");
type PinnedConnectConfig = ConnectConfig & { [PIN_CUSTOMER_HOST_SYMBOL]?: boolean };

export function createSshConfig(input: SshConnectionParams): ConnectConfig {
 const expectedHostKey = stripHostKeyFingerprintPrefix(input.hostKeySha256);
 if (input.enforceHostKeyPin && !expectedHostKey && !(input.onHostKeySha256 && input.rejectUnknownHostKeyAfterCapture)) {
   throw new HostKeyNotPinnedError();
 }
 const config: PinnedConnectConfig = {
  host: input.connectHost ?? input.host,
  port: input.port,
  username: input.username,
  readyTimeout: 15000,
  timeout: 10000,
  // Pooled connections idle up to the pool timeout. Without keepalives one
  // that a NAT or firewall dropped silently was found dead only by the next
  // request, which stalled until TCP gave up (often 15 minutes or more): the
  // file manager or a health sample looked hung. ssh2 closes a connection
  // that misses this many keepalives, and the pool then replaces it.
  keepaliveInterval: appConfig.ssh.keepaliveIntervalMs,
  keepaliveCountMax: appConfig.ssh.keepaliveCountMax,
 };

 if (input.privateKey) {
   config.privateKey = input.privateKey;
   if (input.passphrase) config.passphrase = input.passphrase;
 } else if (input.password) {
  config.password = input.password;
 }

 const enforceHostKeyPin = input.enforceHostKeyPin ?? getSshEnforceHostKeyPin();
 const needsVerifier = expectedHostKey || input.onHostKeySha256 || enforceHostKeyPin;
 if (needsVerifier) {
  config.hostHash = "sha256";
  config.hostVerifier = (hashedKey: string) => {
   const actualHex = hashedKey.trim();
   const actualStandard = standardSha256Fingerprint(actualHex);
   input.onHostKeySha256?.(`SHA256:${actualStandard ?? actualHex}`);
   if (expectedHostKey) {
    // ssh2 supplies a hex digest, while OpenSSH/cloud consoles use the
    // standard unpadded Base64 SHA256 fingerprint. The server form takes the
    // fingerprint as free text, so a pin may be written either way.
    return expectedHostKey === (actualStandard ?? actualHex) || expectedHostKey.toLowerCase() === actualHex.toLowerCase();
   }
   // No pinned key — if enforceHostKeyPin is set, reject to force
   // explicit approval. Otherwise accept (backward-compatible TOFU).
   if (enforceHostKeyPin) return false;
   return !input.rejectUnknownHostKeyAfterCapture;
  };
 }

 if (input.pinCustomerHost && !input.connectHost) {
   config[PIN_CUSTOMER_HOST_SYMBOL] = true;
 }
 return config;
}

/** Public SSH connect-config builder (host-key pin/TOFU handled inside createSshConfig). */
export function createVerifiedSshConfig(input: SshConnectionParams): ConnectConfig {
  return createSshConfig(input);
}

export async function resolveDialParams(input: SshConnectionParams): Promise<SshConnectionParams> {
  if (input.pinCustomerHost && !input.connectHost) {
    return { ...input, connectHost: await resolvePinnedCustomerSshHost(input.host) };
  }
  return input;
}

const closedClients = new WeakSet<Client>();

export function assertSshClientOpen(client: Client) {
  if (closedClients.has(client)) throw new Error("SSH connection closed before use");
}

export async function connectSsh(config: ConnectConfig | SshConnectionParams, signal?: AbortSignal): Promise<Client> {
  const resolved =
    "pinCustomerHost" in config && config.pinCustomerHost && !config.connectHost
      ? await resolveDialParams(config as SshConnectionParams)
      : config;
  const connectConfig: PinnedConnectConfig =
    "hostKeySha256" in resolved || "enforceHostKeyPin" in resolved || "onHostKeySha256" in resolved || "connectHost" in resolved || "pinCustomerHost" in resolved
      ? createSshConfig(resolved as SshConnectionParams)
      : { ...resolved };
  if ((resolved as PinnedConnectConfig)[PIN_CUSTOMER_HOST_SYMBOL] && typeof connectConfig.host === "string") {
    connectConfig.host = await resolvePinnedCustomerSshHost(connectConfig.host);
    delete connectConfig[PIN_CUSTOMER_HOST_SYMBOL];
  }
  return new Promise((resolve, reject) => {
    const client = new Client();
    // Pooled connections multiplex concurrent operations, each registering its
    // own close/end/error listeners (removed on settle — see
    // execCommandOnClient). The default 10-listener cap produces spurious
    // MaxListenersExceededWarning noise from ~4 concurrent commands.
    client.setMaxListeners(0);
    const timeout = connectConfig.readyTimeout && connectConfig.readyTimeout > 0 ? connectConfig.readyTimeout : 15_000;
    const timer = setTimeout(() => {
      const error: NodeJS.ErrnoException = new Error("SSH handshake timed out");
      error.code = "ETIMEDOUT";
      fail(error);
    }, timeout);
    let settled = false;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      client.off("ready", ready);
      client.off("error", fail);
      client.off("end", disconnected);
      client.off("close", disconnected);
    };
    const ready = () => {
      if (settled) return;
      cleanup();
      // The transport can finish in the same turn as ready, before any awaiting caller runs.
      const closed = () => { closedClients.add(client); };
      client.once("end", closed);
      client.once("close", closed);
      client.on("error", closed);
      resolve(client);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      cleanup();
      client.on("error", () => {});
      reject(error);
      client.destroy();
    };
    const disconnected = () => fail(new Error("SSH connection closed before handshake completed"));
    const abort = () => fail(signal?.reason);
    client.once("ready", ready);
    client.once("error", fail);
    client.once("end", disconnected);
    client.once("close", disconnected);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      client.connect(connectConfig);
    } catch (error) {
      fail(error);
    }
  });
}

export async function resolvePinnedCustomerSshHost(host: string): Promise<string> {
  const trimmed = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!trimmed) throw new ForbiddenError(t("backend.server.localHostPlatformOnly"));
  if (isIP(trimmed) !== 0) {
    if (isBlockedIpAddress(trimmed, false)) {
      throw new ForbiddenError(t("backend.server.localHostPlatformOnly"));
    }
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal")) {
    throw new ForbiddenError(t("backend.server.localHostPlatformOnly"));
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolveOutboundAddresses(lower, AbortSignal.timeout(5_000));
  } catch {
    throw new ForbiddenError(t("backend.server.localHostPlatformOnly"));
  }
  if (!addresses.length || addresses.some(({ address }) => !isIP(address) || isBlockedIpAddress(address, false))) {
    throw new ForbiddenError(t("backend.server.localHostPlatformOnly"));
  }
  return addresses[0]!.address;
}

/** Build SSH connection params from a Server + SshKey record */
export async function buildSshParamsFromServer(server: {
  /**
   * Every field below is required on purpose: a projection that left one out
   * still compiled and silently took another path — without operatingSystem a
   * Windows node was treated as Linux, without connectionType a key-based
   * server fell into the password branch with no password, without
   * managementMode/id an Agent-managed server was dialled over SSH, and
   * without hostKeySha256 the saved pin was not checked.
   */
  teamId?: string | null;
  origin?: string | null;
  agentTokenHash?: string | null;
  operatingSystem: string;
  host: string;
  port: number;
  username: string;
  connectionType: string;
  sshKeyId: string | null;
  password: string | null;
  hostKeySha256: string | null;
  id: string;
  managementMode: string;
}, sshKey?: StoredSshKey | null, expectedTeamId?: string | null): Promise<SshConnectionParams> {
  if (server.operatingSystem === "WINDOWS") throw new BusinessError(t("backend.server.linuxOnly"));
  if (expectedTeamId !== undefined && server.teamId !== expectedTeamId) throw new BusinessError(t("backend.command.connectionChanged"));
  // Customer-added servers resolve and pin their public IP at connect time so
  // DNS rebinding after creation cannot steer SSH connections to loopback/LAN/metadata.
  // Keep `host` as the persisted DB hostname so endpoint verification queries still match.
  const isCustomer = server.origin === "CUSTOMER";
  const connectHost =
    isCustomer && server.managementMode !== "AGENT"
      ? await resolvePinnedCustomerSshHost(server.host)
      : undefined;
  const base = {
    enforceHostKeyPin: true,
    ...(expectedTeamId !== undefined && { expectedIdentity: { serverId: server.id, teamId: expectedTeamId, tokenHash: server.agentTokenHash ?? null, endpoint: { host: server.host, port: server.port, username: server.username, hostKeySha256: server.hostKeySha256 } } }),
    host: server.host,
    ...(connectHost ? { connectHost } : {}),
    ...(isCustomer ? { pinCustomerHost: true } : {}),
    port: server.port,
    username: server.username,
    hostKeySha256: server.hostKeySha256 ?? null,
    ...(server.managementMode === "AGENT" && server.id ? { agentServerId: server.id } : {}),
  };
  // Legacy/internal projections may omit connectionType; infer from the bound
  // key id only for compatibility. Persisted Server rows always provide it.
  const connectionType = server.connectionType ?? (server.sshKeyId ? "SSH_KEY" : "PASSWORD");
  if (connectionType === "SSH_KEY") {
    return { ...base, ...decryptStoredSshKey(sshKey, server.teamId) };
  }
  if (connectionType === "PASSWORD") {
    return {
      ...base,
      ...(server.password ? { password: decryptServerPassword(server.password) } : {}),
    };
  }
  throw new BusinessError(t("backend.server.unsupportedSshConnectionType", { connectionType }));
}
