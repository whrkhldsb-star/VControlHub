import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ConflictError, ValidationError } from "@/lib/errors";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { parseNullableBigIntInput } from "@/lib/storage/access-control";
import { normalizeStorageTargetDirectory } from "@/lib/storage/path-utils";

/** `details.reason` of the conflict a save meets when the account changed after the editor read it. */
export const PERMISSIONS_CHANGED = "PERMISSIONS_CHANGED";

/**
 * The account's permissions were changed elsewhere (another administrator, another tab) since the editor read
 * them. It was answered as "another operation is in progress", which a retry never cured: the editor has to read
 * the account again. Distinct reason, so the page can offer exactly that.
 */
export function permissionsChangedError(): ConflictError {
  return new ConflictError(t("backend.user.permissionsChangedElsewhere", currentCopyLocale() ?? "zh"), { reason: PERMISSIONS_CHANGED });
}

export const permissionAccountIdentity = {
  id: true, username: true, displayName: true,
  roles: { select: { role: { select: { key: true } } } },
  teamMembership: {
    select: {
      teamId: true, team: { select: { name: true, deletedAt: true } }, identityTemplateId: true,
      identityTemplate: { select: { permissions: true } },
    },
  },
} as const;

export function readPermissionAccount(db: Prisma.TransactionClient, userId: string) {
  return db.user.findUnique({
    where: { id: userId },
    select: {
      ...permissionAccountIdentity,
      storageAccess: {
        include: { storageNode: { select: { id: true, name: true, driver: true, basePath: true, teamId: true, server: { select: { operatingSystem: true } } } } },
        orderBy: [{ storageNodeId: "asc" }, { pathPrefix: "asc" }],
      },
      serverAccess: {
        include: { server: { select: { id: true, name: true, operatingSystem: true, teamId: true } } },
        orderBy: { serverId: "asc" },
      },
    },
  });
}

/** Hash only persisted inputs to authorization. Usage counters and resource
 * display names may change while an administrator is editing. */
export function permissionVersion(account: NonNullable<Awaited<ReturnType<typeof readPermissionAccount>>>) {
  const member = account.teamMembership;
  const snapshot = [
    account.id, account.roles.map(({ role }) => role.key).sort(),
    member && [member.teamId, member.team.deletedAt, member.identityTemplateId, [...member.identityTemplate.permissions].sort()],
    account.serverAccess.map(row => [row.serverId, row.canRead, row.canConnect, row.canManage, row.canFileRead, row.canFileWrite, row.canFileDelete]),
    account.storageAccess.map(row => [row.storageNodeId, row.pathPrefix, row.canRead, row.canWrite, row.canDelete,
      row.quotaBytes?.toString(), row.maxFileBytes?.toString()]),
  ];
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

const MAX_SIGNED_BIGINT = BigInt("9223372036854775807");
const nullableBigIntInputSchema = z.union([z.string(), z.number(), z.null()]).optional().refine((value) => {
  if (value === null || value === undefined) return true;
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (!/^\d+$/.test(trimmed)) return false;
  try {
    return BigInt(trimmed) <= MAX_SIGNED_BIGINT;
  } catch {
    return false;
  }
});

const storageAccessItemSchema = z.object({
  id: z.string().optional(),
  storageNodeId: z.string().min(1),
  pathPrefix: z.string().max(500).optional(),
  canRead: z.boolean().optional(),
  canWrite: z.boolean().optional(),
  canDelete: z.boolean().optional(),
  quotaBytes: nullableBigIntInputSchema,
  maxFileBytes: nullableBigIntInputSchema,
});

const serverAccessItemSchema = z.object({
  serverId: z.string().min(1),
  canRead: z.boolean(),
  canConnect: z.boolean(),
  canManage: z.boolean(),
  canFileRead: z.boolean(),
  canFileWrite: z.boolean(),
  canFileDelete: z.boolean(),
});

export const patchPermissionsSchema = z.object({
  userId: z.string().min(1),
  version: z.string().max(64).optional(),
  account: z.discriminatedUnion("type", [
    z.object({ type: z.literal("admin") }),
    z.object({ type: z.literal("customer"), teamId: z.string().min(1), identityTemplateId: z.string().min(1).nullable().optional() }),
  ]).optional(),
  storageAccess: z.array(storageAccessItemSchema).max(5000).optional(),
  storageAccessScopeIds: z.array(z.string().min(1)).max(5000).optional(),
  serverAccess: z.array(serverAccessItemSchema).max(5000).optional(),
  serverAccessScopeIds: z.array(z.string().min(1)).max(5000).optional(),
});

export type PermissionPatch = z.infer<typeof patchPermissionsSchema>;

function normalizePathPrefix(value: unknown) {
  const rawPath = String(value ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  const normalized = normalizeStorageTargetDirectory(rawPath);
  if (!normalized.ok) {
    throw new ValidationError(t("backend.user.invalidStoragePath"));
  }
  return normalized.path;
}

function parseStorageLimit(value: unknown) {
  const parsed = parseNullableBigIntInput(value);
  if (value !== null && value !== undefined && String(value).trim() !== "" && parsed === null) {
    throw new ValidationError(t("backend.user.invalidStorageLimit"));
  }
  return parsed;
}

/**
 * Narrow a customer account to specific storage paths and servers of its own
 * customer. Rows are replaced only for the ids listed in the scope arrays, so
 * a partial page of the editor never wipes rows it did not show.
 */
export async function prepareResourceNarrowing(tx: Prisma.TransactionClient, input: PermissionPatch & { teamId: string }) {
  const { userId, teamId, storageAccess, storageAccessScopeIds, serverAccess, serverAccessScopeIds } = input;
  const writes: Array<() => PromiseLike<unknown>> = [];
  if (storageAccess) {
    // Only the account's own customer's nodes can be narrowed.
    const nodeScope = { teamId };
    const scopeIds = storageAccessScopeIds ?? [];
    if (!storageAccessScopeIds || new Set(scopeIds).size !== scopeIds.length || storageAccess.some((grant) => !scopeIds.includes(grant.storageNodeId))) {
      throw new ValidationError(t("backend.user.invalidStorageAccessScope"));
    }
    const validNodeIds = new Set(
      (
        await tx.storageNode.findMany({
          where: { id: { in: scopeIds }, ...nodeScope },
          select: { id: true },
          take: scopeIds.length || 1,
        })
      ).map((node) => node.id),
    );
    if (validNodeIds.size !== scopeIds.length) throw new ValidationError(t("backend.user.unknownStorageNodeInCustomer"));
    const mapped = storageAccess.map((grant) => ({
      userId: userId,
      storageNodeId: String(grant.storageNodeId ?? ""),
      pathPrefix: normalizePathPrefix(grant.pathPrefix),
      // Default deny: an omitted flag must never silently grant read access.
      canRead: grant.canRead ?? false,
      canWrite: grant.canWrite ?? false,
      canDelete: grant.canDelete ?? false,
      quotaBytes: parseStorageLimit(grant.quotaBytes),
      maxFileBytes: parseStorageLimit(grant.maxFileBytes),
    }));
    const outOfTeam = mapped
      .map((grant) => grant.storageNodeId)
      .filter((id) => id && !validNodeIds.has(id));
    if (outOfTeam.length > 0) {
      throw new ValidationError(t("backend.user.storageNodesOutsideCurrentTeamScope"));
    }
    const seen = new Set<string>();
    for (const grant of mapped) {
      const key = `${grant.storageNodeId}\0${grant.pathPrefix}`;
      if (seen.has(key)) {
        throw new ValidationError(t("backend.user.duplicateStorageAccess"));
      }
      seen.add(key);
    }
    writes.push(() => tx.userStorageAccess.deleteMany({
      where: { userId: userId, storageNodeId: { in: scopeIds } },
    }));
    // Keep grants with every flag cleared: without any row a node is not
    // narrowed at all, so a cleared grant is how a node gets blocked.
    const rows = mapped.filter((grant) => grant.storageNodeId && validNodeIds.has(grant.storageNodeId));
    if (rows.length > 0) {
      writes.push(() => tx.userStorageAccess.createMany({ data: rows, skipDuplicates: true }));
    }
  }

  if (serverAccess) {
    const serverScope = { teamId };
    const ids = serverAccess.map((grant) => grant.serverId);
    const scopeIds = serverAccessScopeIds ?? [];
    if (!serverAccessScopeIds || new Set(ids).size !== ids.length || new Set(scopeIds).size !== scopeIds.length || ids.some((id) => !scopeIds.includes(id))) {
      throw new ValidationError(t("backend.user.invalidServerAccessScope"));
    }
    const known = await tx.server.findMany({
      where: { id: { in: scopeIds }, ...serverScope },
      select: { id: true },
      take: scopeIds.length || 1,
    });
    if (known.length !== scopeIds.length) {
      throw new ValidationError(t("backend.user.unknownServerInCustomer"));
    }
    writes.push(() => tx.userServerAccess.deleteMany({
      where: { userId: userId, serverId: { in: scopeIds } },
    }));
    if (serverAccess.length > 0) {
      writes.push(() => tx.userServerAccess.createMany({
        data: serverAccess.map((grant) => ({ userId: userId, ...grant })),
      }));
    }
  }
  return async () => {
    for (const write of writes) await write();
  };
}
