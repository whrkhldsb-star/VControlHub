import { mkdir } from "node:fs/promises";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { TFn } from "@/lib/i18n/core";
import { buildSshParamsFromServer, createRemoteDirectory } from "@/lib/ssh/client";
import { detectOsDialect, serializeDialect } from "@/lib/ssh/os-dialect";
import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { checkStorageNodeHealth } from "@/lib/storage/service-nodes";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";
import { installServerAgent } from "../agent-service";
import { applyServerDirectGatewayState, applyServerDirectGatewayStateUnderLock } from "../service-direct-gateway";
import { getErrorMessage, isLocalHostLiteral, sessionForTeamWhere, type ProfileSession } from "../service-internals";
import { probeEndpointWhere, type ServerProfileRecord } from "../service-profile-includes";

/**
 * Best-effort provisioning after a Linux node is saved: storage directory and
 * health, direct gateway, OS dialect and agent. Each failure becomes an
 * onboarding warning instead of failing the create.
 */
export async function provisionNewServer(ctx: {
  server: ServerProfileRecord;
  payload: { enableDirectGateway: boolean; directGatewayProtocol: "http" | "https"; directGatewayDomain?: string };
  managementMode: string;
  isLocalHost: boolean;
  connectivityVerified: boolean;
  configuredPath: string;
  storageNodeId: string;
  session: ProfileSession | null | undefined;
  t: TFn;
}): Promise<string[]> {
  const { server, payload, managementMode, isLocalHost, connectivityVerified, configuredPath, storageNodeId, session, t } = ctx;
  const warnings: string[] = [];
  let storageDirectoryReady = false;
  if (isLocalHost) {
    try {
      await mkdir(configuredPath, { recursive: true });
      storageDirectoryReady = true;
    } catch (error) {
      warnings.push(t("backend.server.onboarding.localStorageCreateFailed", {
        path: configuredPath,
        error: getErrorMessage(error),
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
        error: getErrorMessage(error),
      }));
    }
  }

  if (storageDirectoryReady && storageNodeId) {
    try {
      const health = await checkStorageNodeHealth(storageNodeId, sessionForTeamWhere(session));
      if (health.healthStatus === "UNHEALTHY") {
        warnings.push(t("backend.server.onboarding.storageHealthFailed", {
          path: configuredPath,
          details: health.lastHealthError ? `: ${health.lastHealthError}` : "",
        }));
      }
    } catch (error) {
      warnings.push(t("backend.server.onboarding.storageHealthRecordFailed", {
        path: configuredPath,
        error: getErrorMessage(error),
      }));
    }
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
    try {
      const dialectSsh = await buildSshParamsFromServer(server, server.sshKey ?? null, server.teamId);
      const dialect = await detectOsDialect(dialectSsh);
      await prisma.server.update({
        where: probeEndpointWhere(server, true),
        data: {
          osDialect: serializeDialect(dialect),
          osInfo: dialect.distroName,
        },
      });
    } catch (error) {
      warnings.push(t("backend.server.onboarding.osDetectFailed", {
        error: getErrorMessage(error),
      }));
    }
  }

  if (managementMode === "AGENT" && !isLocalHost && connectivityVerified) {
    try {
      await installServerAgent(server.id, server.teamId, probeEndpointWhere(server, true));
    } catch (error) {
      warnings.push(t("backend.server.agentInstallFailed", { error: getErrorMessage(error) }));
    }
  }

  return warnings;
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
        await checkStorageNodeHealth(storageNode.id, session).catch(() => null);
      } catch (error) {
        warnings.push(t("backend.server.update.remoteStorageFailed", {
          path: targetPath,
          error: getErrorMessage(error),
        }));
      }
      if (rootMoved && server.directGatewayDesiredEnabled) {
        warnings.push(...await moveDirectGatewayRoot(lifecycleLockHeld, server, storageNode.id, targetPath, session, t));
      }
    } else {
      try {
        await mkdir(targetPath, { recursive: true });
      } catch (error) {
        warnings.push(t("backend.server.update.localStorageFailed", {
          path: targetPath,
          error: getErrorMessage(error),
        }));
      }
    }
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
    return [t("backend.server.update.directGatewayRootFailed", { path: targetPath, error: getErrorMessage(error) })];
  }
}
