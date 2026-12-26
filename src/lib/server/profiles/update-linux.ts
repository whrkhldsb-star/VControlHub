import { Prisma, type Server } from "@prisma/client";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/core";
import { buildSshParamsFromServer } from "@/lib/ssh/client";
import { isHostKeyReplacement } from "@/lib/ssh/host-key";
import { assertSshKeyTeam, encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { sshBoundDrivers } from "@/lib/storage/drivers/capabilities";
import { revokeInheritedSftpShares, revokeNodeShares } from "@/lib/storage/node-root";
import { localBasePathBelongsToTenant } from "@/lib/storage/path-utils";
import { parseServerSyncTargetAuth } from "@/lib/sync/target-auth";
import { awaitPreviousAgentIdle, discardInstallSlots, installServerAgentUnderLock, removeAgentFromHost, resetAgentForModeChange } from "../agent-service";
import { isNativeAgentVersion } from "../agent-version";
import { normalizeServerInput } from "../config";
import { mayHaveManagedGateway, firstDirectGatewayKeyVersion } from "../direct-gateway-key";
import { auditHostKeyRetrust, boundStorageNodeWhere } from "../host-key-reverify";
import { storagePathSchema } from "../schema";
import { countActiveFileProxies } from "../service-deletion-impact";
import { assertServerHostAllowedForSession, isLocalHostLiteral } from "../host-address";
import { enrichServerForSession, failureReason, type ServerWithRelations, sessionForTeamWhere, verifyServerSshConnectivity } from "../service-internals";
import { assertNoDuplicateServerHost, lockServerHost } from "../duplicate-host";
import { serverProfileChanges, type ServerProfileChanges } from "../profile-audit";
import { findServerProfileForSession, probeEndpointWhere, savedProfileBinding } from "../service-profile-includes";
import { profileUpdateWhere, resolveAuthorizedPolicyTags, type ProfileUpdate } from "../service-profile-input";
import { applyStoragePathChange, onboardingState, recheckLinuxSetup, usesRemoteStorage } from "./provisioning";
import { findSshKeyForServer, requireProfileHostKey, type PreflightSshKey } from "./ssh-preflight";

function planStorageUpdate({ current, input, session }: ProfileUpdate, t: TFn) {
  const storagePath = storagePathSchema.parse(input.storagePath?.trim() || undefined);
  const priorNode = current.storageNode;
  const moveRoot = Boolean(priorNode && storagePath && storagePath !== priorNode.basePath);
  // The storage directory is touched only when the path changes or a repair is asked for: the edit form always
  // sends the path, and every save of any field (a tag, a description) used to log in over SSH to create it again.
  const touchStorage = moveRoot || input.repairStoragePath === true;
  const recheckSetup = touchStorage && current.enabled && current.onboardingStatus === "NEEDS_ATTENTION";
  const remoteNode = priorNode && usesRemoteStorage(priorNode.driver, current.host);
  if (priorNode && touchStorage && !remoteNode && session && !isGlobalTeamManager(session)
    && (!session.currentTeamId || !localBasePathBelongsToTenant(storagePath || priorNode.basePath, session.currentTeamId))) {
    throw new ForbiddenError(t("backend.server.localHostPlatformOnly"));
  }
  return { storagePath, priorNode, moveRoot, touchStorage, recheckSetup };
}

async function prepareLinuxConnection({ current, input, session, reconfigureAgent }: ProfileUpdate, t: TFn) {
  const removeSshCredential = input.removeSshCredential === true;
  const requestedManagementMode = input.managementMode ?? current.managementMode;
  if (removeSshCredential) {
    if (requestedManagementMode !== "AGENT") {
      throw new ValidationError(t("backend.server.removeCredentialsAgentOnly"));
    }
    if (reconfigureAgent || !current.agentTokenHash || !current.agentLastSeenAt || Date.now() - current.agentLastSeenAt.getTime() >= 90_000) {
      throw new ValidationError(t("backend.server.waitFreshAgentHeartbeat"));
    }
  }

  const connectionType = input.connectionType ?? current.connectionType;
  if (reconfigureAgent && !(connectionType === "SSH_KEY" ? input.sshKeyId?.trim() : input.password?.trim())) {
    throw new ValidationError(t("backend.server.switchNeedsSsh"));
  }
  const normalized = normalizeServerInput({
    name: input.name ?? current.name,
    host: input.host ?? current.host,
    port: input.port ? Number(input.port) : current.port,
    username: input.username ?? current.username,
    connectionType,
    managementMode: input.managementMode ?? current.managementMode,
    sshKeyId: input.sshKeyId ?? current.sshKeyId ?? undefined,
    password: input.password ?? current.password ?? undefined,
    tags: input.tags ?? current.tags,
    description: input.description ?? current.description,
    costAutoSync: input.costAutoSync ?? current.costAutoSync,
    costMonthlyAmount:
      input.costMonthlyAmount !== undefined
        ? input.costMonthlyAmount
        : current.costMonthlyAmount?.toFixed(2),
    costCurrency: input.costCurrency ?? (current.costCurrency as "CNY" | "USD" | "EUR" | "JPY" | "HKD"),
    costProvider: input.costProvider ?? current.costProvider,
  });
  await assertServerHostAllowedForSession(normalized.host, session, t, normalized.port);

  let updateSshKey: PreflightSshKey | null = current.sshKey ?? null;
  if (
    normalized.connectionType === "SSH_KEY" &&
    normalized.sshKeyId &&
    normalized.sshKeyId !== current.sshKeyId
  ) {
    updateSshKey = await findSshKeyForServer(normalized.sshKeyId, session, t);
  }

  if (!removeSshCredential && normalized.connectionType === "SSH_KEY" && updateSshKey) {
    assertSshKeyTeam(updateSshKey, current.teamId);
  }

  if (normalized.managementMode === "DIRECT") {
    const hasNextCredential = normalized.connectionType === "SSH_KEY"
      ? Boolean(normalized.sshKeyId && updateSshKey?.privateKey)
      : Boolean(normalized.password);
    if (!hasNextCredential) {
      throw new ValidationError(t("backend.server.directRequiresCredential"));
    }
  }
  return { normalized, updateSshKey, removeSshCredential };
}

export async function updateLinuxServerProfile(change: ProfileUpdate, t: TFn) {
  const { current, input, session, billing, reconfigureAgent } = change;
  const serverId = current.id;
  const authorizedPolicyTags = resolveAuthorizedPolicyTags(input.policyTags, current.policyTags ?? [], session);
  const { storagePath, priorNode, moveRoot, touchStorage, recheckSetup } = planStorageUpdate(change, t);
  const { normalized, updateSshKey, removeSshCredential } = await prepareLinuxConnection(change, t);

  // Assigned under host lock before post-update onboarding uses it.
  let updated: Server;
  let profileChanges: ServerProfileChanges = {};
  const onboardingWarnings: string[] = [];
  const releaseHostLock = await lockServerHost(normalized.host);
  try {
    await assertNoDuplicateServerHost({ host: normalized.host, port: normalized.port, operatingSystem: "LINUX" }, { excludeId: serverId, session: sessionForTeamWhere(session) });

    // The preflight below logs in to the new endpoint. With the stored password that hands it to whatever now
    // answers there: someone allowed to edit a server, but never told its root password, could point it at their
    // own sshd and read the password from its log. A new endpoint therefore needs the password typed again.
    // (A key is safe to keep: the server only ever sees a signature.)
    const endpointChanged =
      normalized.host !== current.host || normalized.port !== current.port || normalized.username !== current.username;
    if (endpointChanged && (mayHaveManagedGateway(current) || (priorNode?.publicBaseUrl && priorNode.directAccessMode !== "PROXY"))) {
      throw new BusinessError(t("backend.server.transfer.disableGateway"));
    }
    // The temporary proxy holds its original directory open. Its PID can only be checked or stopped on that endpoint.
    if ((endpointChanged || moveRoot) && await countActiveFileProxies(serverId, prisma)) {
      throw new BusinessError(t("backend.server.transfer.blocker.fileProxies"));
    }
    if (normalized.connectionType === "PASSWORD" && endpointChanged && !input.password) {
      throw new ValidationError(t("backend.server.endpointChangeNeedsPassword"));
    }

    const connectionChanged =
      normalized.host !== current.host ||
      normalized.port !== current.port ||
      normalized.username !== current.username ||
      normalized.connectionType !== current.connectionType ||
      reconfigureAgent ||
      normalized.sshKeyId !== current.sshKeyId ||
      (normalized.connectionType === "PASSWORD" && !!input.password) ||
      // The operator confirmed a fingerprint that differs from the saved pin (reinstalled VPS): verify and re-pin it.
      isHostKeyReplacement(current.hostKeySha256, input.approvedHostKeySha256);

    const nextServerForPreflight: ServerWithRelations = {
      ...current,
      managementMode: "DIRECT",
      host: normalized.host,
      port: normalized.port,
      username: normalized.username,
      connectionType: normalized.connectionType,
      sshKeyId:
        normalized.connectionType === "SSH_KEY" ? normalized.sshKeyId! : null,
      password:
        normalized.connectionType === "PASSWORD" && input.password
          ? encryptServerPassword(input.password)
          : current.password,
      sshKey: normalized.connectionType === "SSH_KEY" ? updateSshKey : null,
    };
    let hostKeySha256 = current.hostKeySha256 ?? null;
    if (connectionChanged || (recheckSetup && !removeSshCredential && (nextServerForPreflight.password || nextServerForPreflight.sshKey))) {
      const nextSsh = await buildSshParamsFromServer(
        { ...nextServerForPreflight, operatingSystem: "LINUX", managementMode: nextServerForPreflight.managementMode ?? "DIRECT", hostKeySha256: nextServerForPreflight.hostKeySha256 ?? null },
        nextServerForPreflight.sshKey,
      );
      hostKeySha256 = await requireProfileHostKey({
        ssh: nextSsh,
        pinnedHostKeySha256:
          normalized.host === current.host && normalized.port === current.port ? current.hostKeySha256 : null,
        approvedHostKeySha256: input.approvedHostKeySha256 || input.hostKeySha256,
      }, t);
      nextServerForPreflight.hostKeySha256 = hostKeySha256;
      await verifyServerSshConnectivity(normalized, nextServerForPreflight);
      if (reconfigureAgent && current.managementMode === "AGENT") {
        // Retiring the identity revokes the credential the running Agent reports its claimed work with.
        await awaitPreviousAgentIdle(serverId);
        const originalEndpoint = normalized.host === current.host && normalized.port === current.port;
        const cleanup = await removeAgentFromHost(serverId, originalEndpoint ? { ...nextSsh, hostKeySha256 } : undefined);
        if (!cleanup.removed) onboardingWarnings.push(t(cleanup.requested ? "backend.server.agentCleanupRequested" : "backend.server.agentCleanupPendingLinux"));
      }
    }

    const update = {
      where: profileUpdateWhere(current, session),
      data: {
        ...billing,
        ...(reconfigureAgent ? resetAgentForModeChange() : {}),
        name: normalized.name,
        host: normalized.host,
        port: normalized.port,
        username: normalized.username,
        connectionType: normalized.connectionType,
        managementMode: normalized.managementMode,
        hostKeySha256,
        sshKeyId:
          removeSshCredential ? null : normalized.connectionType === "SSH_KEY" ? normalized.sshKeyId! : null,
        ...(removeSshCredential || normalized.connectionType !== "PASSWORD" ? { password: null }
          : input.password ? { password: encryptServerPassword(input.password) } : {}),
        ...(endpointChanged && { publicUrl: null, directGatewayDesiredDomain: null,
          directGatewayKeyVersion: Math.max(firstDirectGatewayKeyVersion(current.operatingSystem), current.directGatewayKeyVersion) + 1 }),
        description: normalized.description,
        tags: normalized.tags,
        ...(authorizedPolicyTags !== undefined ? { policyTags: authorizedPolicyTags } : {}),
        costAutoSync: normalized.costAutoSync,
        costMonthlyAmount: normalized.costMonthlyAmount ? new Prisma.Decimal(normalized.costMonthlyAmount) : null,
        costCurrency: normalized.costCurrency,
        costProvider: normalized.costProvider,
        // Only an explicit choice changes it: a caller that does not send it keeps the server's own.
        ...(input.syncTargetAuth ? { syncTargetAuth: parseServerSyncTargetAuth(input.syncTargetAuth) } : {}),
        ...(input.enabled !== undefined && { enabled: input.enabled }),
      },
    } satisfies Prisma.ServerUpdateArgs;
    profileChanges = serverProfileChanges(current, update.data,
      moveRoot && priorNode ? [["storagePath", priorNode.basePath, storagePath ?? null]] : []);
    // Same address, different key: the pin was replaced after an explicit approval.
    const pinReplaced = normalized.host === current.host && normalized.port === current.port
      && isHostKeyReplacement(current.hostKeySha256, hostKeySha256);
    let retrustedStorageNodes = 0;
    updated = endpointChanged || moveRoot || pinReplaced || reconfigureAgent ? await prisma.$transaction(async (tx) => {
      const saved = await tx.server.update(update);
      // A staged candidate's proof binds the endpoint, so a new one voids it: left staged, it would keep an Agent
      // that stays paired (a native vch-agent on a new SSH port) draining until the slot expired.
      if (reconfigureAgent || (endpointChanged && current.managementMode === "AGENT")) await discardInstallSlots(tx, serverId);
      if (pinReplaced) {
        retrustedStorageNodes = (await tx.storageNode.updateMany({
          where: boundStorageNodeWhere(current, current.port),
          data: { hostKeySha256 },
        })).count;
      }
      if (endpointChanged) {
        await revokeInheritedSftpShares(tx, current, normalized);
        await tx.storageNode.updateMany({ where: { serverId, driver: { in: sshBoundDrivers }, teamId: current.teamId }, data: { directAccessMode: "PROXY", publicBaseUrl: null } });
      }
      if (moveRoot && priorNode) {
        await tx.storageNode.update({
          where: { id: priorNode.id, serverId, teamId: current.teamId, driver: priorNode.driver, basePath: priorNode.basePath, host: priorNode.host, port: priorNode.port, username: priorNode.username },
          data: { basePath: storagePath, ...revokeNodeShares() },
        });
      }
      return saved;
    }) : await prisma.server.update(update);
    if (pinReplaced) {
      await auditHostKeyRetrust({
        session, serverId, teamId: current.teamId, previousHostKeySha256: current.hostKeySha256,
        hostKeySha256, storageNodesUpdated: retrustedStorageNodes, via: "update",
      });
    }
  } finally {
    await releaseHostLock();
  }

  const binding = savedProfileBinding(updated);
  if (reconfigureAgent && updated.managementMode === "AGENT" && updated.enabled && !isLocalHostLiteral(updated.host)) {
    // The script installer would put the older generation in place of a native vch-agent: the new host is
    // handed over to vch-agent again through the unified installer.
    if (isNativeAgentVersion(current.agentVersion)) onboardingWarnings.push(t("backend.server.nativeAgentHandoverRequired"));
    else {
      try { await installServerAgentUnderLock(serverId, updated.teamId, binding); }
      catch (error) { onboardingWarnings.push(t("backend.server.agentInstallFailed", { error: failureReason(error) })); }
    }
  }
  if (current.storageNode && touchStorage) {
    const profile = await findServerProfileForSession(serverId, session, binding);
    const node = profile?.storageNode;
    const prior = current.storageNode;
    if (!profile || !node || prior.id !== node.id || prior.teamId !== node.teamId || prior.driver !== node.driver ||
      (storagePath || prior.basePath) !== node.basePath || prior.host !== node.host || prior.port !== node.port || prior.username !== node.username) {
      throw new NotFoundError(t("backend.server.nodeNotFound"));
    }
    const setupWarnings = await applyStoragePathChange(reconfigureAgent, profile, moveRoot, session, t);
    if (recheckSetup) setupWarnings.push(...await recheckLinuxSetup(profile, moveRoot, t));
    onboardingWarnings.push(...setupWarnings);
    // Only an explicit recheck moves the setup state. An edit reports its warnings but never takes a ready server off command targets.
    if (updated.enabled && recheckSetup) {
      await prisma.server.update({
        where: {
          ...probeEndpointWhere(updated, true),
          storageNode: { is: { id: node.id, teamId: node.teamId, driver: node.driver, basePath: node.basePath,
            host: node.host, port: node.port, username: node.username, hostKeySha256: node.hostKeySha256 } },
        },
        data: onboardingState(setupWarnings),
      });
    }
  }

  const refreshed = await findServerProfileForSession(serverId, session, binding);
  if (!refreshed) throw new NotFoundError(t("backend.server.nodeNotFound"));
  if (!onboardingWarnings.length && refreshed.onboardingStatus === "NEEDS_ATTENTION" && refreshed.onboardingLastError) {
    onboardingWarnings.push(refreshed.onboardingLastError);
  }

  return {
    ...await enrichServerForSession(refreshed, session),
    onboardingWarnings,
    profileChanges,
  };
}
