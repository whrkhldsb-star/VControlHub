import type { TFn } from "@/lib/i18n/core";
import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { apiCopy } from "@/lib/i18n/api-copy";
import { isServerStorageEndpoint } from "./storage-endpoint";
import { config } from "@/lib/config/env";
import { BusinessError, ValidationError } from "@/lib/errors";
import {
  buildDirectGatewayPublicBaseUrl,
  DIRECT_GATEWAY_DEFAULT_PORT,
  DIRECT_GATEWAY_HTTPS_PUBLIC_PORT,
} from "./direct-gateway";
import { firstDirectGatewayKeyVersion, gatewayPredatesVerifiedUninstall } from "./direct-gateway-key";
import { getErrorMessage } from "./service-internals";
import type { GatewayOptions, GatewayServer } from "./direct-gateway-state";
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

/**
 * Resolve bind for remote install.
 * - explicit bindAddress wins
 * - publicListen=true → 0.0.0.0 (browser can reach publicUrl)
 * - publicListen=false → loopback (needs reverse proxy / VPN)
 * - default when enabling: publicListen true so AUTO direct actually works
 */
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

function unavailable(input: GatewayOptions, errorMessage: string) {
  if (!input.bestEffort) throw new BusinessError(errorMessage);
  return { skipped: { enabled: false, publicBaseUrl: null, cleanupSkipped: true, errorMessage } };
}

export async function planGateway(input: GatewayOptions, server: GatewayServer, deleted: boolean, t: TFn) {
  const isLocalHost = /^(127\.0\.0\.1|localhost|::1|0\.0\.0\.0)$/i.test(
    server.host.trim(),
  );
  if (!input.enabled && !deleted && isLocalHost && gatewayPredatesVerifiedUninstall(server)) {
    throw new BusinessError(t("backend.server.directGatewayOperationFailed"));
  }
  if (input.enabled && isLocalHost) {
    return unavailable(input, t("backend.server.localNodeDirectGatewayNotNeeded"));
  }
  const supportsGateway = findStorageDriverCapabilities(server.storageNode?.driver)?.supportsDirectAccess;
  if (input.enabled && (!supportsGateway || !server.storageNode || !isServerStorageEndpoint(server, server.storageNode))) {
    const errorMessage = supportsGateway
      ? t("apiServersFileProxy.endpointMismatch")
      : t("backend.server.directGatewayRequiresSftp");
    return unavailable(input, errorMessage);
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
      return unavailable(input, errorMessage);
    }
  }
  // Default: public listen for HTTP direct. HTTPS auto-proxy keeps gateway on loopback.
  const bindAddress = autoReverseProxy
    ? "127.0.0.1"
    : resolveDirectGatewayBindAddress({
        bindAddress: input.bindAddress,
        publicListen: input.enabled ? (input.publicListen ?? true) : false,
      });
  return { plan: {
    basePath, publicProtocol, windows, keyVersion, autoReverseProxy, publicDomain,
    publicHost, publicBaseUrl, bindAddress, isLocalHost,
  } };
}

export type GatewayPlan = Extract<Awaited<ReturnType<typeof planGateway>>, { plan: object }>["plan"];
