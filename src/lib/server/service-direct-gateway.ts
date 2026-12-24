import type { TFn } from "@/lib/i18n/core";
import { prisma } from "@/lib/db";
import { withServerExclusive } from "@/lib/ssh/lifecycle-lock";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { buildSshParamsFromServer, execRemoteCommand, usesAgentOnly, writeRemoteFile } from "@/lib/ssh/client";
import { decryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import {
  buildInstallDirectGatewayCommand,
  buildUninstallDirectGatewayCommand,
  DIRECT_GATEWAY_DEFAULT_PORT,
  DIRECT_GATEWAY_HTTPS_PUBLIC_PORT,
} from "./direct-gateway";
import { deriveDirectGatewayServerKey, gatewayPredatesVerifiedUninstall } from "./direct-gateway-key";
import {
  buildInstallWindowsDirectGatewayCommand, buildPrepareWindowsDirectGatewayCommand, buildUninstallWindowsDirectGatewayCommand,
  buildWindowsDirectGatewaySource, WINDOWS_GATEWAY_KEY_FILE, WINDOWS_GATEWAY_SCRIPT_NAME,
} from "./windows-direct-gateway";
import { failureReason, safeRevalidatePath } from "./service-internals";
import { t } from "@/lib/i18n/service-translations";
import {
  clearDirectGatewayDbState, loadServerForDirectGateway, markDirectGatewayEnabledDb,
  type DirectGatewaySession, type GatewayOptions, type GatewayServer,
} from "./direct-gateway-state";
import { getConfiguredDirectAccessSecret, planGateway, probePublicDirectGatewayHealth, type GatewayPlan } from "./direct-gateway-plan";

export { getConfiguredDirectAccessSecret, probePublicDirectGatewayHealth, loadServerForDirectGateway };
export { normalizeDirectGatewayPublicDomain, resolveDirectGatewayBindAddress } from "./direct-gateway-plan";

export function removeDeletedServerGateway(server: GatewayServer) {
  return applyGatewayState({ serverId: server.id, enabled: false, bestEffort: true }, server, true);
}

export async function applyServerDirectGatewayState(input: GatewayOptions) {
  return withServerExclusive(input.serverId, () => applyServerDirectGatewayStateUnderLock(input));
}

export async function applyServerDirectGatewayStateUnderLock(input: GatewayOptions) {
  const server = await loadServerForDirectGateway(input.serverId, input.session);
  if (server && input.expectedTeamId !== undefined && server.teamId !== input.expectedTeamId) {
    throw new NotFoundError(t("backend.server.nodeNotFound"));
  }
  return applyGatewayState(input, server);
}

async function prepareGatewayCommand(
  input: GatewayOptions, server: GatewayServer, plan: GatewayPlan, deleted: boolean, t: TFn,
) {
  const { windows, basePath, bindAddress, keyVersion, publicHost, autoReverseProxy } = plan;
  let ssh: Awaited<ReturnType<typeof buildSshParamsFromServer>>;
  let command: string;
  let commandStdin: string | undefined;
  /** The command's text holds the gateway's key. */
  let keyInCommand = false;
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
      const usesAgentOnlyTransport = usesAgentOnly(ssh);
      // SSH keeps the key off the command line. Agent-only transport has no stdin, and its job keeps no text once done.
      if (!usesAgentOnlyTransport) commandStdin = `${directSecret}\n`;
      keyInCommand = usesAgentOnlyTransport;
      command = buildInstallDirectGatewayCommand({
        rootPath: basePath, port: DIRECT_GATEWAY_DEFAULT_PORT, bindAddress, autoReverseProxy,
        publicPort: autoReverseProxy ? DIRECT_GATEWAY_HTTPS_PUBLIC_PORT : undefined,
        tlsHost: publicHost,
        ...(usesAgentOnlyTransport ? { secret: directSecret } : { secretFromStdin: true }),
      });
    } else {
      command = `${buildUninstallDirectGatewayCommand()}
test "$(systemctl show -p ActiveState --value vcontrolhub-direct.service)" = inactive`;
    }
  }
  return { ssh, command, commandStdin, keyInCommand };
}

type GatewayCommand = Awaited<ReturnType<typeof prepareGatewayCommand>>;

async function installWindowsScript(
  ssh: GatewayCommand["ssh"], input: GatewayOptions, plan: GatewayPlan, t: TFn,
) {
  const { basePath, keyVersion, bindAddress } = plan;
  const prepared = await execRemoteCommand({ ...ssh, command: buildPrepareWindowsDirectGatewayCommand(), timeout: 30_000 });
  if (prepared.exitCode !== 0) throw new BusinessError(t("backend.server.windowsGatewayPrepareFailed", { details: (prepared.stderr || prepared.stdout).trim().slice(0, 500) }));
  const nativeDir = /^DIRECT_DIR=([A-Za-z]:\\[^\r\n]+)$/m.exec(prepared.stdout)?.[1];
  if (!nativeDir || nativeDir.includes("..") || !/\\VControlHub\\direct-gateway$/i.test(nativeDir)) {
    throw new BusinessError(t("backend.server.windowsGatewayInvalidDir"));
  }
  const remoteDir = `/${nativeDir.replaceAll("\\", "/")}`;
  const key = deriveDirectGatewayServerKey(getConfiguredDirectAccessSecret(), input.serverId, keyVersion, "WINDOWS");
  await writeRemoteFile({ ...ssh, remotePath: `${remoteDir}/${WINDOWS_GATEWAY_KEY_FILE}`, content: key });
  const gatewaySource = buildWindowsDirectGatewaySource({ rootPath: basePath, publicListen: bindAddress !== "127.0.0.1" });
  await writeRemoteFile({ ...ssh, remotePath: `${remoteDir}/${WINDOWS_GATEWAY_SCRIPT_NAME}`, content: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(gatewaySource, "utf8")]) });
}

async function runGatewayCommand(
  input: GatewayOptions, plan: GatewayPlan, prepared: GatewayCommand, t: TFn,
) {
  const { ssh, command, commandStdin, keyInCommand } = prepared;
  const { windows } = plan;
  /** The install script ran on a Linux node and stopped part-way. */
  let linuxInstallLeftovers = false;
  try {
    if (windows && input.enabled) {
      await installWindowsScript(ssh, input, plan, t);
    }
    const result = await execRemoteCommand({
      ...ssh,
      command,
      ...(commandStdin !== undefined ? { stdin: commandStdin } : {}),
      redactCommandWhenDone: keyInCommand,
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
    throw error;
  }
}

async function verifyGateway(input: GatewayOptions, plan: GatewayPlan, ssh: GatewayCommand["ssh"], t: TFn) {
  const { publicBaseUrl, autoReverseProxy, bindAddress, windows } = plan;
  const probe = await probePublicDirectGatewayHealth(publicBaseUrl);
  if (probe.ok) return;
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
  const planned = await planGateway(input, server, deleted, t);
  if ("skipped" in planned) return planned.skipped;
  const { plan } = planned;
  const { publicBaseUrl, bindAddress, keyVersion, autoReverseProxy, publicProtocol, publicDomain } = plan;
  let prepared: GatewayCommand;
  try {
    prepared = await prepareGatewayCommand(input, server, plan, deleted, t);
  } catch (error) {
    if (!input.bestEffort) throw error;
    return {
      enabled: false,
      publicBaseUrl: null,
      cleanupSkipped: true,
      errorMessage: failureReason(error),
    };
  }
  let cleanupSkipped = false;
  let errorMessage: string | null = null;
  if (!plan.isLocalHost) {
    // A lost response or partial install must still block transfer until a confirmed stop.
    if (input.enabled) {
      await prisma.server.update({
        where: { id: input.serverId, teamId: server.teamId, directGatewayKeyVersion: server.directGatewayKeyVersion },
        data: {
          directGatewayDesiredEnabled: true,
          directGatewayDesiredProtocol: publicProtocol === "https" ? "HTTPS" : "HTTP",
          directGatewayDesiredDomain: publicProtocol === "https" ? publicDomain : null,
        },
      });
    }
    try {
      await runGatewayCommand(input, plan, prepared, t);
    } catch (error) {
      if (!input.bestEffort) throw error;
      errorMessage = failureReason(error);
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
    if (!input.skipPublicHealthProbe && !plan.isLocalHost) {
      const failure = await verifyGateway(input, plan, prepared.ssh, t);
      if (failure) return failure;
    }
    await markDirectGatewayEnabledDb({
      serverId: input.serverId,
      keyVersion,
      publicBaseUrl,
    });
  } else if (!cleanupSkipped && !deleted) {
    await clearDirectGatewayDbState(input.serverId, gatewayPredatesVerifiedUninstall(server) ? keyVersion + 1 : undefined);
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
  return withServerExclusive(serverId, async () => {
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
