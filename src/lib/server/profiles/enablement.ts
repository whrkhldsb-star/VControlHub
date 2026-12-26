import { Prisma } from "@prisma/client";
import { mkdir } from "node:fs/promises";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, isAppError, NotFoundError, ValidationError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/core";
import { serviceT } from "@/lib/i18n/service-locale";
import { buildSshParamsFromServer, createRemoteDirectory } from "@/lib/ssh/client";
import { isHostKeyReplacement } from "@/lib/ssh/host-key";
import { detectOsDialect, serializeDialect } from "@/lib/ssh/os-dialect";
import { checkStorageNodeHealth } from "@/lib/storage/service-nodes";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { isNativeAgentVersion } from "../agent-version";
import { withServerExclusive } from "@/lib/ssh/lifecycle-lock";
import { normalizeServerInput } from "../config";
import { auditHostKeyRetrust } from "../host-key-reverify";
import { applyServerDirectGatewayState } from "../service-direct-gateway";
import { isLocalHostLiteral } from "../host-address";
import { enrichServerForSession, failureReason, verifyServerSshConnectivity } from "../service-internals";
import { findServerProfileForSession, probeEndpointWhere, SERVER_PROFILE_INCLUDE, type ServerProfileRecord } from "../service-profile-includes";
import { onboardingState, tryInstallLinuxAgent, usesRemoteStorage } from "./provisioning";
import { requireProfileHostKey } from "./ssh-preflight";

function fromStoredDirectGatewayProtocol(value: string | null | undefined): "http" | "https" {
  return value === "HTTPS" || value === "https" ? "https" : "http";
}

export async function toggleServerEnabled(
  serverId: string,
  session?: TeamSession | null,
  approvedHostKeySha256?: string | null,
  enabled?: boolean,
) {
  return withServerExclusive(serverId, () => toggleServerEnabledUnderLock(serverId, session, approvedHostKeySha256, enabled));
}

async function prepareLinuxEnablement(current: ServerProfileRecord, t: TFn, approvedHostKeySha256?: string | null) {
  const normalized = normalizeServerInput({
    name: current.name,
    host: current.host,
    port: current.port,
    username: current.username,
    connectionType: current.connectionType,
    sshKeyId: current.sshKeyId ?? undefined,
    password: current.password ?? undefined,
    tags: current.tags,
    description: current.description,
    costAutoSync: current.costAutoSync,
    costMonthlyAmount: current.costMonthlyAmount?.toFixed(2),
    costCurrency: current.costCurrency as "CNY" | "USD" | "EUR" | "JPY" | "HKD",
    costProvider: current.costProvider,
  });
  const ssh = await buildSshParamsFromServer(current, current.sshKey ?? null, current.teamId);
  let hostKeySha256: string | null;
  try {
    hostKeySha256 = await requireProfileHostKey({
      ssh,
      pinnedHostKeySha256: current.hostKeySha256,
      approvedHostKeySha256,
    }, t);
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new BusinessError(t("backend.server.enable.connectionFailedDetails", {
      target: `${current.username}@${current.host}:${current.port}`,
      error: failureReason(error),
    }));
  }
  await verifyServerSshConnectivity(
    normalized,
    {
      ...current,
      hostKeySha256,
    },
    {
      failureMessage: t("backend.server.enable.connectionFailed", {
        target: `${current.username}@${current.host}:${current.port}`,
      }),
    },
  );

  if (current.storageNode) {
    try {
      if (usesRemoteStorage(current.storageNode.driver, current.host)) {
        await createRemoteDirectory({
          ...resolveStorageSshCredentials({ ...current.storageNode, server: { ...current, hostKeySha256 } }),
          remotePath: current.storageNode.basePath,
          recursive: true,
        });
      } else {
        await mkdir(current.storageNode.basePath, { recursive: true });
      }
    } catch (error) {
      throw new BusinessError(t("backend.server.enable.storagePrepareFailed", {
        target: `${current.username}@${current.host}:${current.port}`,
        path: current.storageNode.basePath,
        error: failureReason(error),
      }));
    }
  }
  return { ssh, hostKeySha256 };
}

async function toggleServerEnabledUnderLock(
  serverId: string, session?: TeamSession | null, approvedHostKeySha256?: string | null, enabled?: boolean,
) {
  const current = await findServerProfileForSession(serverId, session);
  const t = await serviceT();
  if (!current) throw new NotFoundError(t("backend.server.nodeNotFound"));

  if (current.enabled === enabled) return { ...await enrichServerForSession(current, session), onboardingWarnings: [] as string[] };
  if (!current.enabled) {
    const changedEndpoint = (error: unknown): never => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new ConflictError(t("backend.command.connectionChanged"));
      }
      throw error;
    };
    if (current.operatingSystem === "WINDOWS") {
      if (!current.rdpPassword) throw new ValidationError(t("backend.server.windowsPasswordRequiredToEnable"));
      const updated = await prisma.server.update({ where: { ...probeEndpointWhere(current, false), rdpPassword: current.rdpPassword }, data: { enabled: true }, include: SERVER_PROFILE_INCLUDE }).catch(changedEndpoint);
      return { ...await enrichServerForSession(updated, session), onboardingWarnings: [] as string[] };
    }
    const hasSshCredential = current.connectionType === "SSH_KEY"
      ? Boolean(current.sshKeyId && current.sshKey?.privateKey)
      : Boolean(current.password);
    if (
      current.managementMode === "AGENT" &&
      !hasSshCredential &&
      current.agentLastSeenAt &&
      Date.now() - current.agentLastSeenAt.getTime() < 90_000
    ) {
      const updated = await prisma.server.update({
        where: { ...probeEndpointWhere(current, false), agentTokenHash: current.agentTokenHash },
        data: { enabled: true, onboardingStatus: "READY", onboardingLastError: null },
        include: SERVER_PROFILE_INCLUDE,
      }).catch(changedEndpoint);
      return { ...await enrichServerForSession(updated, session), onboardingWarnings: [] as string[] };
    }
    const { ssh, hostKeySha256 } = await prepareLinuxEnablement(current, t, approvedHostKeySha256);

    const updated = await prisma.$transaction(async (tx) => {
      const updated = await tx.server.update({
        where: probeEndpointWhere(current, false),
        data: { enabled: true, hostKeySha256 },
      });
      if (current.storageNode) {
        await tx.storageNode.update({
          where: {
            id: current.storageNode.id, serverId, teamId: current.teamId,
            host: current.storageNode.host, port: current.storageNode.port, username: current.storageNode.username,
            hostKeySha256: current.storageNode.hostKeySha256, driver: current.storageNode.driver, basePath: current.storageNode.basePath,
          },
          data: {
            ...(current.storageNode.host == null && (current.storageNode.port ?? current.port) === current.port ? { hostKeySha256 } : {}),
            healthStatus: "UNKNOWN",
            lastHealthCheckAt: null,
            lastHealthError: null,
            lastHealthLatencyMs: null,
          },
        });
      }
      return updated;
    }).catch(changedEndpoint);
    if (isHostKeyReplacement(current.hostKeySha256, hostKeySha256)) {
      await auditHostKeyRetrust({
        session, serverId, teamId: current.teamId, previousHostKeySha256: current.hostKeySha256,
        hostKeySha256, via: "enable",
        storageNodesUpdated: current.storageNode?.host == null && (current.storageNode?.port ?? current.port) === current.port && current.storageNode ? 1 : 0,
      });
    }

    const onboardingWarnings: string[] = [];
    // A native vch-agent is installed and replaced through its own handover. The script installer would
    // put the older generation in its place, so a re-enabled host keeps the Agent it runs.
    const nativeAgent = isNativeAgentVersion(current.agentVersion);
    const installWarnings = current.managementMode === "AGENT" && !nativeAgent && !isLocalHostLiteral(current.host)
      ? await tryInstallLinuxAgent(updated, t) : [];
    if (current.storageNode) {
      try {
        const health = await checkStorageNodeHealth(current.storageNode.id, session);
        if (health.healthStatus === "UNHEALTHY") {
          onboardingWarnings.push(t("backend.server.enable.storageHealthFailed", {
            details: health.lastHealthError ? `: ${health.lastHealthError}` : "",
          }));
        }
      } catch (error) {
        onboardingWarnings.push(t("backend.server.enable.storageHealthRecordFailed", {
          error: failureReason(error),
        }));
      }
    }

    if (current.directGatewayDesiredEnabled && !isLocalHostLiteral(current.host)) {
      const directResult = await applyServerDirectGatewayState({
        serverId,
        expectedTeamId: current.teamId,
        enabled: true,
        bestEffort: true,
        publicProtocol: fromStoredDirectGatewayProtocol(current.directGatewayDesiredProtocol),
        publicDomain: current.directGatewayDesiredDomain ?? null,
        publicListen: true,
      });
      if (!directResult.enabled) {
        onboardingWarnings.push(t("backend.server.enable.gatewayFailed", {
          details: directResult.errorMessage ? `: ${directResult.errorMessage}` : "",
        }));
      }
    }

    if (!isLocalHostLiteral(current.host)) {
      try {
        const { dialect } = await detectOsDialect({ ...ssh, hostKeySha256 });
        await prisma.server.update({
          where: probeEndpointWhere(updated, true),
          data: {
            osDialect: serializeDialect(dialect),
            osInfo: dialect.distroName,
          },
        });
      } catch (error) {
        onboardingWarnings.push(t("backend.server.enable.osDetectFailed", {
          error: failureReason(error),
        }));
      }
    }

    const refreshed = await prisma.server.update({
      where: probeEndpointWhere(updated, true),
      data: onboardingState(onboardingWarnings),
      include: SERVER_PROFILE_INCLUDE,
    }).catch(changedEndpoint);

    const finalServer = { ...updated, ...(refreshed ?? {}) };
    return { ...await enrichServerForSession(finalServer, session), onboardingWarnings: [...onboardingWarnings, ...installWarnings] };
  }
  const updated = await prisma.server.update({
    where: { id: serverId, teamId: current.teamId ?? null },
    data: { enabled: false },
    include: SERVER_PROFILE_INCLUDE,
  });
  return { ...await enrichServerForSession(updated, session), onboardingWarnings: [] as string[] };
}
