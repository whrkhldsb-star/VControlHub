import { isIP } from "node:net";
import { Prisma } from "@prisma/client";

import { revalidatePath } from "next/cache";

import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError } from "@/lib/errors";
import { getErrorMessage as getErrorMessageShared } from "@/lib/http/error-message";
import type { TFn } from "@/lib/i18n/core";
import { expandIpv6Address, isBlockedIpAddress } from "@/lib/security/ip-blocklist";
import { resolveOutboundAddresses } from "@/lib/security/outbound-dns";
import {
  buildSshParamsFromServer,
  execRemoteCommand,
} from "@/lib/ssh/client";
import { config } from "@/lib/config/env";
import { serverCommandCounts } from "./service-profile-includes";
import { needsLegacyGatewayStop } from "./direct-gateway-key";
import { getResolvedDirectGatewayProtocol } from "./direct-gateway";
import { t } from "@/lib/i18n/service-translations";
import { toServerBillingDto } from "./billing-form";
import { parseServerSyncTargetAuth } from "@/lib/sync/target-auth";

type ServerCommandTarget = {
  id: string;
  status: string;
  executionChannel?: string | null;
  fallbackReason?: string | null;
  outcomeUnknown?: boolean;
  commandRequest: {
    id: string;
    title: string;
    command: string;
    requesterId: string;
    initiatedByType: string;
    status: string;
    createdAt: Date | string;
    teamId?: string | null;
  };
};

export type ServerWithRelations = {
  operatingSystem?: string;
  rdpDomain?: string | null;
  rdpIgnoreCertificate?: boolean;
  rdpCertificateSha256?: string | null;
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  sshKeyId: string | null;
  password: string | null;
  description?: string | null;
  tags: string[];
  policyTags?: string[];
  enabled: boolean;
  connectionType: "SSH_KEY" | "PASSWORD";
  managementMode?: "DIRECT" | "AGENT";
  agentLastSeenAt?: Date | string | null;
  capabilitySince?: Date | string | null;
  lastCommandSuccessAt?: Date | string | null;
  lastCommandChannel?: string | null;
  agentFileShares?: Array<{ teamId: string | null; lastReadAt: Date | null; lastWriteAt: Date | null; node: { id: string; name: string; lastHealthyAt: Date | null; teamId: string | null } }>;
  metricLatest?: { metricsAt: Date | string | null; metricsSource: string | null } | null;
  agentMetricsAt?: Date | string | null;
  agentVersion?: string | null;
  agentCapabilities?: string[];
  agentLastError?: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  sshKey?: {
    id: string;
    name: string;
    fingerprint?: string | null;
    publicKey?: string | null;
    teamId?: string | null;
    privateKey?: string | null;
    passphrase?: string | null;
    createdAt?: Date | string;
  } | null;
  storageNode?: {
    id: string;
    name: string;
    driver: string;
    isDefault: boolean;
    basePath: string;
    host?: string | null;
    port?: number | null;
    username?: string | null;
    directAccessMode?: string;
    publicBaseUrl?: string | null;
    lastHealthyAt?: Date | string | null;
    lastHealthyTransport?: string | null;
    healthStatus?: "UNKNOWN" | "HEALTHY" | "UNHEALTHY";
  } | null;
  commandTargets?: ServerCommandTarget[];
  metricSnapshots?: Array<{ isOnline: boolean; createdAt: Date | string }>;
  publicUrl?: string | null;
  fileProxyPort?: number | null;
  // TR-041: OS dialect adaptation layer
  osDialect?: string | null;
  osInfo?: string | null;
  hostKeySha256?: string | null;
  /** How sync logs in to this server as a target (see sync/target-auth). */
  syncTargetAuth?: string | null;
  // TR-031: monthly VPS cost auto-sync settings
  costAutoSync?: boolean;
  costMonthlyAmount?: Prisma.Decimal | null;
  costCurrency?: string;
  costProvider?: string | null;
  costLastSyncedAt?: Date | string | null;
  expiresAt?: Date | string | null;
  trafficQuotaBytes?: bigint | number | null;
  trafficQuotaMode?: string | null;
  origin?: "PLATFORM" | "CUSTOMER";
  team?: { name: string } | null;
  // TR-030: multi-tenancy resource scoping
  teamId?: string | null;
  onboardingStatus?: "READY" | "DRAFT" | "NEEDS_ATTENTION";
  onboardingLastError?: string | null;
  directGatewayKeyVersion?: number;
  directGatewayDesiredEnabled?: boolean;
  directGatewayDesiredProtocol?: "HTTP" | "HTTPS" | "http" | "https";
  directGatewayDesiredDomain?: string | null;
};

export type ServerCommandTargetRow = ServerCommandTarget;

export type NormalizedServerInput = ReturnType<
  typeof import("./config").normalizeServerInput
>;

export type ExistingServerForDuplicateCheck = {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  enabled: boolean;
};

export type ServerProfileRow = Prisma.ServerGetPayload<{
  include: {
    sshKey: {
      select: {
        id: true;
        name: true;
        fingerprint: true;
        publicKey: true;
        teamId: true;
        privateKey: true;
        passphrase: true;
        createdAt: true;
      };
    };
    storageNode: {
      select: {
        id: true;
        name: true;
        driver: true;
        isDefault: true;
        basePath: true;
        directAccessMode: true;
        publicBaseUrl: true;
      };
    };
    commandTargets: {
      select: {
        id: true;
        status: true;
        commandRequest: {
          select: {
            id: true;
            title: true;
            initiatedByType: true;
            status: true;
            createdAt: true;
          };
        };
      };
    };
  };
}>;

export function serializeDate(value: Date | string) {
  return value instanceof Date ? value.toISOString() : value;
}

const SERVER_COST_CURRENCIES = ["CNY", "USD", "EUR", "JPY", "HKD"] as const;
type ServerCostCurrency = (typeof SERVER_COST_CURRENCIES)[number];

function normalizeServerCostCurrency(value: string | null | undefined): ServerCostCurrency {
  return SERVER_COST_CURRENCIES.includes(value as ServerCostCurrency)
    ? (value as ServerCostCurrency)
    : "CNY";
}

/**
 * Re-export of the shared {@link getErrorMessage} from `@/lib/http/error-message`
 * with a sensible default fallback. Kept for backward compatibility with the
 * two server-domain callers that import from this module; new code should
 * import the shared helper directly.
 */
export function getErrorMessage(error: unknown, fallback = "Unknown error"): string {
  return getErrorMessageShared(error, fallback);
}

export function safeRevalidatePath(path: string) {
  try {
    revalidatePath(path);
  } catch (error) {
    // Service functions are also used by maintenance scripts/tests outside a
    // Next.js request/static-generation context. Cache revalidation is a best
    // effort UI refresh and must not make an already-applied VPS/storage change
    // look failed.
    if (!/static generation store missing/i.test(getErrorMessage(error))) {
      throw error;
    }
  }
}

function isLocalIpv4Octets(a: number, b: number): boolean {
  return a === 127 || a === 0 || (a === 169 && b === 254);
}

/**
 * Narrow check for the hub's own host / link-local / cloud metadata literals
 * (localhost, .localhost, 127/8, 0/8, 169.254/16, ::1, ::, fe80::/10,
 * fd00:ec2::254, and IPv4-mapped/compatible IPv6 equivalents).
 * Deliberately excludes NAT64 (64:ff9b::/96), 6to4 (2002::/16), RFC1918, etc.
 * so platform administrators can still register remote VPS nodes on those ranges
 * without misclassifying them as local hub storage.
 */
export function isLocalHostLiteral(host: string) {
  const trimmed = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!trimmed) return false;
  if (trimmed === "localhost" || trimmed.endsWith(".localhost")) {
    return true;
  }
  const family = isIP(trimmed);
  if (family === 4) {
    const [a, b] = trimmed.split(".").map(Number);
    return isLocalIpv4Octets(a!, b!);
  }
  if (family === 6) {
    const parts = expandIpv6Address(trimmed);
    if (!parts) return false;
    const [first, second] = parts as [number, number, ...number[]];
    // :: (unspecified) and ::1 (loopback) and IPv4-compatible / IPv4-mapped IPv6
    if (parts.slice(0, 5).every((word) => word === 0) && (parts[5] === 0 || parts[5] === 0xffff)) {
      if (parts[5] === 0 && parts[6] === 0 && (parts[7] === 0 || parts[7] === 1)) return true;
      const highWord = parts[6]!;
      return isLocalIpv4Octets(highWord >> 8, highWord & 255);
    }
    // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfe80) return true;
    // EC2 IPv6 metadata endpoint fd00:ec2::254
    if (first === 0xfd00 && second === 0xec2 && parts.slice(2, 7).every((word) => word === 0) && parts[7] === 0x254) {
      return true;
    }
  }
  return false;
}

/**
 * Guard non-admin (customer) server creation/update against targeting the hub's
 * loopback, link-local/cloud metadata, or internal RFC1918/LAN networks — via
 * IP literals (including 127.0.0.2, ::ffff:7f00:1, 10.x, 169.254.169.254) OR
 * hostnames that DNS-resolve to any non-public address (or fail to resolve).
 * Platform administrators and system callers (no session) remain allowed to
 * manage private/local infrastructure.
 */
export async function assertServerHostAllowedForSession(
  host: string,
  session: Pick<ProfileSession, "roles"> | null | undefined,
  translate: TFn,
): Promise<void> {
  if (!session || isGlobalTeamManager({ userId: "", currentTeamId: null, roles: session.roles ?? [] })) {
    return;
  }
  const trimmed = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!trimmed || isLocalHostLiteral(trimmed) || trimmed.endsWith(".local") || trimmed.endsWith(".internal")) {
    throw new ForbiddenError(translate("backend.server.localHostPlatformOnly"));
  }
  if (isIP(trimmed) !== 0) {
    if (isBlockedIpAddress(trimmed, false)) {
      throw new ForbiddenError(translate("backend.server.localHostPlatformOnly"));
    }
    return;
  }
  let addresses: Array<{ address: string }> = [];
  try {
    addresses = await resolveOutboundAddresses(trimmed, AbortSignal.timeout(5_000));
  } catch {
    // Fail closed for customer-supplied hostnames: an unresolvable draft domain
    // could later be pointed at 127.0.0.1 / 10.x / 169.254.169.254.
    throw new ForbiddenError(translate("backend.server.localHostPlatformOnly"));
  }
  if (!addresses.length || addresses.some(({ address }) => !isIP(address) || isBlockedIpAddress(address, false))) {
    throw new ForbiddenError(translate("backend.server.localHostPlatformOnly"));
  }
}

export function formatServerEndpoint(
  server: Pick<ExistingServerForDuplicateCheck, "host" | "port" | "username">,
) {
  return `${server.username}@${server.host}:${server.port}`;
}

export function buildDuplicateServerError(existing: ExistingServerForDuplicateCheck) {
  // Same address and port (and kind of node): another port of a shared address is another machine.
  return t("backend.server.duplicateEndpoint", { name: existing.name, endpoint: formatServerEndpoint(existing) });
}

/**
 * What makes two profiles the same machine: the address, the port the platform connects to (SSH for Linux, RDP
 * for Windows) and the kind of node. The address alone refused hosts behind one NAT gateway, each forwarded on
 * its own port, and a Windows desktop beside a Linux server sharing a public IP.
 */
export type DuplicateServerEndpoint = Pick<NormalizedServerInput, "host" | "port"> & { operatingSystem?: "LINUX" | "WINDOWS" | string };

export function duplicateServerEndpointWhere(endpoint: DuplicateServerEndpoint) {
  return { host: endpoint.host, port: Number(endpoint.port), operatingSystem: endpoint.operatingSystem === "WINDOWS" ? "WINDOWS" : "LINUX" };
}

export async function assertNoDuplicateServerHost(
  normalized: DuplicateServerEndpoint,
  options: { excludeId?: string; session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null } = {},
) {
  // The duplicate report names the colliding node and its `user@host:port`, so
  // the lookup has to stay inside the caller's tenant. Unscoped, adding a VPS
  // whose IP another team already manages answered with that team's node name
  // and SSH user — an unauthenticated-by-design probe: `server:write` is an
  // ordinary operator permission, and the host is the only input needed.
  //
  // `serverTeamWhere` (not the loose `teamWhere`) is the right filter here for
  // the same reason it is everywhere else on this model: a `teamId: null` row is
  // quarantined legacy data, not a node shared with every tenant. A caller with
  // no team therefore collides with nothing, which is the safe direction — the
  // uniqueness of `host` is a UX guard against managing one box twice, never a
  // platform-wide invariant (the column has no @@unique).
  const teamScope = options.session ? serverTeamWhere(options.session) : {};
  const duplicate = await prisma.server.findFirst({
    where: {
      ...duplicateServerEndpointWhere(normalized),
      ...teamScope,
      ...(options.excludeId ? { id: { not: options.excludeId } } : {}),
    },
    select: {
      id: true,
      name: true,
      host: true,
      port: true,
      username: true,
      enabled: true,
    },
  });
  if (duplicate) {
    throw new ConflictError(buildDuplicateServerError(duplicate));
  }
}

export async function verifyServerSshConnectivity(
  normalized: NormalizedServerInput,
  serverLike: Pick<
    ServerWithRelations,
    "teamId" | "host" | "port" | "username" | "password" | "connectionType" | "sshKeyId" | "hostKeySha256" | "id" | "managementMode"
  > & {
    /** Linux flows only reach here (Windows nodes have their own profile path). */
    operatingSystem?: string;
    sshKey?: { teamId?: string | null; privateKey?: string | null; passphrase?: string | null } | null;
  },
  options?: { failureMessage?: string },
) {
  if (isLocalHostLiteral(normalized.host)) return;

  try {
    const ssh = await buildSshParamsFromServer(
      {
        ...(serverLike as ServerWithRelations),
        operatingSystem: serverLike.operatingSystem ?? "LINUX",
        // This probe verifies the proposed SSH login before creating, editing or enabling a profile.
        managementMode: "DIRECT",
        hostKeySha256: (serverLike as ServerWithRelations).hostKeySha256 ?? null,
      },
      serverLike.sshKey,
    );
    const result = await execRemoteCommand({
      ...ssh,
      freshConnection: true,
      command: "printf vcontrolhub-ssh-ready",
      timeout: 15_000,
    });
    if (result.exitCode !== 0) {
      throw new BusinessError(
        result.stderr ||
          result.stdout ||
          t("backend.server.sshPrecheckExitCode", {
            code: result.exitCode ?? t("backend.ai.unknownError"),
          }),
      );
    }
  } catch (error) {
    const failureMessage =
      options?.failureMessage ??
      t("backend.server.cannotConnectTarget", {
        target: `${normalized.username}@${normalized.host}:${normalized.port}`,
      });
    throw new BusinessError(t("backend.server.connectionFailureDetails", {
      message: failureMessage,
      details: getErrorMessage(error),
    }));
  }
}

export async function enrichServerForSession(server: ServerWithRelations, session?: ProfileSession | null) {
  const counts = await serverCommandCounts([server], session?.roles ? { ...session, roles: session.roles } : null);
  const canSeePolicyTags =
    !session ||
    (Boolean(session.roles) && isGlobalTeamManager({ ...session, roles: session.roles!, userId: session.userId ?? "" }));
  return enrichServer(server, counts.get(server.id), { includePolicyTags: canSeePolicyTags });
}

export function enrichServer(
  server: Omit<ServerWithRelations, "password" | "sshKey"> & {
    password?: string | null; hasPassword?: boolean;
    sshKey?: (NonNullable<ServerWithRelations["sshKey"]> & { hasPrivateKey?: boolean }) | null;
  },
  commandCounts: { total: number; pending: number; hiddenTitles?: Set<string> } | undefined,
  options?: { includePolicyTags?: boolean },
) {
  const lastSuccess = (at: Date | string | null | undefined, channel: string | null | undefined) =>
    at && channel && (!server.capabilitySince || new Date(at) >= new Date(server.capabilitySince))
      ? { at: serializeDate(at), channel } : null;
  const shares = (server.agentFileShares ?? []).filter((share) => share.teamId === server.teamId && share.node.teamId === server.teamId);
  const latest = (times: Array<Date | string | null | undefined>) => times.reduce<Date | null>((newest, at) =>
    at && (!newest || new Date(at) > newest) ? new Date(at) : newest, null);
  const fileProbe = latest(shares.map((share) => share.node.lastHealthyAt));
  const storageProbe = server.storageNode?.lastHealthyAt;
  const hasPassword = server.hasPassword ?? Boolean(server.password);
  const hasSshCredential = Boolean(
    server.connectionType === "SSH_KEY" ? server.sshKeyId && server.sshKey : hasPassword,
  );
  return {
    id: server.id,
    operatingSystem: server.operatingSystem ?? "LINUX",
    rdpDomain: server.rdpDomain ?? "",
    rdpIgnoreCertificate: server.rdpIgnoreCertificate ?? false,
    rdpCertificateSha256: server.rdpCertificateSha256 ?? "",
    name: server.name,
    host: server.host,
    port: server.port,
    username: server.username,
    hostKeySha256: server.hostKeySha256 ?? null,
    sshKeyId: server.sshKeyId,
    password: hasPassword ? "••••••••" : null,
    description: server.description,
    tags: server.tags,
    policyTags: options?.includePolicyTags === false ? [] : (server.policyTags ?? []),
    enabled: server.enabled,
    connectionType: server.connectionType,
    hasSshCredential,
    managementMode: server.managementMode ?? "DIRECT",
    fileDrives: shares.map(({ node }) => ({ id: node.id, name: node.name })),
    capabilities: {
      metrics: lastSuccess(server.metricLatest?.metricsAt, server.metricLatest?.metricsSource?.toUpperCase()),
      command: commandCounts ? lastSuccess(server.lastCommandSuccessAt, server.lastCommandChannel) : null,
      storage: fileProbe && (!storageProbe || fileProbe > new Date(storageProbe)) ? lastSuccess(fileProbe, "AGENT")
        : lastSuccess(storageProbe, server.storageNode?.lastHealthyTransport),
      fileRead: lastSuccess(latest(shares.map((share) => share.lastReadAt)), "AGENT"),
      fileWrite: lastSuccess(latest(shares.map((share) => share.lastWriteAt)), "AGENT"),
    },
    agent: {
      online: Boolean(server.agentLastSeenAt && Date.now() - new Date(server.agentLastSeenAt).getTime() < 90_000),
      lastSeenAt: server.agentLastSeenAt ? serializeDate(server.agentLastSeenAt) : null,
      metricsAt: server.agentMetricsAt ? serializeDate(server.agentMetricsAt) : null,
      version: server.agentVersion ?? null,
      capabilities: server.agentCapabilities ?? [],
      lastError: server.agentLastError ?? null,
    },
    createdAt: serializeDate(server.createdAt),
    updatedAt: serializeDate(server.updatedAt),
    sshKey: server.sshKey
      ? {
          id: server.sshKey.id,
          name: server.sshKey.name,
          fingerprint: server.sshKey.fingerprint,
          publicKey: server.sshKey.publicKey,
          hasPrivateKey: server.sshKey.hasPrivateKey ?? !!server.sshKey.privateKey,
          createdAt: server.sshKey.createdAt,
        }
      : null,
    storageNode: server.storageNode,
    directGateway: {
      enabled: !!(
        server.fileProxyPort &&
        server.fileProxyPort > 0 &&
        server.publicUrl
      ),
      // Older uninstallers and interrupted deployments can have no public URL
      // while their remote service still accepts the old customer's links.
      needsStopConfirmation: Boolean(needsLegacyGatewayStop(server)
        || server.directGatewayDesiredEnabled || server.fileProxyPort || server.publicUrl
        || (server.storageNode?.driver === "SFTP" && server.storageNode.directAccessMode !== "PROXY" && server.storageNode.publicBaseUrl)),
      publicUrl: (() => {
        const proto = getResolvedDirectGatewayProtocol({ publicUrl: server.publicUrl ?? null });
        return proto === "http" || proto === "https" ? (server.publicUrl ?? null) : null;
      })(),
      port: server.fileProxyPort ?? 0,
      // TR-002 R3: bind + protocol come from the runtime env (single source
      // of truth shared with the on-node systemd unit) and the publicUrl
      // scheme. They're added to the projection so the UI risk banner has
      // the two inputs it needs to call `getDirectGatewayRiskAssessment`.
      bindAddress: config.deployment.directBindAddress,
      publicProtocol: getResolvedDirectGatewayProtocol({
        publicUrl: server.publicUrl ?? null,
      }),
    },
    targetCount: commandCounts?.total ?? 0,
    pendingCommandCount: commandCounts?.pending ?? 0,
    // Commands issued while the server belonged to another customer stay with
    // that customer's history; the card must not carry their titles across (A2-03).
    latestCommands: (commandCounts ? server.commandTargets ?? [] : []).filter((target) => (target.commandRequest.teamId ?? null) === (server.teamId ?? null)).map((target) => ({
      id: target.commandRequest.id,
      title: commandCounts?.hiddenTitles?.has(target.commandRequest.id) ? "" : target.commandRequest.title,
      initiatedByType: target.commandRequest.initiatedByType,
      requestStatus: target.commandRequest.status,
      targetStatus: target.status,
      executionChannel: target.executionChannel ?? null,
      fallbackReason: target.fallbackReason ?? null,
      outcomeUnknown: target.outcomeUnknown === true,
      createdAt: serializeDate(target.commandRequest.createdAt),
    })),
    latestMetric: server.metricSnapshots?.[0]
      ? {
          isOnline: server.metricSnapshots[0].isOnline,
          createdAt: serializeDate(server.metricSnapshots[0].createdAt),
        }
      : null,
    // TR-041: OS dialect info for UI display + dialect-aware command generation
    osDialect: server.osDialect ?? null,
    osInfo: server.osInfo ?? null,
    onboardingStatus: server.onboardingStatus ?? "READY",
    onboardingLastError: server.onboardingLastError ?? null,
    syncTargetAuth: parseServerSyncTargetAuth(server.syncTargetAuth),
    costAutoSync: server.costAutoSync ?? false,
    costMonthlyAmount: server.costMonthlyAmount?.toFixed(2) ?? null,
    costCurrency: normalizeServerCostCurrency(server.costCurrency),
    costProvider: server.costProvider ?? null,
    costLastSyncedAt: server.costLastSyncedAt ? serializeDate(server.costLastSyncedAt) : null,
    billing: toServerBillingDto(server),
    // TR-030: multi-tenancy resource scoping
    teamId: server.teamId ?? null,
    teamName: server.team?.name ?? null,
    origin: server.origin ?? "PLATFORM",
  };
}

/** Session accepted by server profile writes; userId/roles may be absent for system callers. */
export type ProfileSession = Pick<SessionPayload, "currentTeamId"> & Partial<Pick<SessionPayload, "userId" | "roles">>;

/** Full session for team scoping, or null when the caller is not a user. */
export function sessionForTeamWhere(
  session?: ProfileSession | null,
): Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null {
  if (!session?.userId || !session.roles) return null;
  return { userId: session.userId, roles: session.roles, currentTeamId: session.currentTeamId };
}
