import type { Prisma } from "@prisma/client";

import { isGlobalTeamManager, activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { isUniqueViolation, prisma } from "@/lib/db";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/core";
import { serviceT } from "@/lib/i18n/service-locale";
import { normalizePublicBaseUrl } from "@/lib/security/public-http-url";
import { storageDriverCapabilities } from "./drivers/capabilities";
import {
  assertCustomerSftpHostAllowed,
  assertServerInTeamScope,
  assertServersManageableForStorage,
  ensureDefaultNodeState,
  lockStorageServer,
  type TeamSession,
} from "./node-binding";
import { encryptWebdavConfig, safeNodeDto, STORAGE_NODE_SERVER_INCLUDE } from "./node-config";
import { sameStorageRoot, type StorageRoot } from "./node-root";
import { localBasePathBelongsToTenant } from "./path-utils";
import { updateStorageNodeSchema, type UpdateStorageNodeInput } from "./schema";

/** Validate the effective configuration, including fields omitted by a partial update. */
async function resolveStorageNodeConfig(
  current: Prisma.StorageNodeGetPayload<{ include: typeof STORAGE_NODE_SERVER_INCLUDE }>,
  payload: ReturnType<typeof updateStorageNodeSchema.parse>,
  t: TFn,
  session?: TeamSession | null,
) {
  const nextDriver = payload.driver ?? current.driver;
  const driverChanged = nextDriver !== current.driver;
  const capabilities = storageDriverCapabilities[nextDriver];
  const ssh = capabilities.serverBinding === "ssh";
  const fileShare = capabilities.serverBinding === "file-share";
  const endpointConfig = capabilities.rootIdentity === "endpoint-config";
  if ((driverChanged && (storageDriverCapabilities[current.driver].serverBinding === "file-share" || fileShare))
      || (fileShare && ((payload.basePath && payload.basePath !== "/") || payload.serverId && current.agentFileShare && payload.serverId !== current.agentFileShare.serverId))) {
    throw new ValidationError(t("backend.fileAgent.separateDrive"));
  }
  // Apply driver-specific constraints even when PATCH omitted the driver.
  updateStorageNodeSchema.parse({ ...payload, driver: nextDriver });
  const webdavConfigEncrypted = endpointConfig
    ? payload.webdavConfig
      ? encryptWebdavConfig(payload.webdavConfig, driverChanged ? null : current.webdavConfigEncrypted)
      : driverChanged || !current.webdavConfigEncrypted
        ? (() => { throw new ValidationError(t("backend.webdav.configurationRequired")); })()
        : current.webdavConfigEncrypted
    : null;
  if (current.isDefault && payload.isDefault === false) {
    throw new BusinessError(t("backend.storage.defaultMustBeReplacedFirst"));
  }
  if (current.isDefault && driverChanged) {
    throw new BusinessError(t("backend.storage.defaultDriverLocked"));
  }
  const nextServerId =
    payload.serverId === undefined
      ? (driverChanged ? undefined : current.serverId ?? undefined)
      : (payload.serverId ?? undefined);
  const nextHost =
    payload.host === undefined
      ? (driverChanged ? undefined : current.host ?? undefined)
      : (payload.host ?? undefined);
  const nextPort = payload.port === undefined ? (driverChanged ? null : current.port) : payload.port;
  const nextUsername =
    payload.username === undefined ? (driverChanged ? null : current.username) : payload.username;

  if (ssh && !nextServerId) {
    // Rows saved before a server was required stay listable and renamable, but they cannot be pointed
    // at another host, and no other node can become one, without the server that supplies the credentials.
    // compat(remove by 2027-06-30): SFTP nodes saved before a server was required stay usable until they are bound to one.
    const legacyUnbound = !driverChanged && !current.serverId && Boolean(current.host);
    const hostUntouched = (nextHost ?? null) === (current.host ?? null);
    if (!legacyUnbound || !hostUntouched) {
      throw new ValidationError(t("backend.storage.sftpNeedsServer"));
    }
  }
  if (session && !isGlobalTeamManager(session) && capabilities.transport === "filesystem" &&
      (driverChanged || (payload.basePath !== undefined && payload.basePath !== current.basePath)) &&
      (!session.currentTeamId || !localBasePathBelongsToTenant(payload.basePath ?? current.basePath, session.currentTeamId))) {
    throw new ValidationError(t("backend.storage.localPathOutsideCustomer"));
  }
  const nextAccessMode = endpointConfig ? "PROXY" : payload.directAccessMode ?? (driverChanged ? "PROXY" : current.directAccessMode);
  const nextPublicBaseUrl = endpointConfig || fileShare ? null : payload.publicBaseUrl === undefined
    ? (driverChanged ? null : current.publicBaseUrl) : normalizePublicBaseUrl(payload.publicBaseUrl);
  if (nextAccessMode !== "PROXY" && !nextPublicBaseUrl) {
    throw new ValidationError(t("backend.storage.urlRequired"));
  }

  if (payload.serverId) {
    await assertServerInTeamScope(payload.serverId, session);
  }

  const nextRoot: StorageRoot = {
    driver: nextDriver,
    basePath: payload.basePath ?? current.basePath,
    host: ssh ? nextHost ?? null : null,
    port: ssh ? nextPort : null,
    username: ssh ? nextUsername : null,
    webdavConfigEncrypted,
    serverId: endpointConfig || fileShare ? null : nextServerId ?? null,
  };
  const rootChanged = !sameStorageRoot(current, nextRoot) ||
    (fileShare && !current.agentFileShare && Boolean(payload.serverId));
  if (rootChanged) {
    // Re-rooting, rebinding or unbinding a server-backed node: both the old and
    // the new server must be editable by a customer caller.
    await assertServersManageableForStorage([
      current.serverId, current.agentFileShare?.serverId, nextRoot.serverId,
      fileShare ? payload.serverId : null,
    ], session);
  }
  if (ssh && nextRoot.host && (driverChanged || nextRoot.host !== current.host)) {
    await assertCustomerSftpHostAllowed(nextRoot.host, session);
  }
  return { driverChanged, ssh, fileShare, nextServerId, nextRoot, rootChanged, nextAccessMode, nextPublicBaseUrl };
}

export async function updateStorageNode(
  input: UpdateStorageNodeInput,
  session?: TeamSession | null,
) {
  const payload = updateStorageNodeSchema.parse(input);
  const current = session
    ? await prisma.storageNode.findFirst({
        where: { id: payload.storageNodeId, ...activeCustomerTeamWhere(session) },
        include: STORAGE_NODE_SERVER_INCLUDE,
      })
    : await prisma.storageNode.findUnique({
        where: { id: payload.storageNodeId },
        include: STORAGE_NODE_SERVER_INCLUDE,
      });

  const t = await serviceT();
  if (!current) {
    throw new NotFoundError(t("backend.storage.nodeNotFound"));
  }

  const {
    driverChanged, ssh, fileShare, nextServerId, nextRoot, rootChanged, nextAccessMode, nextPublicBaseUrl,
  } = await resolveStorageNodeConfig(current, payload, t, session);

  // Promote, then retire the previous default, in one transaction under the
  // customer's default lock (see createStorageNode).
  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      if (payload.isDefault) await lockForTransaction(tx, "storage-node-default", current.teamId ?? "platform");
      if (rootChanged) await lockForTransaction(tx, "storage-editable", current.id + ":");
      const nextServer = nextServerId && ssh ? await lockStorageServer(tx, nextServerId, current.teamId) : null;
      const resetGateway = rootChanged && (current.server?.operatingSystem === "WINDOWS" || nextServer?.operatingSystem === "WINDOWS");
      const claimed = await tx.storageNode.updateMany({
        where: { ...(session ? activeCustomerTeamWhere(session) : {}), id: payload.storageNodeId, teamId: current.teamId,
          basePath: current.basePath, driver: current.driver, host: current.host, port: current.port,
          username: current.username, serverId: current.serverId, webdavConfigEncrypted: current.webdavConfigEncrypted,
          ...(driverChanged || payload.isDefault === false ? { isDefault: false } : {}) },
        data: {
          name: payload.name ?? current.name,
          ...nextRoot,
          ...(payload.isDefault ? { isDefault: true } : {}),
          directAccessMode: resetGateway ? "PROXY" : nextAccessMode,
          publicBaseUrl: resetGateway ? null : nextPublicBaseUrl,
          directAccessExpiresSeconds:
            payload.directAccessExpiresSeconds ??
            current.directAccessExpiresSeconds,
        },
      });
      if (claimed.count === 0) {
        throw new NotFoundError(t("backend.storage.nodeNotFound"));
      }
      if (rootChanged) {
        // compat(remove by 2027-06-30): recycle-bin tombstones written before 2026-11-20 record no root binding. A re-root
        // marks them retired so that a later driver never operates on their bytes.
        await tx.fileEntry.updateMany({ where: { storageNodeId: current.id, isDeleted: true, deletedAgentRoot: null },
          data: { deletedAgentRoot: "retired-root" } });
      }
      if (fileShare && !current.agentFileShare && payload.serverId) {
        const server = await tx.server.findFirst({
          where: { id: payload.serverId, teamId: current.teamId, enabled: true, managementMode: "AGENT" },
          select: { id: true },
        });
        if (!server) throw new ValidationError(t("backend.fileAgent.binding"));
        await tx.agentFileShare.create({ data: { storageNodeId: current.id, serverId: server.id, teamId: current.teamId } });
      }
      const row = await tx.storageNode.findFirst({
        where: { id: payload.storageNodeId, ...(session ? activeCustomerTeamWhere(session) : {}) },
        include: {
          ...STORAGE_NODE_SERVER_INCLUDE,
          _count: rootChanged && { select: { shareLinks: { where: { revokedAt: null } } } },
        },
      });
      if (!row) {
        throw new NotFoundError(t("backend.storage.nodeNotFound"));
      }
      const { _count, ...node } = row;
      if (rootChanged && _count.shareLinks > 0) {
        await tx.shareLink.updateMany({ where: { storageNodeId: node.id, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      await ensureDefaultNodeState(payload.isDefault, row.teamId, payload.storageNodeId, tx);
      return node;
    });
  } catch (error) {
    // A server carries one storage node: binding it to a second one is the
    // administrator's mistake, said as such (as on create), not a 500.
    if (nextServerId && isUniqueViolation(error)) {
      throw new ValidationError(t("backend.storage.serverAlreadyHasStorageNode"));
    }
    throw error;
  }
  return safeNodeDto(updated);
}
