/** Account and infrastructure collectors, and the complete set used by the export service. */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { parseServerSyncTargetAuth } from "@/lib/sync/target-auth";
import { dateToISO, exportInteger, exportSecret } from "./export-serialization";
import { isGeneratedCustomerRoot } from "./customer-storage-root";
import type { ExportMode, ExportScope } from "./export-types";
import { readAllPages, readMembershipPages, readServerGrantPages, readUserRolePages, teamScopedWhere, type ExportDb } from "./export-pages";

export { ExportTooLargeError, withExportByteBudget } from "./export-pages";
export { exportCommandTemplates, exportQuickServices, exportPlaybooks, exportAlertRules, exportSnippets } from "./export-automation";
export { exportSettings, exportAiProviders, exportAnnouncements, exportApprovalPolicyOverrides } from "./export-platform";

export async function exportRoles(db: ExportDb = prisma) {
  const rows = await readAllPages(async (page) => db.role.findMany({
    orderBy: [{ key: "asc" }, { id: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
  }));
}

export async function exportUsers(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  // Team scope narrows the WHERE only: select and row mapping are shared with
  // the all-users export below (TR: the two branches used to duplicate both).
  let where: Prisma.UserWhereInput = {};
  if (scope === "team" && teamId) {
    const memberUserIds = (
      await readMembershipPages(async (page) => db.teamMember.findMany({
        where: { teamId },
        select: { userId: true },
        orderBy: { userId: "asc" },
        ...page,
      }))
    ).map((m) => m.userId);
    if (memberUserIds.length === 0) return [];
    where = { id: { in: memberUserIds } };
  }

  const rows = await readAllPages(async (page) => db.user.findMany({
    where,
    orderBy: { username: "asc" },
    select: {
      id: true,
      username: true,
      displayName: true,
      status: true,
      mustChangePassword: true,
      twoFactorEnabled: true,
      preferences: true,
      createdAt: true,
      passwordHash: mode === "full",
      twoFactorSecret: mode === "full",
      twoFactorRecoveryCodes: mode === "full",
    },
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    username: r.username,
    displayName: r.displayName,
    passwordHash: exportSecret(mode, r.passwordHash, null),
    status: r.status,
    mustChangePassword: r.mustChangePassword,
    twoFactorEnabled: r.twoFactorEnabled,
    twoFactorSecret: exportSecret(mode, r.twoFactorSecret, null),
    // The secret alone left a migrated 2FA account without its recovery codes.
    twoFactorRecoveryCodes: exportSecret(mode, r.twoFactorRecoveryCodes ?? null, null),
    preferences: r.preferences,
    createdAt: dateToISO(r.createdAt),
  }));
}

export async function exportUserRoles(scope: ExportScope, userIds: string[], db: ExportDb = prisma) {
  if (scope === "team" && userIds.length === 0) return [];
  const rows = await readUserRolePages(async (page) => db.userRole.findMany({
    ...(scope === "team" ? { where: { userId: { in: userIds } } } : {}),
    orderBy: [{ userId: "asc" }, { roleId: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    userId: r.userId,
    roleId: r.roleId,
    assignedAt: dateToISO(r.assignedAt),
  }));
}

export async function exportSshKeys(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  const where = scope === "team" && teamId ? teamScopedWhere(teamId) : {};
  const rows = await readAllPages(async (page) => db.sshKey.findMany({
    where,
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      fingerprint: true,
      publicKey: true,
      description: true,
      createdById: true,
      createdAt: true,
      teamId: true,
      privateKey: mode === "full",
      passphrase: mode === "full",
    },
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    fingerprint: r.fingerprint,
    publicKey: r.publicKey,
    privateKey: exportSecret(mode, r.privateKey, null),
    passphrase: exportSecret(mode, r.passphrase, null),
    description: r.description,
    createdById: r.createdById,
    teamId: r.teamId ?? null,
    createdAt: dateToISO(r.createdAt),
  }));
}

export async function exportServers(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  const where = scope === "team" && teamId ? teamScopedWhere(teamId) : {};
  const rows = await readAllPages(async (page) => db.server.findMany({
    where,
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      host: true,
      port: true,
      username: true,
      sshKeyId: true,
      description: true,
      tags: true,
      policyTags: true,
      enabled: true,
      connectionType: true,
      publicUrl: true,
      fileProxyPort: true,
      osDialect: true,
      osInfo: true,
      createdAt: true,
      teamId: true,
      password: mode === "full",
      operatingSystem: true,
      managementMode: true,
      origin: true,
      hostKeySha256: true,
      rdpDomain: true,
      rdpPassword: mode === "full",
      rdpIgnoreCertificate: true,
      rdpCertificateSha256: true,
      costAutoSync: true,
      costMonthlyAmount: true,
      costCurrency: true,
      costProvider: true,
      expiresAt: true,
      trafficQuotaBytes: true,
      trafficQuotaMode: true,
      syncTargetAuth: true,
    },
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    host: r.host,
    port: r.port,
    username: r.username,
    sshKeyId: r.sshKeyId,
    password: exportSecret(mode, r.password, null),
    description: r.description,
    tags: r.tags,
    ...(scope === "global" ? { policyTags: r.policyTags ?? [] } : {}),
    enabled: r.enabled,
    connectionType: r.connectionType,
    publicUrl: r.publicUrl,
    fileProxyPort: r.fileProxyPort,
    osDialect: r.osDialect,
    osInfo: r.osInfo,
    teamId: r.teamId ?? null,
    createdAt: dateToISO(r.createdAt),
    operatingSystem: r.operatingSystem === "WINDOWS" ? "WINDOWS" as const : "LINUX" as const,
    managementMode: r.managementMode,
    origin: r.origin,
    hostKeySha256: r.hostKeySha256,
    rdpDomain: r.rdpDomain,
    rdpPassword: exportSecret(mode, r.rdpPassword ?? null, null),
    rdpIgnoreCertificate: r.rdpIgnoreCertificate,
    rdpCertificateSha256: r.rdpCertificateSha256,
    costAutoSync: r.costAutoSync,
    costMonthlyAmount: r.costMonthlyAmount?.toFixed(2) ?? null,
    costCurrency: r.costCurrency,
    costProvider: r.costProvider,
    expiresAt: dateToISO(r.expiresAt),
    trafficQuotaBytes: exportInteger(r.trafficQuotaBytes),
    trafficQuotaMode: r.trafficQuotaMode,
    syncTargetAuth: parseServerSyncTargetAuth(r.syncTargetAuth),
  }));
}

/** The customers the package's resources belong to (one in team scope). */
export async function exportTeams(scope: ExportScope, teamId: string | null, db: ExportDb = prisma) {
  // Deleted customers too, marked as such: their servers and other kept
  // resources are in the package, and without their owner the package could
  // not be imported anywhere new (missing customer, whole import rolled back).
  const rows = await readAllPages(async (page) => db.team.findMany({
    where: scope === "team" && teamId ? { id: teamId } : {},
    orderBy: [{ slug: "asc" }, { id: "asc" }],
    select: { id: true, slug: true, name: true, description: true, deletedAt: true },
    ...page,
  }));
  return rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, description: r.description, deletedAt: dateToISO(r.deletedAt) }));
}

/** Memberships of the exported users in the exported customers. */
export async function exportTeamMembers(teamIds: string[], userIds: string[], db: ExportDb = prisma) {
  if (teamIds.length === 0 || userIds.length === 0) return [];
  const rows = await readMembershipPages(async (page) => db.teamMember.findMany({
    where: { teamId: { in: teamIds }, userId: { in: userIds } },
    orderBy: { userId: "asc" },
    ...page,
  }));
  return rows.map((r) => ({ teamId: r.teamId, userId: r.userId, identityTemplateId: r.identityTemplateId, joinedAt: dateToISO(r.joinedAt) }));
}

/** Identity templates the exported memberships use (all of them in global scope). */
export async function exportIdentityTemplates(scope: ExportScope, templateIds: string[], db: ExportDb = prisma) {
  if (scope === "team" && templateIds.length === 0) return [];
  const rows = await readAllPages(async (page) => db.identityTemplate.findMany({
    where: scope === "team" ? { id: { in: templateIds } } : {},
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, description: true, permissions: true, isBuiltin: true },
    ...page,
  }));
  return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, permissions: r.permissions, isBuiltin: r.isBuiltin }));
}

/** Per-server permissions of the exported users on the exported servers. */
export async function exportUserServerAccess(userIds: string[], serverIds: string[], db: ExportDb = prisma) {
  if (userIds.length === 0 || serverIds.length === 0) return [];
  const rows = await readServerGrantPages(async (page) => db.userServerAccess.findMany({
    where: { userId: { in: userIds }, serverId: { in: serverIds } },
    orderBy: [{ userId: "asc" }, { serverId: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    userId: r.userId, serverId: r.serverId, canRead: r.canRead, canConnect: r.canConnect, canManage: r.canManage,
    canFileRead: r.canFileRead, canFileWrite: r.canFileWrite, canFileDelete: r.canFileDelete,
  }));
}

export async function exportStorageNodes(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  const where = scope === "team" && teamId ? teamScopedWhere(teamId) : {};
  return readAllPages(
    async (page) => db.storageNode.findMany({
      where,
      include: { agentFileShare: { select: { server: { select: { id: true, teamId: true } } } } },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => {
      const usesFileShare = findStorageDriverCapabilities(r.driver)?.serverBinding === "file-share";
      const server = r.agentFileShare?.server;
      return {
        id: r.id,
        name: r.name,
        driver: r.driver,
        isDefault: r.isDefault,
        basePath: r.basePath,
        ...(isGeneratedCustomerRoot(r) ? { generatedCustomerRoot: true as const } : {}),
        directAccessMode: r.directAccessMode,
        publicBaseUrl: r.publicBaseUrl,
        directAccessExpiresSeconds: r.directAccessExpiresSeconds,
        host: r.host,
        port: r.port,
        username: r.username,
        serverId: usesFileShare ? (server?.teamId === r.teamId ? server?.id ?? null : null) : r.serverId,
        healthStatus: usesFileShare ? "UNKNOWN" as const : r.healthStatus,
        teamId: r.teamId ?? null,
        createdAt: dateToISO(r.createdAt),
        hostKeySha256: r.hostKeySha256,
        // A WebDAV node is unusable without it; it holds credentials, so only a
        // full export carries it (as server passwords).
        webdavConfigEncrypted: exportSecret(mode, r.webdavConfigEncrypted, null),
      };
    }),
  );
}

/**
 * Storage grants for a team export.
 *
 * Filtering by node alone is not enough: a team's nodes (and every legacy
 * `teamId: null` node) also carry grants belonging to users outside the team, so
 * a node-only filter hands the exporter those users' ids, path prefixes and
 * quotas — the same cross-tenant leak `exportQuickServices` guards against, and
 * a contradiction of `userDirectoryWhere`, which scopes a non-admin's view of
 * users to their own team.
 */
export async function exportUserStorageAccess(
  scope: ExportScope,
  storageNodeIds: string[],
  memberUserIds: string[],
  db: ExportDb = prisma,
) {
  if (scope === "team" && (!storageNodeIds.length || !memberUserIds.length)) return [];
  const rows = await readAllPages(async (page) => db.userStorageAccess.findMany({
    ...(scope === "team" ? {
      where: { storageNodeId: { in: storageNodeIds }, userId: { in: memberUserIds } },
    } : {}),
    orderBy: [{ storageNodeId: "asc" }, { id: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    storageNodeId: r.storageNodeId,
    pathPrefix: r.pathPrefix,
    canRead: r.canRead,
    canWrite: r.canWrite,
    canDelete: r.canDelete,
    quotaBytes: exportInteger(r.quotaBytes),
    maxFileBytes: exportInteger(r.maxFileBytes),
    createdAt: dateToISO(r.createdAt),
  }));
}
