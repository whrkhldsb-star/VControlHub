import type { Prisma } from "@prisma/client";

import { revalidatePath } from "next/cache";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { BusinessError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import {
  buildSshParamsFromServer,
  execRemoteCommand,
} from "@/lib/ssh/client";
import { config } from "@/lib/config/env";
import { isOutcomeUnknown } from "@/lib/command/dispatch-evidence";
import { describeSshFailure } from "@/lib/ssh/failure-sentence";
import { serverCommandCounts } from "./service-profile-includes";
import { hasPublishedGateway } from "./storage-endpoint";
import { gatewayPredatesVerifiedUninstall } from "./direct-gateway-key";
import { getResolvedDirectGatewayProtocol } from "./direct-gateway";
import { t } from "@/lib/i18n/service-translations";
import { toServerBillingDto } from "./billing-form";
import { parseServerSyncTargetAuth } from "@/lib/sync/target-auth";
import type { NormalizedServerInput } from "./config";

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
    requesterId: string; origin: import("@prisma/client").CommandOrigin;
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
  // OS dialect adaptation layer
  osDialect?: string | null;
  osInfo?: string | null;
  hostKeySha256?: string | null;
  /** How sync logs in to this server as a target (see sync/target-auth). */
  syncTargetAuth?: string | null;
  // Monthly VPS cost auto-sync settings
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
  // Multi-tenancy resource scoping
  teamId?: string | null;
  onboardingStatus?: "READY" | "DRAFT" | "NEEDS_ATTENTION";
  onboardingLastError?: string | null;
  directGatewayKeyVersion?: number;
  directGatewayDesiredEnabled?: boolean;
  directGatewayDesiredProtocol?: "HTTP" | "HTTPS" | "http" | "https";
  directGatewayDesiredDomain?: string | null;
};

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

/** Why something failed, for the sentence that says what did. */
export const failureReason = (error: unknown) => getErrorMessage(error, t("backend.ai.unknownError"));

export function safeRevalidatePath(path: string) {
  try {
    revalidatePath(path);
  } catch (error) {
    // Service functions are also used by maintenance scripts/tests outside a
    // Next.js request/static-generation context. Cache revalidation is a best
    // effort UI refresh and must not make an already-applied VPS/storage change
    // look failed.
    if (!/static generation store missing/i.test(failureReason(error))) {
      throw error;
    }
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
      details: describeSshFailure(failureReason(error)),
    }));
  }
}

export async function enrichServerForSession(server: ServerWithRelations, session?: ProfileSession | null) {
  const counts = await serverCommandCounts([server], session?.roles ? { ...session, roles: session.roles } : null);
  const canSeePolicyTags = !session || isGlobalTeamManager({ roles: session.roles ?? [] });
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
      enabled: Boolean(server.fileProxyPort && server.fileProxyPort > 0 && server.publicUrl),
      // An uninstall that did not verify the shutdown, or an interrupted deployment, can leave no public URL
      // while the remote service still accepts the old customer's links.
      needsStopConfirmation: Boolean(gatewayPredatesVerifiedUninstall(server)
        || server.directGatewayDesiredEnabled || server.fileProxyPort || server.publicUrl || hasPublishedGateway(server.storageNode)),
      publicUrl: (() => {
        const proto = getResolvedDirectGatewayProtocol({ publicUrl: server.publicUrl ?? null });
        return proto === "http" || proto === "https" ? (server.publicUrl ?? null) : null;
      })(),
      port: server.fileProxyPort ?? 0,
      // Bind + protocol come from the runtime env (single source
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
    // that customer's history; the card must not carry their titles across.
    latestCommands: (commandCounts ? server.commandTargets ?? [] : []).filter((target) => (target.commandRequest.teamId ?? null) === (server.teamId ?? null)).map((target) => ({
      id: target.commandRequest.id,
      title: commandCounts?.hiddenTitles?.has(target.commandRequest.id) ? "" : target.commandRequest.title,
      initiatedByType: target.commandRequest.initiatedByType,
      requestStatus: target.commandRequest.status,
      targetStatus: target.status,
      executionChannel: target.executionChannel ?? null,
      fallbackReason: target.fallbackReason ?? null,
      outcomeUnknown: isOutcomeUnknown(target),
      createdAt: serializeDate(target.commandRequest.createdAt),
    })),
    latestMetric: server.metricSnapshots?.[0]
      ? {
          isOnline: server.metricSnapshots[0].isOnline,
          createdAt: serializeDate(server.metricSnapshots[0].createdAt),
        }
      : null,
    // OS dialect info for UI display + dialect-aware command generation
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
    // Multi-tenancy resource scoping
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
