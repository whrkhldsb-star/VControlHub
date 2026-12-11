/**
 * Per-table collectors for the system export service.
 *
 * Extracted from export-service.ts so the public API (resolveExportAuthorization,
 * buildExportFile, getExportSummary) stays focused on orchestration. Each
 * collector reads one Prisma table and strips secrets according to mode/scope.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { PLATFORM_RECEIPT_PREFIX } from "@/lib/backup/service-types";
import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { CONFIG_MAX_FILE_BYTES } from "@/lib/system/config-format";
import { isSensitiveSettingKey } from "@/lib/system/config-schema";
import { parseServerSyncTargetAuth } from "@/lib/sync/target-auth";

import { redactPlaybookWebhooks } from "./playbook-webhooks";
import { isGeneratedCustomerRoot } from "./customer-storage-root";
import type { ExportMode, ExportScope } from "./export-types";

function dateToISO(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function teamScopedWhere(teamId: string) {
  return { teamId };
}

const EXPORT_PAGE_SIZE = 500;

export class ExportTooLargeError extends Error {
  readonly limitBytes: number;
  constructor(limitBytes: number) {
    super(`System export exceeds maximum size of ${limitBytes} bytes`);
    this.name = "ExportTooLargeError";
    this.limitBytes = limitBytes;
  }
}

interface ExportByteBudget {
  readonly maxBytes: number;
  usedBytes: number;
  exceeded: boolean;
}

const exportBudgetStorage = new AsyncLocalStorage<ExportByteBudget>();

/** Run export collectors under a cumulative serialized-byte ceiling to avoid OOM before 413 checks. */
export function withExportByteBudget<T>(maxBytes: number = CONFIG_MAX_FILE_BYTES, fn: () => Promise<T>): Promise<T> {
  return exportBudgetStorage.run({ maxBytes, usedBytes: 0, exceeded: false }, fn);
}

function chargeExportBudget(page: unknown[]): void {
  const budget = exportBudgetStorage.getStore();
  if (!budget) return;
  if (budget.exceeded) throw new ExportTooLargeError(budget.maxBytes);
  if (page.length === 0) return;
  // Compact JSON length is a strict lower bound on pretty-printed export JSON;
  // exceeding it guarantees the final response would exceed maxBytes.
  budget.usedBytes += Buffer.byteLength(
    JSON.stringify(page, (_k, value: unknown) => (typeof value === "bigint" ? value.toString() : value)),
    "utf8",
  );
  if (budget.usedBytes > budget.maxBytes) {
    budget.exceeded = true;
    throw new ExportTooLargeError(budget.maxBytes);
  }
}

type ExportDb = Prisma.TransactionClient;

function paginate<Row, Cursor>(cursorFor: (row: Row) => Cursor) {
  return async function readPages<T extends Row, R = T>(
    fetchPage: (page: { take: number; skip: number; cursor?: Cursor }) => PromiseLike<T[]>,
    projectPage?: (page: T[]) => R[],
  ): Promise<R[]> {
    const rows: R[] = [];
    let cursor: Cursor | undefined;
    for (;;) {
      const budget = exportBudgetStorage.getStore();
      if (budget?.exceeded) throw new ExportTooLargeError(budget.maxBytes);
      const page = await fetchPage({ take: EXPORT_PAGE_SIZE, skip: cursor ? 1 : 0, cursor });
      const projected = projectPage ? projectPage(page) : (page as unknown as R[]);
      chargeExportBudget(projected);
      rows.push(...projected);
      if (page.length < EXPORT_PAGE_SIZE) return rows;
      cursor = cursorFor(page[page.length - 1]!);
    }
  };
}

const readAllPages = paginate((r: { id: string }) => ({ id: r.id }));
const readMembershipPages = paginate((r: { userId: string }) => ({ userId: r.userId }));
const readSettingPages = paginate((r: { key: string }) => ({ key: r.key }));
const readRolePermissionPages = paginate((r: { roleId: string; permissionId: string }) => ({ roleId_permissionId: { roleId: r.roleId, permissionId: r.permissionId } }));
const readUserRolePages = paginate((r: { userId: string; roleId: string }) => ({ userId_roleId: { userId: r.userId, roleId: r.roleId } }));
const readServerGrantPages = paginate((r: { userId: string; serverId: string }) => ({ userId_serverId: { userId: r.userId, serverId: r.serverId } }));

export async function exportPermissions(db: ExportDb = prisma) {
  const rows = await readAllPages(async (page) => db.permission.findMany({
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

export async function exportRolePermissions(db: ExportDb = prisma) {
  const rows = await readRolePermissionPages(async (page) => db.rolePermission.findMany({
    orderBy: [{ roleId: "asc" }, { permissionId: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    roleId: r.roleId,
    permissionId: r.permissionId,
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
    passwordHash: mode === "full" ? r.passwordHash : null,
    status: r.status,
    mustChangePassword: r.mustChangePassword,
    twoFactorEnabled: r.twoFactorEnabled,
    twoFactorSecret: mode === "full" ? r.twoFactorSecret : null,
    // The secret alone left a migrated 2FA account without its recovery codes.
    twoFactorRecoveryCodes: mode === "full" ? r.twoFactorRecoveryCodes ?? null : null,
    preferences: r.preferences,
    createdAt: dateToISO(r.createdAt)!,
  }));
}

export async function exportUserRoles(scope: ExportScope, userIds: string[], db: ExportDb = prisma) {
  if (scope === "team") {
    if (userIds.length === 0) return [];
    const rows = await readUserRolePages(async (page) => db.userRole.findMany({
      where: { userId: { in: userIds } },
      orderBy: [{ userId: "asc" }, { roleId: "asc" }],
      ...page,
    }));
    return rows.map((r) => ({
      userId: r.userId,
      roleId: r.roleId,
      assignedAt: dateToISO(r.assignedAt)!,
    }));
  }
  const rows = await readUserRolePages(async (page) => db.userRole.findMany({
    orderBy: [{ userId: "asc" }, { roleId: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    userId: r.userId,
    roleId: r.roleId,
    assignedAt: dateToISO(r.assignedAt)!,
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
    privateKey: mode === "full" ? r.privateKey : null,
    passphrase: mode === "full" ? r.passphrase : null,
    description: r.description,
    createdById: r.createdById,
    teamId: r.teamId ?? null,
    createdAt: dateToISO(r.createdAt)!,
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
    password: mode === "full" ? r.password : null,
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
    createdAt: dateToISO(r.createdAt)!,
    operatingSystem: r.operatingSystem === "WINDOWS" ? "WINDOWS" as const : "LINUX" as const,
    managementMode: r.managementMode,
    origin: r.origin,
    hostKeySha256: r.hostKeySha256,
    rdpDomain: r.rdpDomain,
    rdpPassword: mode === "full" ? r.rdpPassword ?? null : null,
    rdpIgnoreCertificate: r.rdpIgnoreCertificate,
    rdpCertificateSha256: r.rdpCertificateSha256,
    costAutoSync: r.costAutoSync,
    costMonthlyAmount: r.costMonthlyAmount?.toFixed(2) ?? null,
    costCurrency: r.costCurrency,
    costProvider: r.costProvider,
    expiresAt: dateToISO(r.expiresAt),
    trafficQuotaBytes: r.trafficQuotaBytes?.toString() ?? null,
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
  return rows.map((r) => ({ teamId: r.teamId, userId: r.userId, identityTemplateId: r.identityTemplateId, joinedAt: dateToISO(r.joinedAt)! }));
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
    (page) => page.map((r) => ({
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
      serverId: r.driver === "AGENT"
        ? (r.agentFileShare?.server.teamId === r.teamId ? r.agentFileShare?.server.id ?? null : null)
        : r.serverId,
      healthStatus: r.driver === "AGENT" ? "UNKNOWN" as const : r.healthStatus,
      teamId: r.teamId ?? null,
      createdAt: dateToISO(r.createdAt)!,
      hostKeySha256: r.hostKeySha256,
      // A WebDAV node is unusable without it; it holds credentials, so only a
      // full export carries it (as server passwords).
      webdavConfigEncrypted: mode === "full" ? r.webdavConfigEncrypted : null,
    })),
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
  if (scope === "team") {
    if (storageNodeIds.length === 0 || memberUserIds.length === 0) return [];
    const rows = await readAllPages(async (page) => db.userStorageAccess.findMany({
      where: { storageNodeId: { in: storageNodeIds }, userId: { in: memberUserIds } },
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
      quotaBytes: r.quotaBytes?.toString() ?? null,
      maxFileBytes: r.maxFileBytes?.toString() ?? null,
      createdAt: dateToISO(r.createdAt)!,
    }));
  }
  const rows = await readAllPages(async (page) => db.userStorageAccess.findMany({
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
    quotaBytes: r.quotaBytes?.toString() ?? null,
    maxFileBytes: r.maxFileBytes?.toString() ?? null,
    createdAt: dateToISO(r.createdAt)!,
  }));
}

export async function exportCommandTemplates(scope: ExportScope, teamId: string | null, db: ExportDb = prisma) {
  const rows = await readAllPages(async (page) => db.commandTemplate.findMany({
    where: scope === "team" && teamId ? teamScopedWhere(teamId) : {},
    orderBy: [{ name: "asc" }, { id: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    // The local catalog is seeded by name. Its database ids differ by installation.
    id: r.isBuiltin ? `builtin:${r.name}` : r.id,
    name: r.name,
    description: r.description,
    command: r.command,
    rollbackCommand: r.rollbackCommand,
    variables: r.variables,
    tags: r.tags,
    isBuiltin: r.isBuiltin,
    createdById: r.createdById,
    teamId: r.teamId ?? null,
    createdAt: dateToISO(r.createdAt)!,
  }));
}

export async function exportQuickServices(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  if (scope === "team" && teamId) {
    // Team scope: this customer's remote services only. Hub-host services
    // (serverId null) are platform definitions and belong to the global
    // package (A9-07); server.teamId==null remotes stay out (cross-tenant leak).
    return readAllPages(
      async (page) => db.quickService.findMany({
        where: { server: { teamId } },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        ...page,
      }),
      (page) => page.map((r) => mapQuickService(r, mode)),
    );
  }
  return readAllPages(
    async (page) => db.quickService.findMany({
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => mapQuickService(r, mode)),
  );
}

function mapQuickService(
  r: {
    id: string;
    slug: string;
    name: string;
    category: string;
    icon: string;
    description: string;
    image: string;
    port: number;
    path: string;
    internalPort: number | null;
    extraPortsJson: string;
    command: string | null;
    envJson: string;
    volumesJson: string;
    status: string;
    createdAt: Date;
    instanceKey?: string;
    serverId?: string | null;
  },
  mode: ExportMode = "standard",
) {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    category: r.category,
    icon: r.icon,
    description: r.description,
    image: r.image,
    port: r.port,
    path: r.path,
    internalPort: r.internalPort,
    extraPortsJson: r.extraPortsJson,
    command: r.command,
    // Standard exports must not leak service secrets (API tokens, root passwords, etc.).
    envJson: mode === "full" ? r.envJson : "{}",
    volumesJson: mode === "full" ? r.volumesJson : "[]",
    status: r.status,
    createdAt: dateToISO(r.createdAt)!,
    instanceKey: r.instanceKey ?? "hub-host",
    serverId: r.serverId ?? null,
  };
}

export async function exportPlaybooks(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  const where = scope === "team" && teamId ? teamScopedWhere(teamId) : {};
  return readAllPages(
    async (page) => db.playbook.findMany({
      where,
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      triggerType: r.triggerType,
      // parkedCronExpression is worker-owned state for a particular revision, not portable configuration.
      triggerConfig: r.triggerType === "cron" && r.triggerConfig && typeof r.triggerConfig === "object" && !Array.isArray(r.triggerConfig)
        ? Object.fromEntries(Object.entries(r.triggerConfig).filter(([key]) => key !== "parkedCronExpression")) : r.triggerConfig,
      steps: mode === "full" ? r.steps : redactPlaybookWebhooks(r.steps),
      chainRetry: r.chainRetry,
      enabled: r.enabled,
      createdById: r.createdById,
      teamId: r.teamId ?? null,
      createdAt: dateToISO(r.createdAt)!,
    })),
  );
}

export async function exportAlertRules(
  mode: ExportMode,
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  const where = scope === "team" && teamId ? teamScopedWhere(teamId) : {};
  return readAllPages(
    async (page) => db.alertRule.findMany({
      where,
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...page,
    }),
    (page) => page.map((r) => ({
      id: r.id,
      name: r.name,
      metric: r.metric,
      operator: r.operator,
      threshold: r.threshold,
      durationSeconds: r.durationSeconds,
      serverIds: r.serverIds,
      notifyChannels: r.notifyChannels,
      playbookIds: r.playbookIds,
      // A webhook address usually carries its token: like passwords and keys, only the full export holds it.
      webhookUrl: mode === "full" ? r.webhookUrl : null,
      cooldownMinutes: r.cooldownMinutes,
      silenceWindows: r.silenceWindows,
      escalationMinutes: r.escalationMinutes,
      onCallUserIds: r.onCallUserIds,
      enabled: r.enabled,
      teamId: r.teamId ?? null,
      createdAt: dateToISO(r.createdAt)!,
    })),
  );
}

const INTERNAL_SETTING_KEYS = ["ai.ops.providerBinding", "ai.ops.lastScheduledDay"] as const;
const INTERNAL_SETTING_PREFIXES = [
  PLATFORM_RECEIPT_PREFIX,
  "playbook.lock.",
  "alerts.platformChannels.",
  "alerts.intent.",
  "alerts.defaultRulesSeeded",
  "alerts.scan.",
  "agent.install.",
  "quick-service.reveal.",
  "file-agent-write:",
] as const;

function isInternalSettingKey(key: string): boolean {
  return (
    (INTERNAL_SETTING_KEYS as readonly string[]).includes(key) ||
    INTERNAL_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

export async function exportSettings(mode: ExportMode, scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team") return [];
  return readSettingPages(
    async (page) => db.setting.findMany({
      where: {
        NOT: [
          { key: { in: [...INTERNAL_SETTING_KEYS] } },
          ...INTERNAL_SETTING_PREFIXES.map((prefix) => ({ key: { startsWith: prefix } })),
        ],
      },
      orderBy: { key: "asc" },
      ...page,
    }),
    (page) => page
      .filter((r) => !isInternalSettingKey(r.key))
      .map((r) => ({
        key: r.key,
        value:
          mode === "full" ? r.value : isSensitiveSettingKey(r.key) ? "" : r.value,
      })),
  );
}

export async function exportAiProviders(mode: ExportMode, scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team") return [];
  const rows = await readAllPages(async (page) => db.aiProvider.findMany({
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      type: true,
      baseUrl: true,
      defaultModel: true,
      availableModels: true,
      isDefault: true,
      enabled: true,
      settings: true,
      createdBy: true,
      createdAt: true,
      apiKey: mode === "full",
    },
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    apiKey: mode === "full" ? r.apiKey : null,
    baseUrl: r.baseUrl,
    defaultModel: r.defaultModel,
    availableModels: r.availableModels,
    isDefault: r.isDefault,
    enabled: r.enabled,
    settings: r.settings,
    createdBy: r.createdBy,
    createdAt: dateToISO(r.createdAt)!,
  }));
}

export async function exportAnnouncements(scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team") return [];
  const rows = await readAllPages(async (page) => db.announcement.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    level: r.level,
    pinned: r.pinned,
    published: r.published,
    startsAt: dateToISO(r.startsAt),
    expiresAt: dateToISO(r.expiresAt),
    createdBy: r.createdBy,
    createdAt: dateToISO(r.createdAt)!,
  }));
}

export async function exportApprovalPolicyOverrides(scope: ExportScope, db: ExportDb = prisma) {
  if (scope === "team" || typeof db.approvalPolicyOverride?.findMany !== "function") return [];
  const rows = await readAllPages(async (page) => db.approvalPolicyOverride.findMany({
    orderBy: [{ scopeKey: "asc" }, { id: "asc" }],
    ...page,
  }));
  return rows.map((r) => ({
    id: r.id,
    scopeKey: r.scopeKey,
    teamId: r.teamId,
    serverTag: r.serverTag,
    commandApprovalPolicy: r.commandApprovalPolicy as "always" | "high_risk" | "never" | null,
    aiCommandApprovalPolicy: r.aiCommandApprovalPolicy as "always" | "high_risk" | "never" | null,
    deployApprovalPolicy: r.deployApprovalPolicy as "always" | "high_risk" | "never" | null,
    aiMaxAutomationMode: r.aiMaxAutomationMode as "plan" | "confirm" | "auto" | "full_auto" | null,
    aiFullAutoAllowCritical: r.aiFullAutoAllowCritical === false ? false as const : null,
    description: r.description,
    enabled: r.enabled,
    version: r.version,
    createdById: r.createdById,
    updatedById: r.updatedById,
    createdAt: dateToISO(r.createdAt)!,
  }));
}

/**
 * The id prefix of every snippet written in customer `teamId`: Snippet has no
 * owner column, so its immutable, server-generated id records the customer it
 * was created in (`sn-team-<sha256(teamId)>-…`, see teamSnippetPrefix in
 * snippet/service; a regression test keeps the two in step).
 */
export function teamSnippetIdPrefix(teamId: string): string {
  return `sn-team-${createHash("sha256").update(teamId).digest("hex")}-`;
}

export async function exportSnippets(
  scope: ExportScope,
  teamId: string | null,
  db: ExportDb = prisma,
) {
  if (scope === "team") {
    if (!teamId) return [];
    const rows = await readAllPages(async (page) => db.snippet.findMany({
      // Owned by the customer they were written in, whoever wrote them and
      // wherever that person is now: a member transferred from another
      // customer brings no private snippet of that customer into this export.
      // Legacy and platform rows have no provable customer and stay out.
      where: { id: { startsWith: teamSnippetIdPrefix(teamId) } },
      orderBy: [{ title: "asc" }, { id: "asc" }],
      ...page,
    }));
    return rows.map(mapSnippet);
  }
  const rows = await readAllPages(async (page) => db.snippet.findMany({
    orderBy: [{ title: "asc" }, { id: "asc" }],
    ...page,
  }));
  return rows.map(mapSnippet);
}

function mapSnippet(r: {
  id: string;
  title: string;
  description: string | null;
  language: string;
  osDialect?: "ANY" | "LINUX" | "WINDOWS";
  content: string;
  tags: string[];
  isPrivate: boolean;
  createdBy: string | null;
  createdAt: Date;
}) {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    language: r.language,
    osDialect: r.osDialect ?? ("ANY" as const),
    content: r.content,
    tags: r.tags,
    isPrivate: r.isPrivate,
    createdBy: r.createdBy,
    createdAt: dateToISO(r.createdAt)!,
  };
}
