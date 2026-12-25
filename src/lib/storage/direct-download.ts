import { isWindowsStorageBasePath } from "@/lib/storage/path-utils";
import { apiCopy } from "@/lib/i18n/api-copy";
import crypto from "node:crypto";
import posixPath from "node:path/posix";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { normalizePublicBaseUrl } from "@/lib/storage/direct-access-url";
import { fetchWithPinnedDns } from "@/lib/security/pinned-fetch";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import {
  normalizeRemoteTargetPath,
  normalizeRemoteRelativePath,
} from "@/lib/storage/remote-path";
import { getErrorMessage } from "@/lib/http/error-message";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { storageResult } from "@/lib/storage/operation-result";
import { findStorageDriverCapabilities, storageDriverCapabilities } from "@/lib/storage/drivers/capabilities";

function findDirectAccessNode(nodeId: string, session: SessionPayload) {
  return prisma.storageNode.findFirst({
    where: { id: nodeId, ...activeCustomerTeamWhere(session) },
    select: {
      basePath: true,
      driver: true,
      directAccessMode: true,
      publicBaseUrl: true,
      directAccessExpiresSeconds: true,
      serverId: true,
      teamId: true,
      host: true,
      port: true,
      username: true,
      hostKeySha256: true,
      server: { select: { enabled: true, directGatewayKeyVersion: true, operatingSystem: true, teamId: true, host: true, port: true, username: true, hostKeySha256: true, publicUrl: true } },
    },
  });
}

type DirectAccessNode = NonNullable<Awaited<ReturnType<typeof findDirectAccessNode>>>;

/** Server gateway versions and endpoint identity are supplied by the route that binds the two domains. */
type GatewayPolicy = {
  windowsProtocol: string;
  linuxProtocol: string;
  windowsKeyVersion: number;
  perServerKeyVersion: number;
  matchesEndpoint(server: NonNullable<DirectAccessNode["server"]>, node: DirectAccessNode): boolean;
  signingKey(secret: string, gateway: { serverId: string | null; keyVersion: number; operatingSystem: string }): string;
};

type DirectAccessPayload =
  | { mode: "managed-download"; fallbackUrl: string }
  | {
      mode: "direct-url";
      url: string;
      fallbackUrl: string;
      expiresSeconds: number;
    };

/** `fallbackUrl` is set only when the request was authorized and the relay can still serve the file. */
type DirectAccessRefusal = { body: { error: string; fallbackUrl?: string }; status: number };

const DIRECT_GATEWAY_HEALTH_TIMEOUT_MS = 1500;

/**
 * The download route that serves the node's driver, as buildDirectAccessStrategy picks it for the file manager.
 * It was the SFTP route for every driver, which answers "not an SFTP node" for a local or WebDAV node.
 */
function fallbackUrl(nodeId: string, relativePath: string, driver: string) {
  const params = new URLSearchParams({ nodeId, path: relativePath });
  const endpoint = findStorageDriverCapabilities(driver)?.downloadEndpoint ?? storageDriverCapabilities.SFTP.downloadEndpoint;
  return endpoint + "?" + params.toString();
}

function getDirectAccessSecret() {
  return config.auth.storageGatewaySecret ?? "";
}

function normalizeDirectGatewaySignedPath(input: {
  publicBaseUrl: string;
  relativePath: string;
}) {
  const basePathname = new URL(input.publicBaseUrl).pathname;
  const basePrefix = posixPath
    .normalize(`/${decodeURIComponent(basePathname).replace(/^\/+|\/+$/g, "")}`)
    .replace(/\/$/, "");
  const relativePathname = posixPath.normalize(
    `/${input.relativePath
      .split("/")
      .filter(Boolean)
      .join("/")}`,
  );

  return posixPath
    .normalize(`${basePrefix === "/" ? "" : basePrefix}${relativePathname}`)
    .replace(/\/+/g, "/");
}


function buildSignedDirectUrl(policy: GatewayPolicy, input: {
  publicBaseUrl: string;
  relativePath: string;
  expiresSeconds: number;
  linuxTargetPath: string | null;
  targetPath: string;
  /** The server whose gateway serves the node, and which key that gateway holds. */
  gateway: { serverId: string | null; keyVersion: number };
}) {
  const base = input.publicBaseUrl.endsWith("/")
    ? input.publicBaseUrl
    : `${input.publicBaseUrl}/`;
  const relativeSegments = input.relativePath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment));
  const url = new URL(relativeSegments.join("/"), base);
  const expires = Math.floor(Date.now() / 1000) + input.expiresSeconds;
  const secret = getDirectAccessSecret();

  if (!secret) {
    throw new Error("Direct access signing key is not configured STORAGE_DIRECT_ACCESS_SECRET");
  }
  // Each gateway installed since the per-server keys verifies with its own key (see direct-gateway-key.ts).
  const signingKey = policy.signingKey(secret, { ...input.gateway, operatingSystem: input.linuxTargetPath === null ? "WINDOWS" : "LINUX" });

  const message = input.linuxTargetPath === null
    ? `${policy.windowsProtocol}\0${input.targetPath}\0${normalizeDirectGatewaySignedPath(input)}\0${expires}`
    : `${policy.linuxProtocol}\0${input.linuxTargetPath}\0${expires}`;
  const signature = crypto
    .createHmac("sha256", signingKey)
    .update(message)
    .digest("hex");
  url.searchParams.set("expires", String(expires));
  url.searchParams.set("signature", signature);
  return url.toString();
}

async function probeDirectGateway(url: URL, protocol: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DIRECT_GATEWAY_HEALTH_TIMEOUT_MS);
  try {
    const response = await fetchWithPinnedDns(url, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal,
    });
    // The probe uses only headers. Cancel any response body to release the dispatcher.
    try {
      return response.status === 200 && (
        response.headers.get("x-vch-file-access") === protocol
      );
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveDirectAccessPayload(policy: GatewayPolicy, input: {
  nodeId: string;
  relativePath: string;
  session: SessionPayload;
}): Promise<DirectAccessPayload | DirectAccessRefusal> {
  const { nodeId, relativePath, session } = input;
  const node = await findDirectAccessNode(nodeId, session);

  if (!node) {
    throw new NotFoundError(apiCopy("apiCopy.storage.node.not.found.3b3ec488"));
  }

  let targetPath: string;
  let normalizedRelativePath: string;
  try {
    targetPath = normalizeRemoteTargetPath(node.basePath, relativePath);
    normalizedRelativePath = normalizeRemoteRelativePath(relativePath);
  } catch {
    return storageResult({ error: apiCopy("apiCopy.requested.path.exceeds.storage.node.root.directory.d786fee2") }, 400);
  }

  const fallback = fallbackUrl(nodeId, normalizedRelativePath, node.driver);
  const access = await assertStorageAccess({
    session,
    storageNodeId: nodeId,
    relativePath: normalizedRelativePath,
    operation: "read",
  });
  if (!access.allowed) {
    throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
  }
  const direct = findStorageDriverCapabilities(node.driver)?.supportsDirectAccess;
  const boundServer = direct && node.server && policy.matchesEndpoint(node.server, node) ? node.server : null;
  await assertNotRecycled(nodeId, normalizedRelativePath, "read", node.driver, boundServer?.operatingSystem === "WINDOWS" || (direct && isWindowsStorageBasePath(node.basePath)));

  // The relay decides for a disabled server: its Agent transport refuses one, while the gateway on that
  // server would go on answering a signed link.
  if (!direct || (node.server && (!boundServer || node.server.enabled === false))) {
    return { mode: "managed-download", fallbackUrl: fallback };
  }

  // Without a gateway key of its own (no server, or a gateway installed before per-server keys) the link would be
  // signed with the hub's shared secret, over a path the caller picks through the node's publicBaseUrl and the
  // relative path. Every older gateway accepts that secret, so a customer with its own storage node could mint links
  // to files on gateways it has no access to. Only the platform administrator, who holds that secret anyway, still
  // gets such links; everyone else is served through the hub until the gateway is enabled again.
  const gateway = { serverId: node.serverId ?? null, keyVersion: node.server?.directGatewayKeyVersion ?? 1 };
  const linuxFile = node.server?.operatingSystem !== "WINDOWS";
  if (linuxFile && node.server && node.username != null && node.username !== node.server.username) {
    return { mode: "managed-download", fallbackUrl: fallback };
  }
  if (!linuxFile && (!gateway.serverId || gateway.keyVersion < policy.windowsKeyVersion)) {
    return { mode: "managed-download", fallbackUrl: fallback };
  }
  const gatewayHasOwnKey = Boolean(gateway.serverId) && gateway.keyVersion >= policy.perServerKeyVersion;
  if (!gatewayHasOwnKey && !isGlobalTeamManager(session)) {
    return { mode: "managed-download", fallbackUrl: fallback };
  }

  if (node.directAccessMode === "DIRECT" || node.directAccessMode === "AUTO") {
    if (node.publicBaseUrl) {
      try {
        const publicBaseUrl = normalizePublicBaseUrl(node.publicBaseUrl);
        if (publicBaseUrl) {
          if (!linuxFile && publicBaseUrl !== normalizePublicBaseUrl(node.server?.publicUrl)) {
            return { mode: "managed-download", fallbackUrl: fallback };
          }
          const url = buildSignedDirectUrl(policy, {
            publicBaseUrl,
            relativePath: normalizedRelativePath,
            expiresSeconds: node.directAccessExpiresSeconds ?? 300,
            linuxTargetPath: linuxFile ? targetPath : null,
            targetPath,
            gateway,
          });
          // Both gateways must verify the signed target against their installed root.
          if (!await probeDirectGateway(new URL(url), linuxFile ? policy.linuxProtocol : policy.windowsProtocol)) {
            return { mode: "managed-download", fallbackUrl: fallback };
          }
          return {
            mode: "direct-url",
            url,
            fallbackUrl: fallback,
            expiresSeconds: node.directAccessExpiresSeconds ?? 300,
          };
        }
        return { mode: "managed-download", fallbackUrl: fallback };
      } catch (error) {
        if (node.directAccessMode === "DIRECT") {
          const message =
            getErrorMessage(error, "failed to generate direct access link");
          return storageResult({ error: message, mode: "managed-download", fallbackUrl: fallback }, 500);
        }
      }
    }
  }

  return { mode: "managed-download", fallbackUrl: fallback };
}
