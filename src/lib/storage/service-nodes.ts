import type { Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, isGlobalTeamManager, seesAllCustomers, teamCreateDataForServers, teamWhere } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { isUniqueViolation, prisma } from "@/lib/db";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { collectOptionPages } from "@/lib/db/collect-option-pages";
import { serviceT } from "@/lib/i18n/service-locale";
import { t } from "@/lib/i18n/service-translations";
import { normalizePublicBaseUrl } from "./direct-access-url";
import { sshBoundDrivers, storageDriverCapabilities } from "./drivers/capabilities";
import { purgeStorageNodeVersionBlobs } from "./file-versions";
import {
  assertCustomerSftpHostAllowed,
  assertServerInTeamScope,
  assertServersManageableForStorage,
  ensureDefaultNodeState,
  lockStorageServer,
  type TeamSession,
} from "./node-binding";
import { encryptWebdavConfig, publicWebdavConfig, safeNodeDto, STORAGE_NODE_SERVER_INCLUDE } from "./node-config";
import { serializeHealthFields } from "./node-health";
import { localBasePathBelongsToTenant } from "./path-utils";
import { createStorageNodeSchema, type CreateStorageNodeInput } from "./schema";
import {
  buildDirectAccessStrategy,
  buildStorageConnectionSummary,
  type StorageNodeListRow,
} from "./service-direct-access";
import { resolveStorageSshPort } from "@/lib/ssh/sftp-credentials";

export { ensureDefaultNodeState } from "./node-binding";
export { checkStorageNodeHealth, type StorageNodeHealthStatus } from "./node-health";
export { updateStorageNode } from "./node-update";

export async function createStorageNode(
  input: CreateStorageNodeInput,
  session?: TeamSession | null,
) {
  const payload = createStorageNodeSchema.parse(input);
  const capabilities = storageDriverCapabilities[payload.driver];
  const ssh = capabilities.serverBinding === "ssh";
  const fileShare = capabilities.serverBinding === "file-share";

  if (session && !isGlobalTeamManager(session) && capabilities.transport === "filesystem" &&
      (!session.currentTeamId || !localBasePathBelongsToTenant(payload.basePath, session.currentTeamId))) {
    throw new ValidationError(t("backend.storage.localPathOutsideCustomer"));
  }

  // The schema already refuses this; said again here so no caller can store an SFTP node without the
  // server its SSH credentials come from.
  if (ssh && !payload.serverId) {
    throw new ValidationError(t("backend.storage.sftpNeedsServer"));
  }

  await assertServerInTeamScope(payload.serverId, session);
  await assertServersManageableForStorage([payload.serverId], session);
  if (ssh) await assertCustomerSftpHostAllowed(payload.host, session);
  if (payload.serverId && !fileShare) {
    const existingServerNode = await prisma.storageNode.findUnique({
      where: { serverId: payload.serverId },
      select: { id: true },
    });
    if (existingServerNode) {
      throw new ValidationError(t("backend.storage.serverAlreadyHasStorageNode"));
    }
  }
  const teamData = session ? await teamCreateDataForServers(session, payload.serverId ? [payload.serverId] : []) : {};

  let storageNode;
  try {
    // Create the replacement first so a failed create can never leave the team
    // without a default node; the old default is retired in the same
    // transaction. The lock makes "make me the default" one step per
    // customer: two concurrent default creates each cleared the other and
    // the customer was left with no default at all.
    storageNode = await prisma.$transaction(async (tx) => {
      if (payload.isDefault) await lockForTransaction(tx, "storage-node-default", teamData.teamId ?? "platform");
      if (payload.serverId) await lockStorageServer(tx, payload.serverId, teamData.teamId ?? null);
      if (fileShare && !await tx.server.findFirst({
        where: { id: payload.serverId, teamId: teamData.teamId ?? null, managementMode: "AGENT", enabled: true },
        select: { id: true },
      })) throw new ValidationError(t("backend.fileAgent.binding"));
      const created = await tx.storageNode.create({
        data: {
          name: payload.name,
          driver: payload.driver,
          basePath: payload.basePath,
          isDefault: payload.isDefault,
          host: ssh ? payload.host : null,
          port: ssh ? payload.port : null,
          username: ssh ? payload.username : null,
          webdavConfigEncrypted: capabilities.rootIdentity === "endpoint-config" && payload.webdavConfig
            ? encryptWebdavConfig(payload.webdavConfig) : null,
          serverId: fileShare ? null : payload.serverId,
          directAccessMode: payload.directAccessMode,
          publicBaseUrl: normalizePublicBaseUrl(payload.publicBaseUrl),
          directAccessExpiresSeconds: payload.directAccessExpiresSeconds,
          ...teamData,
        },
        include: STORAGE_NODE_SERVER_INCLUDE,
      });
      if (fileShare) {
        await tx.agentFileShare.create({ data: { storageNodeId: created.id, serverId: payload.serverId!, teamId: created.teamId } });
      }
      await ensureDefaultNodeState(payload.isDefault, created.teamId, created.id, tx);
      return created;
    });
  } catch (error) {
    if (payload.serverId && isUniqueViolation(error)) {
      throw new ValidationError(t("backend.storage.serverAlreadyHasStorageNode"));
    }
    throw error;
  }

  return {
    ...safeNodeDto(storageNode),
    connectionSummary: buildStorageConnectionSummary({
      driver: storageNode.driver,
      basePath: storageNode.basePath,
      host: storageNode.host ?? storageNode.server?.host,
      port: resolveStorageSshPort(storageNode),
      username: storageNode.username ?? storageNode.server?.username,
      serverName: storageNode.server?.name,
    }),
    directAccess: buildDirectAccessStrategy({
      driver: storageNode.driver,
      nodeId: storageNode.id,
      host: storageNode.host ?? storageNode.server?.host,
      port: resolveStorageSshPort(storageNode),
      directAccessMode: storageNode.directAccessMode,
      publicBaseUrl: storageNode.publicBaseUrl,
      directAccessExpiresSeconds: storageNode.directAccessExpiresSeconds,
    }),
  };
}

/** Share links that still open for a visitor: not revoked and not past their expiry. */
function activeShareLinkWhere(storageNodeId: string, now = new Date()) {
  return { storageNodeId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
}

/**
 * Remove a non-default node. This is an unmount: the node's index rows go with it inside the
 * transaction and nothing is deleted on its disk, SFTP host, WebDAV server or Agent.
 * It used to demand that every file be "deleted" first, which for a mounted disk meant destroying
 * the data just to forget where it lives.
 */
export async function deleteStorageNode(
  storageNodeId: string,
  session?: TeamSession | null,
) {
  const t = await serviceT();
  const removed = await prisma.$transaction(async (tx) => {
    // FileEntry inserts take a foreign-key lock on this row. A concurrent
    // upload or default promotion must either finish before this check or
    // observe the completed deletion.
    await tx.$queryRaw`SELECT id FROM "StorageNode" WHERE id = ${storageNodeId} FOR UPDATE`;
    const node = await tx.storageNode.findFirst({
      where: { id: storageNodeId, ...(session ? teamWhere(session) : {}) },
      select: { id: true, isDefault: true, serverId: true, agentFileShare: { select: { serverId: true } } },
    });
    if (!node) throw new NotFoundError(t("backend.storage.nodeNotFound"));
    if (node.isDefault) throw new BusinessError(t("backend.storage.defaultCannotDelete"));
    // Unbinding a platform-provisioned server node is a platform decision.
    await assertServersManageableForStorage([node.serverId, node.agentFileShare?.serverId], session, tx);
    // Share links are deleted with their node. A link someone outside may still be using is not
    // dropped silently: the operator revokes it (or lets it expire) first, and is told which.
    const shareWhere = activeShareLinkWhere(storageNodeId);
    const activeShareCount = await tx.shareLink.count({ where: shareWhere });
    if (activeShareCount > 0) {
      const shares = await tx.shareLink.findMany({
        where: shareWhere, select: { name: true, path: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 5,
      });
      const names = shares.map((share) => share.name?.trim() || share.path).join(", ");
      throw new BusinessError(t("backend.storage.nodeHasActiveShares", { count: activeShareCount, names }));
    }

    // Index rows only, live and recycled alike. The row lock above keeps new entries out until the
    // node is gone, and a restore that wins a recycled row is simply dropped with the rest.
    const entries = await tx.fileEntry.deleteMany({ where: { storageNodeId } });
    await tx.mediaItem.deleteMany({ where: { storageNodeId } });
    const deleted = await tx.storageNode.deleteMany({ where: { id: storageNodeId, isDefault: false } });
    if (!deleted.count) throw new BusinessError(t("backend.storage.defaultCannotDelete"));
    return entries.count;
  });
  await purgeStorageNodeVersionBlobs(storageNodeId).catch(() => undefined);
  return { deleted: true, removedIndexEntries: removed };
}

function storageListWhere(session: TeamSession, operation: "read" | "write"): Prisma.StorageNodeWhereInput {
  const manage = isGlobalTeamManager(session) || sessionHasPermission(session, "storage:manage-node");
  if (!manage && !sessionHasPermission(session, operation === "read" ? "storage:read" : "storage:write")) return { id: { in: [] } };
  const grant = { userId: session.userId };
  const capability = operation === "read" ? "canRead" : "canWrite";
  return {
    ...teamWhere(session),
    // An administrator's all-customers view lists no archived customer's
    // storage (its files are not readable until it is restored). A selected
    // customer is live by construction: verifySessionToken drops an
    // archived selection or membership.
    ...(seesAllCustomers(session) ? activeCustomerTeamWhere(session) : {}),
    ...(manage ? {} : { OR: [
      { accessGrants: { none: grant } },
      { accessGrants: { some: { ...grant, [capability]: true } } },
    ] }),
  };
}

type CompactPage = { compact: true; id?: string; after?: string; take?: number; driver?: "LOCAL" | "SFTP"; picker?: boolean };

function compactNodes(session: TeamSession, operation: "read" | "write", page: CompactPage) {
  return prisma.storageNode.findMany({
    where: { AND: [storageListWhere(session, operation), activeCustomerTeamWhere(session),
      ...(page.id ? [{ id: page.id }] : []), ...(page.after ? [{ id: { gt: page.after } }] : []),
      ...(page.driver ? [{ driver: page.driver }] : []), ...(page.picker ? [{ OR: [
        { driver: { notIn: sshBoundDrivers } }, { serverId: { not: null } }, { host: { not: null } },
      ] }] : [])] },
    orderBy: { id: "asc" }, take: Math.min(501, page.take ?? 500),
    select: { id: true, driver: true, name: true, basePath: true, serverId: true, host: true, server: { select: { name: true } } },
  });
}

export function listStorageNodes(session: TeamSession, operation: "read" | "write", page: CompactPage): ReturnType<typeof compactNodes>;
export function listStorageNodes(session: TeamSession, operation?: "read" | "write"): ReturnType<typeof detailedNodes>;
export function listStorageNodes(session: TeamSession, operation: "read" | "write" = "read", page?: CompactPage) {
  return page ? compactNodes(session, operation, page) : detailedNodes(session, operation);
}

async function detailedNodes(session: TeamSession, operation: "read" | "write") {
  const nodes = await collectOptionPages(page => prisma.storageNode.findMany({
    where: storageListWhere(session, operation),
    orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    ...page,
    include: {
      ...STORAGE_NODE_SERVER_INCLUDE,
      _count: { select: { fileEntries: { where: { isDeleted: false } } } },
      team: { select: { name: true } },
    },
  }));
  // Administrators may list every customer's nodes; name the owner for them.
  const showCustomer = session ? isGlobalTeamManager(session) : false;

  return nodes.map((node: StorageNodeListRow & { team: { name: string } | null }) => ({
    id: node.id,
    name: node.name,
    teamName: showCustomer ? node.team?.name ?? null : null,
    driver: node.driver,
    isDefault: node.isDefault,
    basePath: node.basePath,
    host: node.host,
    port: node.port,
    username: node.username,
    webdavConfig: publicWebdavConfig(node.webdavConfigEncrypted),
    serverId: node.agentFileShare?.serverId ?? node.serverId,
    fileAgent: node.agentFileShare?.seenAt
      ? { seenAt: node.agentFileShare.seenAt.toISOString(), writable: node.agentFileShare.writable } : null,
    directAccessMode: node.directAccessMode,
    publicBaseUrl: node.publicBaseUrl,
    directAccessExpiresSeconds: node.directAccessExpiresSeconds,
    createdAt: node.createdAt?.toISOString?.() ?? node.createdAt,
    updatedAt: node.updatedAt?.toISOString?.() ?? node.updatedAt,
    ...serializeHealthFields(node),
    server: node.server,
    fileCount: node._count.fileEntries,
    connectionSummary: buildStorageConnectionSummary({
      driver: node.driver,
      basePath: node.basePath,
      host: node.host ?? node.server?.host,
      port: resolveStorageSshPort(node),
      username: node.username ?? node.server?.username,
      serverName: node.server?.name,
    }),
    directAccess: buildDirectAccessStrategy({
      driver: node.driver,
      nodeId: node.id,
      host: node.host ?? node.server?.host,
      port: resolveStorageSshPort(node),
      directAccessMode: node.directAccessMode,
      publicBaseUrl: node.publicBaseUrl,
      directAccessExpiresSeconds: node.directAccessExpiresSeconds,
    }),
  }));
}
