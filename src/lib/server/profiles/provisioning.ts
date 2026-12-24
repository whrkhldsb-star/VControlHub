import { mkdir } from "node:fs/promises";
import type { Server } from "@prisma/client";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { TFn } from "@/lib/i18n/core";
import { buildSshParamsFromServer, createRemoteDirectory } from "@/lib/ssh/client";
import { detectOsDialect, serializeDialect } from "@/lib/ssh/os-dialect";
import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { checkStorageNodeHealth } from "@/lib/storage/service-nodes";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { installServerAgent } from "../agent-service";
import { applyServerDirectGatewayState, applyServerDirectGatewayStateUnderLock, probePublicDirectGatewayHealth } from "../service-direct-gateway";
import { isLocalHostLiteral } from "../host-address";
import { failureReason, type ProfileSession, sessionForTeamWhere } from "../service-internals";
import { probeEndpointWhere, type ServerProfileRecord } from "../service-profile-includes";

export function onboardingState(warnings: string[]) {
  return {
    onboardingStatus: warnings.length ? "NEEDS_ATTENTION" as const : "READY" as const,
    onboardingLastError: warnings.length ? warnings.join(" ").slice(0, 2000) : null,
  };
}

async function storageWarnings(id: string, path: string, session: TeamSession | null | undefined, t: TFn) {
  try {
    const health = await checkStorageNodeHealth(id, session);
    if (health.healthStatus === "UNHEALTHY" || health.healthStatus === "UNKNOWN") {
      return [t("backend.server.onboarding.storageHealthFailed", {
        path, details: health.lastHealthError ? `: ${health.lastHealthError}` : "",
      })];
    }
    return [];
  } catch (error) {
    return [t("backend.server.onboarding.storageHealthRecordFailed", { path, error: failureReason(error) })];
  }
}

async function detectServerOs(server: ServerProfileRecord, t: TFn) {
  try {
    const ssh = await buildSshParamsFromServer(server, server.sshKey ?? null, server.teamId);
    const { dialect } = await detectOsDialect(ssh);
    await prisma.server.update({
      where: probeEndpointWhere(server, true),
      data: { osDialect: serializeDialect(dialect), osInfo: dialect.distroName },
    });
    return [];
  } catch (error) {
    return [t("backend.server.onboarding.osDetectFailed", { error: failureReason(error) })];
  }
}

/**
 * Best-effort provisioning after a Linux node is saved: storage directory and
 * health, direct gateway and OS dialect. Each failure becomes an
 * onboarding warning instead of failing the create.
 */
export async function provisionNewServer(ctx: {
  server: ServerProfileRecord;
  payload: { enableDirectGateway: boolean; directGatewayProtocol: "http" | "https"; directGatewayDomain?: string };
  isLocalHost: boolean;
  connectivityVerified: boolean;
  configuredPath: string;
  storageNodeId: string;
  session: ProfileSession | null | undefined;
  t: TFn;
}): Promise<string[]> {
  const { server, payload, isLocalHost, connectivityVerified, configuredPath, storageNodeId, session, t } = ctx;
  const warnings: string[] = [];
  let storageDirectoryReady = false;
  if (isLocalHost) {
    try {
      await mkdir(configuredPath, { recursive: true });
      storageDirectoryReady = true;
    } catch (error) {
      warnings.push(t("backend.server.onboarding.localStorageCreateFailed", {
        path: configuredPath,
        error: failureReason(error),
      }));
    }
  } else if (connectivityVerified) {
    try {
      await createRemoteDirectory({
        ...(await buildSshParamsFromServer(server, server.sshKey ?? null, server.teamId)),
        remotePath: configuredPath,
        recursive: true,
      });
      storageDirectoryReady = true;
    } catch (error) {
      warnings.push(t("backend.server.onboarding.remoteStorageCreateFailed", {
        path: configuredPath,
        error: failureReason(error),
      }));
    }
  }

  if (storageDirectoryReady && storageNodeId) {
    warnings.push(...await storageWarnings(storageNodeId, configuredPath, sessionForTeamWhere(session), t));
  }

  if (payload.enableDirectGateway && !isLocalHost && connectivityVerified) {
    const directResult = await applyServerDirectGatewayState({
      serverId: server.id,
      expectedTeamId: server.teamId,
      enabled: true,
      bestEffort: true,
      publicProtocol: payload.directGatewayProtocol,
      publicDomain: payload.directGatewayDomain?.trim() || null,
      publicListen: true,
    });
    if (!directResult.enabled) {
      warnings.push(t("backend.server.onboarding.gatewayFailed", {
        details: directResult.errorMessage ? `: ${directResult.errorMessage}` : "",
      }));
    }
  }

  // Best-effort OS dialect probe during onboarding so reload/AI commands
  // can use the right service manager without a manual "Detect OS" click first.
  if (!isLocalHost && connectivityVerified) {
    warnings.push(...await detectServerOs(server, t));
  }

  return warnings;
}

/** Installation is advisory once SSH is verified. Only setup blockers affect command readiness. */
export async function tryInstallLinuxAgent(server: Server, t: TFn) {
  try {
    await installServerAgent(server.id, server.teamId, probeEndpointWhere(server, true));
    return [];
  } catch (error) {
    return [t("backend.server.agentInstallFailed", { error: failureReason(error) })];
  }
}

export function usesRemoteStorage(driver: string, host: string) {
  return driver ? findStorageDriverCapabilities(driver)?.serverBinding === "ssh" : !isLocalHostLiteral(host);
}

/**
 * Move the bound storage root (empty storagePath keeps it) and/or recreate its
 * directory; returns warnings instead of failing the update.
 */
export async function applyStoragePathChange(
  lifecycleLockHeld: boolean,
  server: ServerProfileRecord,
  rootMoved: boolean,
  session: TeamSession | null | undefined,
  t: TFn,
): Promise<string[]> {
  const storageNode = server.storageNode;
  const warnings: string[] = [];
  if (storageNode) {
    const targetPath = storageNode.basePath;
    if (usesRemoteStorage(storageNode.driver, server.host)) {
      try {
        await createRemoteDirectory({
          ...resolveStorageSshCredentials({ ...storageNode, server }),
          remotePath: targetPath,
          recursive: true,
        });
        warnings.push(...await storageWarnings(storageNode.id, targetPath, session, t));
      } catch (error) {
        warnings.push(t("backend.server.update.remoteStorageFailed", {
          path: targetPath,
          error: failureReason(error),
        }));
      }
      if (rootMoved && server.directGatewayDesiredEnabled) {
        warnings.push(...await moveDirectGatewayRoot(lifecycleLockHeld, server, storageNode.id, targetPath, session, t));
      }
    } else {
      try {
        await mkdir(targetPath, { recursive: true });
        warnings.push(...await storageWarnings(storageNode.id, targetPath, session, t));
      } catch (error) {
        warnings.push(t("backend.server.update.localStorageFailed", {
          path: targetPath,
          error: failureReason(error),
        }));
      }
    }
  }
  return warnings;
}

/** Verify the other setup items without reinstalling services or rotating credentials. */
export async function recheckLinuxSetup(server: ServerProfileRecord, rootMoved: boolean, t: TFn) {
  const warnings = isLocalHostLiteral(server.host) ? [] : await detectServerOs(server, t);
  // Moving the root has already reinstalled and probed the gateway, invalidating this snapshot. While direct
  // links are paused (an operator's choice or a failed root move), downloads go through the hub, so the
  // gateway cannot block setup.
  if (!server.directGatewayDesiredEnabled || rootMoved || server.storageNode?.directAccessMode === "PROXY") return warnings;
  const gateway = server.publicUrl && server.fileProxyPort
    ? await probePublicDirectGatewayHealth(server.publicUrl, { attempts: 1 }) : null;
  if (!gateway?.ok) {
    warnings.push(t("backend.server.onboarding.gatewayFailed", { details: gateway?.error ? `: ${gateway.error}` : "" }));
  }
  return warnings;
}

/**
 * The direct gateway serves the root it was installed with. After the
 * storage root moves it would keep answering direct links from the old
 * folder (a same-named file there returned old bytes with a 200, which the
 * fallback cannot notice). Reinstall it on the new root; if that fails,
 * stop handing out direct links until it is fixed.
 */
async function moveDirectGatewayRoot(
  lifecycleLockHeld: boolean,
  server: ServerProfileRecord,
  storageNodeId: string,
  targetPath: string,
  session: TeamSession | null | undefined,
  t: TFn,
): Promise<string[]> {
  try {
    const apply = lifecycleLockHeld ? applyServerDirectGatewayStateUnderLock : applyServerDirectGatewayState;
    await apply({
      serverId: server.id,
      expectedTeamId: server.teamId,
      enabled: true,
      session,
      publicProtocol: server.directGatewayDesiredProtocol === "HTTPS" ? "https" : "http",
      publicDomain: server.directGatewayDesiredDomain,
    });
    return [];
  } catch (error) {
    await prisma.storageNode.update({ where: { id: storageNodeId, serverId: server.id, teamId: server.teamId }, data: { directAccessMode: "PROXY" } }).catch(() => undefined);
    return [t("backend.server.update.directGatewayRootFailed", { path: targetPath, error: failureReason(error) })];
  }
}
