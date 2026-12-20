import type { Prisma } from "@prisma/client";
import { t } from "@/lib/i18n/service-translations";
import { DIRECT_ACCESS_ROUTE, storageDriverCapabilities, type StorageDriverName } from "./drivers/capabilities";

/**
 * Direct-access strategy builder for storage nodes.
 *
 * Lives in its own module because both `service-nodes` (node-level listing)
 * and `service-entries` (entry-level listing) need to derive the same
 * mode/url/description for the same driver+node+path combination.
 */

export type DirectAccessMode = "PROXY" | "DIRECT" | "AUTO";

export type DirectAccessResult =
  | {
      mode: "managed-download";
      description: string;
      href: string | null;
      fallbackHref?: undefined;
      publicBaseUrl?: undefined;
      expiresSeconds?: undefined;
    }
  | {
      mode: "direct-url";
      description: string;
      /** Null for a node-level description: there is no file to link to. */
      href: string | null;
      fallbackHref: string | null;
      publicBaseUrl: string;
      expiresSeconds: number;
    };

export function buildDirectAccessStrategy(input: {
  driver: StorageDriverName;
  nodeId: string;
  host?: string | null;
  port?: number | null;
  relativePath?: string | null;
  directAccessMode?: DirectAccessMode | null;
  publicBaseUrl?: string | null;
  directAccessExpiresSeconds?: number | null;
}): DirectAccessResult {
  const capabilities = storageDriverCapabilities[input.driver];
  const local = capabilities.transport === "filesystem";
  const params = local
    ? `nodeId=${encodeURIComponent(input.nodeId)}&path=${encodeURIComponent(input.relativePath ?? "")}`
    : new URLSearchParams({ nodeId: input.nodeId, path: input.relativePath ?? "" }).toString();
  // Without a file the download endpoints answer 400; a node's own
  // description (its card) has no link to give.
  const fileLink = (endpoint: string) => input.relativePath ? `${endpoint}?${params}` : null;
  const fallbackHref = fileLink(capabilities.downloadEndpoint);
  if (!capabilities.supportsDirectAccess) {
    const description = local
      ? t("backend.storage.directAccess.local")
      : capabilities.serverBinding === "file-share" ? t("backend.fileAgent.proxy") : t("backend.storage.directAccess.webdavProxy");
    return { mode: "managed-download", description, href: fallbackHref };
  }

  const host = input.host ?? "unknown";
  const port = input.port ?? 22;
  const mode = input.directAccessMode ?? "PROXY";

  if ((mode === "DIRECT" || mode === "AUTO") && input.publicBaseUrl) {
    return {
      mode: "direct-url" as const,
      description: t("backend.storage.directAccess.directUrl", { mode: t(mode === "AUTO" ? "backend.storage.directAccess.modeAuto" : "backend.storage.directAccess.modeDirect"), host, port }),
      href: fileLink(DIRECT_ACCESS_ROUTE),
      fallbackHref,
      publicBaseUrl: input.publicBaseUrl,
      expiresSeconds: input.directAccessExpiresSeconds ?? 300,
    };
  }

  return {
    mode: "managed-download" as const,
    description: t("backend.storage.directAccess.proxyRelay", { host, port }),
    href: fallbackHref,
  };
}

export function buildStorageConnectionSummary(input: {
  driver: StorageDriverName;
  basePath: string;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  serverName?: string | null;
}) {
  const { transport, serverBinding } = storageDriverCapabilities[input.driver];
  if (transport === "filesystem") {
    return t("backend.storage.connection.local", { basePath: input.basePath });
  }

  if (serverBinding === "file-share") return t("backend.fileAgent.proxy");
  if (transport === "webdav") return t("backend.storage.connection.webdav", { basePath: input.basePath });
  const remote = `${input.username ?? "root"}@${input.host ?? "unknown"}:${input.port ?? 22}`;
  return input.serverName
    ? t("backend.storage.connection.sftpBound", { remote, name: input.serverName, basePath: input.basePath })
    : t("backend.storage.connection.sftp", { remote, basePath: input.basePath });
}

export type StorageNodeListRow = Prisma.StorageNodeGetPayload<{
  include: {
    agentFileShare: { select: { serverId: true; seenAt: true; writable: true } };
    server: {
      select: { id: true; name: true; host: true; port: true; operatingSystem: true; username: true };
    };
    _count: { select: { fileEntries: true } };
  };
}>;
