import { findStorageDriverCapabilities, sshBoundDrivers } from "@/lib/storage/drivers/capabilities";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { isServerStorageEndpoint } from "./storage-endpoint";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { buildSshParamsFromServer, execRemoteCommand, writeRemoteFile } from "@/lib/ssh/client";
import { decryptServerPassword, SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import {
  buildDirectGatewayPublicBaseUrl,
  buildInstallDirectGatewayCommand,
  buildUninstallDirectGatewayCommand,
  DIRECT_GATEWAY_DEFAULT_PORT,
  DIRECT_GATEWAY_HTTPS_PUBLIC_PORT,
} from "./direct-gateway";
import { deriveDirectGatewayServerKey, firstDirectGatewayKeyVersion, needsLegacyGatewayStop } from "./direct-gateway-key";
import { buildInstallWindowsDirectGatewayCommand, buildPrepareWindowsDirectGatewayCommand, buildUninstallWindowsDirectGatewayCommand, buildWindowsDirectGatewaySource, WINDOWS_GATEWAY_SCRIPT_NAME } from "./windows-direct-gateway";
import { getErrorMessage, safeRevalidatePath } from "./service-internals";
import { t } from "@/lib/i18n/service-translations";
import { fetchWithPinnedDns } from "@/lib/security/pinned-fetch";
import { readResponseTextLimited } from "@/lib/http/response-body";
import { assertPublicBaseUrlResolvesPublic } from "@/lib/storage/direct-access-url";

const PUBLIC_HEALTH_TIMEOUT_MS = config.test.isVitest ? 400 : 8_000;
const PUBLIC_HEALTH_ATTEMPTS = config.test.isVitest ? 1 : 4;
const PUBLIC_HEALTH_RETRY_MS = config.test.isVitest ? 0 : 1_200;

export function getConfiguredDirectAccessSecret() {
  const secret = config.auth.storageGatewaySecret ?? "";
  if (!secret) {
    throw new ValidationError(
      apiCopy("apiCopy.storage.direct.access.secret.is.not.configured.cannot.enable.tar.a6c59b3a"),
    );
  }
  return secret;
}

/**
 * Resolve bind for remote install.
 * - explicit bindAddress wins
 * - publicListen=true → 0.0.0.0 (browser can reach publicUrl)
 * - publicListen=false → loopback (needs reverse proxy / VPN)
 * - default when enabling: publicListen true so AUTO direct actually works
 */

/** Optional HTTPS public hostname. Empty/null → use server.host (IP or DNS already on the node). */
export function normalizeDirectGatewayPublicDomain(
  value: string | null | undefined,
): string | null {
  const raw = (value ?? "").trim().toLowerCase();
  if (!raw) return null;
  // strip scheme/path if user pasted a URL
  let host = raw;
  try {
    if (raw.includes("://")) {
      host = new URL(raw).hostname;
    } else {
      host = raw.split("/")[0]?.split(":")[0] ?? raw;
    }
  } catch {
    host = raw.split("/")[0]?.split(":")[0] ?? raw;
  }
  host = host.replace(/\.+$/, "");
  if (!host || host.length > 253) {
    throw new ValidationError(t("backend.server.invalidDirectDomain"));
  }
  // basic hostname / IP chars
  if (!/^[a-z0-9.:\-]+$/i.test(host) || host.includes("..")) {
    throw new ValidationError(t("backend.server.invalidDirectDomain"));
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new ValidationError(t("backend.server.directDomainNotLocalhost"));
  }
  return host;
}

export function resolveDirectGatewayBindAddress(input: {
  bindAddress?: string;
  publicListen?: boolean;
}): string {
  if (input.bindAddress?.trim()) return input.bindAddress.trim();
  if (input.publicListen === false) return "127.0.0.1";
  return "0.0.0.0";
}

/** Probe the *public* entry used by browsers (not only remote loopback health). */
export async function probePublicDirectGatewayHealth(
  publicBaseUrl: string,
  options: { timeoutMs?: number; attempts?: number } = {},
): Promise<{ ok: boolean; error?: string; status?: number }> {
  const timeoutMs = options.timeoutMs ?? PUBLIC_HEALTH_TIMEOUT_MS;
  const attempts = options.attempts ?? PUBLIC_HEALTH_ATTEMPTS;
  let lastError = "unreachable";
  let lastStatus: number | undefined;

  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const healthUrl = new URL(
        "/__vch_health",
        publicBaseUrl.endsWith("/") ? publicBaseUrl : `${publicBaseUrl}/`,
      );
      // The address comes from the node's host or a domain the operator typed: it is resolved, refused unless
      // public, and the connection is pinned to what was checked, as for the health check behind every direct link.
      // A gateway on a bare IP answers with a self-signed certificate; nothing secret is sent and only the status
      // and the two-letter body are read.
      const response = await fetchWithPinnedDns(
        healthUrl,
        { method: "GET", redirect: "manual", signal: controller.signal },
        { allowUntrustedCertificate: healthUrl.protocol === "https:", connectTimeoutMs: timeoutMs },
      );
      lastStatus = response.status;
      if (response.status === 200) {
        const body = (await readResponseTextLimited(response, 256)).trim();
        if (body === "ok") {
          return { ok: true, status: 200 };
        }
        lastError = `unexpected body ${JSON.stringify(body.slice(0, 80))}`;
      } else {
        await response.body?.cancel().catch(() => undefined);
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = getErrorMessage(error);
    } finally {
      clearTimeout(timer);
    }
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, PUBLIC_HEALTH_RETRY_MS));
    }
  }

  return { ok: false, error: lastError, status: lastStatus };
}

type DirectGatewaySession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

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

async function clearDirectGatewayDbState(serverId: string, confirmedStopVersion?: number) {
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

async function markDirectGatewayEnabledDb(input: {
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

type GatewayOptions = {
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

type GatewayServer = NonNullable<Awaited<ReturnType<typeof loadServerForDirectGateway>>>;

export function removeDeletedServerGateway(server: GatewayServer) {
  return applyGatewayState({ serverId: server.id, enabled: false, bestEffort: true }, server, true);
}

export async function applyServerDirectGatewayState(input: GatewayOptions) {
  return withServerLifecycleLock(input.serverId, () => applyServerDirectGatewayStateUnderLock(input));
}

export async function applyServerDirectGatewayStateUnderLock(input: GatewayOptions) {
  const server = await loadServerForDirectGateway(input.serverId, input.session);
  if (server && input.expectedTeamId !== undefined && server.teamId !== input.expectedTeamId) {
    throw new NotFoundError(t("backend.server.nodeNotFound"));
  }
  return applyGatewayState(input, server);
}

async function applyGatewayState(input: GatewayOptions, server: GatewayServer | null, deleted = false) {
  const t = await serviceT();
  if (!server) {
    if (input.bestEffort)
      return {
        enabled: false,
        publicBaseUrl: null,
        cleanupSkipped: true,
      };
    throw new NotFoundError(t("backend.server.nodeNotFound"));
  }
  const isLocalHost = /^(127\.0\.0\.1|localhost|::1|0\.0\.0\.0)$/i.test(
    server.host.trim(),
  );
  if (!input.enabled && !deleted && isLocalHost && needsLegacyGatewayStop(server)) {
    throw new BusinessError(t("backend.server.directGatewayOperationFailed"));
  }
  if (input.enabled && isLocalHost) {
    const errorMessage = t("backend.server.localNodeDirectGatewayNotNeeded");
    if (input.bestEffort) {
      return {
        enabled: false,
        publicBaseUrl: null,
        cleanupSkipped: true,
        errorMessage,
      };
    }
    throw new BusinessError(errorMessage);
  }
  const supportsGateway = findStorageDriverCapabilities(server.storageNode?.driver)?.supportsDirectAccess;
  if (input.enabled && (!supportsGateway || !server.storageNode || !isServerStorageEndpoint(server, server.storageNode))) {
    const errorMessage = supportsGateway
      ? t("apiServersFileProxy.endpointMismatch")
      : t("backend.server.directGatewayRequiresSftp");
    if (input.bestEffort) {
      return {
        enabled: false,
        publicBaseUrl: null,
        cleanupSkipped: true,
        errorMessage,
      };
    }
    throw new BusinessError(errorMessage);
  }
  const basePath = server.storageNode?.basePath || "/root";
  const publicProtocol = input.publicProtocol ?? "http";
  const windows = server.operatingSystem === "WINDOWS";
  const keyVersion = Math.max(firstDirectGatewayKeyVersion(server.operatingSystem), server.directGatewayKeyVersion ?? 1);
  if (windows && input.enabled && publicProtocol === "https") {
    throw new ValidationError(t("backend.server.windowsGatewayHttpOnly"));
  }
  // HTTPS product path: auto reverse-proxy on 443 + loopback gateway (no manual Caddy).
  const autoReverseProxy =
    input.enabled &&
    publicProtocol === "https" &&
    !windows &&
    input.autoReverseProxy !== false;
  const publicDomain = normalizeDirectGatewayPublicDomain(input.publicDomain);
  // public URL host: optional domain for HTTPS, otherwise the VPS host/IP.
  const publicHost =
    publicProtocol === "https" && publicDomain ? publicDomain : server.host;
  const publicBaseUrl = buildDirectGatewayPublicBaseUrl({
    host: publicHost,
    port: DIRECT_GATEWAY_DEFAULT_PORT,
    protocol: publicProtocol,
    autoReverseProxy,
    publicPort: autoReverseProxy ? DIRECT_GATEWAY_HTTPS_PUBLIC_PORT : undefined,
  });
  if (input.enabled) {
    // Direct links are only issued for a public address (the link route checks the same thing) and the health probe
    // below fetches this address from the hub. A gateway on a private address was installed, shown as enabled and
    // never used; it is refused before anything is installed.
    try {
      await assertPublicBaseUrlResolvesPublic(publicBaseUrl);
    } catch {
      const errorMessage = t("backend.server.directGatewayAddressNotPublic", { url: publicBaseUrl });
      if (input.bestEffort) {
        return {
          enabled: false,
          publicBaseUrl: null,
          cleanupSkipped: true,
          errorMessage,
        };
      }
      throw new BusinessError(errorMessage);
    }
  }
  // Default: public listen for HTTP direct. HTTPS auto-proxy keeps gateway on loopback.
  const bindAddress = autoReverseProxy
    ? "127.0.0.1"
    : resolveDirectGatewayBindAddress({
        bindAddress: input.bindAddress,
        publicListen: input.enabled ? (input.publicListen ?? true) : false,
      });
  let cleanupSkipped = false;
  let errorMessage: string | null = null;
  /** The install script ran on a Linux node and stopped part-way. */
  let linuxInstallLeftovers = false;
  let ssh: Awaited<ReturnType<typeof buildSshParamsFromServer>>;
  let command: string;
  let commandStdin: string | undefined;
  try {
    if (windows) {
      if (!server.password || !server.storageNode?.username) throw new ValidationError(t("backend.server.windowsGatewayRequiresSftpCredentials"));
      ssh = {
        host: server.host,
        ...(server.origin === "CUSTOMER" ? { pinCustomerHost: true } : {}),
        port: server.storageNode.port ?? 22,
        username: server.storageNode.username,
        password: decryptServerPassword(server.password),
        hostKeySha256: server.hostKeySha256,
        enforceHostKeyPin: true,
      };
      command = input.enabled
        ? buildInstallWindowsDirectGatewayCommand({ publicListen: bindAddress !== "127.0.0.1" })
        : buildUninstallWindowsDirectGatewayCommand();
    } else {
      ssh = await buildSshParamsFromServer(server, server.sshKey, deleted ? undefined : server.teamId);
      if (input.enabled) {
        // The gateway gets a key of its own, never the hub's shared secret (see direct-gateway-key.ts).
        const directSecret = deriveDirectGatewayServerKey(getConfiguredDirectAccessSecret(), input.serverId, keyVersion);
        const usesAgentOnlyTransport = Boolean(ssh.agentServerId && !ssh.privateKey && !ssh.password);
        if (usesAgentOnlyTransport) {
          // Agent-only servers have no SSH channel for stdin piping; keep the Agent job path working.
          command = buildInstallDirectGatewayCommand({
            rootPath: basePath,
            secret: directSecret,
            port: DIRECT_GATEWAY_DEFAULT_PORT,
            bindAddress,
            autoReverseProxy,
            publicPort: autoReverseProxy
              ? DIRECT_GATEWAY_HTTPS_PUBLIC_PORT
              : undefined,
            tlsHost: publicHost,
          });
        } else {
          // Over SSH, pass DIRECT_SECRET over stdin so local users cannot read it from /proc/<pid>/cmdline.
          commandStdin = `${directSecret}\n`;
          command = buildInstallDirectGatewayCommand({
            rootPath: basePath,
            secretFromStdin: true,
            port: DIRECT_GATEWAY_DEFAULT_PORT,
            bindAddress,
            autoReverseProxy,
            publicPort: autoReverseProxy
              ? DIRECT_GATEWAY_HTTPS_PUBLIC_PORT
              : undefined,
            tlsHost: publicHost,
          });
        }
      } else {
        command = `${buildUninstallDirectGatewayCommand()}
test "$(systemctl show -p ActiveState --value vcontrolhub-direct.service)" = inactive`;
      }
    }
  } catch (error) {
    if (!input.bestEffort) throw error;
    return {
      enabled: false,
      publicBaseUrl: null,
      cleanupSkipped: true,
      errorMessage: getErrorMessage(error),
    };
  }
  if (!isLocalHost) {
    // Reserve the deployment before SSH. A lost response or partial install must
    // still block transfer until an operator confirms the gateway has stopped.
    if (input.enabled) {
      await prisma.server.update({
        where: { id: input.serverId, teamId: server.teamId, directGatewayKeyVersion: server.directGatewayKeyVersion },
        data: { directGatewayDesiredEnabled: true },
      });
    }
    try {
      if (windows && input.enabled) {
        const prepared = await execRemoteCommand({ ...ssh, command: buildPrepareWindowsDirectGatewayCommand(), timeout: 30_000 });
        if (prepared.exitCode !== 0) throw new BusinessError(t("backend.server.windowsGatewayPrepareFailed", { details: (prepared.stderr || prepared.stdout).trim().slice(0, 500) }));
        const nativeDir = /^DIRECT_DIR=([A-Za-z]:\\[^\r\n]+)$/m.exec(prepared.stdout)?.[1];
        if (!nativeDir || nativeDir.includes("..") || !/\\VControlHub\\direct-gateway$/i.test(nativeDir)) {
          throw new BusinessError(t("backend.server.windowsGatewayInvalidDir"));
        }
        const remoteScriptPath = `/${nativeDir.replaceAll("\\", "/")}/${WINDOWS_GATEWAY_SCRIPT_NAME}`;
        const gatewaySource = buildWindowsDirectGatewaySource({
          rootPath: basePath, secret: deriveDirectGatewayServerKey(getConfiguredDirectAccessSecret(), input.serverId, keyVersion, "WINDOWS"), publicListen: bindAddress !== "127.0.0.1",
        });
        await writeRemoteFile({ ...ssh, remotePath: remoteScriptPath, content: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(gatewaySource, "utf8")]) });
      }
      const result = await execRemoteCommand({
        ...ssh,
        command,
        ...(commandStdin !== undefined ? { stdin: commandStdin } : {}),
        timeout: 180_000,
      });
      if (result.exitCode !== 0) {
        linuxInstallLeftovers = input.enabled && !windows;
        const diagnostic = (result.stderr || result.stdout).trim().slice(0, 500);
        throw new BusinessError(
          diagnostic
            ? t("backend.server.directGatewayOperationFailedReason", { reason: diagnostic })
            : t("backend.server.directGatewayOperationFailed"),
        );
      }
    } catch (error) {
      if (windows && input.enabled) {
        try { await execRemoteCommand({ ...ssh, command: buildUninstallWindowsDirectGatewayCommand(), timeout: 30_000 }); } catch { /* best effort */ }
      }
      if (linuxInstallLeftovers) {
        // The script starts the gateway unit before the reverse proxy. Stopped part-way (no Caddy package, port 443
        // taken) it left the gateway running and a Caddy unit restarting every three seconds; and a gateway that
        // had been on before is no longer what the database describes.
        try { await execRemoteCommand({ ...ssh, command: buildUninstallDirectGatewayCommand(), timeout: 60_000 }); } catch { /* best effort */ }
        try { await clearDirectGatewayDbState(input.serverId); } catch { /* ignore */ }
      }
      if (!input.bestEffort) throw error;
      errorMessage = getErrorMessage(error);
      cleanupSkipped = true;
    }
  }
  if (input.enabled && cleanupSkipped) {
    // Never leave a false-positive "enabled" row when install failed.
    try {
      await clearDirectGatewayDbState(input.serverId);
    } catch {
      /* ignore */
    }
    return {
      enabled: false,
      publicBaseUrl: null,
      cleanupSkipped,
      errorMessage,
    };
  }

  if (input.enabled) {
    // Install succeeded on-node (loopback health in install script). Now require
    // the *public* entry used by browsers to be reachable from the control plane.
    if (!input.skipPublicHealthProbe && !isLocalHost) {
      const probe = await probePublicDirectGatewayHealth(publicBaseUrl);
      if (!probe.ok) {
        // Roll back remote service + keep DB on relay so AUTO won't pretend.
        try {
          await execRemoteCommand({
            ...ssh,
            command: windows ? buildUninstallWindowsDirectGatewayCommand() : buildUninstallDirectGatewayCommand(),
            timeout: 120_000,
          });
        } catch {
          /* best-effort uninstall */
        }
        try {
          await clearDirectGatewayDbState(input.serverId);
        } catch {
          /* ignore */
        }
        const failMsg = t(
          autoReverseProxy
            ? "backend.server.directGatewayPublicProbeFailedHttps"
            : "backend.server.directGatewayPublicProbeFailedHttp",
          {
            url: `${publicBaseUrl}/__vch_health`,
            error: probe.error ?? t("backend.server.unreachable"),
            port: autoReverseProxy
              ? DIRECT_GATEWAY_HTTPS_PUBLIC_PORT
              : DIRECT_GATEWAY_DEFAULT_PORT,
          },
        );
        if (input.bestEffort) {
          return {
            enabled: false,
            publicBaseUrl: null,
            cleanupSkipped: true,
            errorMessage: failMsg,
            bindAddress,
            publicReachable: false,
          };
        }
        throw new BusinessError(failMsg);
      }
    }

    await markDirectGatewayEnabledDb({
      serverId: input.serverId,
      keyVersion,
      publicBaseUrl,
    });
  } else if (!cleanupSkipped && !deleted) {
    await clearDirectGatewayDbState(input.serverId, needsLegacyGatewayStop(server) ? keyVersion + 1 : undefined);
  }

  safeRevalidatePath("/servers");
  safeRevalidatePath("/storage");
  safeRevalidatePath("/files");
  return {
    enabled: input.enabled ? true : cleanupSkipped,
    publicBaseUrl: input.enabled
      ? publicBaseUrl
      : cleanupSkipped
        ? server.publicUrl
        : null,
    cleanupSkipped,
    errorMessage,
    bindAddress: input.enabled ? bindAddress : undefined,
    publicReachable: input.enabled ? true : undefined,
    autoReverseProxy: input.enabled ? autoReverseProxy : undefined,
    publicProtocol: input.enabled ? publicProtocol : undefined,
    publicDomain: input.enabled ? publicDomain : undefined,
  };
}

export async function setServerDirectGatewayEnabled(
  serverId: string,
  enabled: boolean,
  options: {
    publicProtocol?: "http" | "https";
    publicListen?: boolean;
    bindAddress?: string;
    skipPublicHealthProbe?: boolean;
    /** HTTPS: auto install Caddy reverse-proxy (default true when protocol=https). */
    autoReverseProxy?: boolean;
    /** HTTPS public domain; empty/null uses server IP/host. */
    publicDomain?: string | null;
  } = {},
  session?: DirectGatewaySession | null,
) {
  return withServerLifecycleLock(serverId, async () => {
    const result = await applyServerDirectGatewayStateUnderLock({
      serverId,
      enabled,
      session,
      publicProtocol: options.publicProtocol,
      publicListen: options.publicListen,
      bindAddress: options.bindAddress,
      skipPublicHealthProbe: options.skipPublicHealthProbe,
      autoReverseProxy: options.autoReverseProxy,
      publicDomain: options.publicDomain,
    });
    await prisma.server.update({
      where: { ...(session ? serverProfileTeamWhere(session) : {}), id: serverId },
      data: {
        directGatewayDesiredEnabled: enabled,
        directGatewayDesiredProtocol:
          options.publicProtocol === "https" ? "HTTPS" : "HTTP",
        directGatewayDesiredDomain:
          enabled && options.publicProtocol === "https"
            ? options.publicDomain?.trim() || null
            : null,
        // Onboarding state belongs to the SSH/Agent checks: a gateway toggle
        // must not erase an unrelated "needs attention" warning.
      },
    });
    return result;
  });
}
