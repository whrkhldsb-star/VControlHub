import type { Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, isGlobalTeamManager } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { StorageMutationGuard, StorageMutationLockHandle } from "./mutation-lock";
import { isCaseInsensitiveStorageNode } from "./path-utils";
import { normalizeAccessPath, pathMatchesGrant, quotaGrantPolicy } from "./quota-policy";

export type StorageAccessOperation = "read" | "write" | "delete";
export type WriteMember = { relativePath: string; size: number | bigint | null; indexedSize?: number | bigint | null };

/**
 * Stable machine-readable denial codes carried in `StorageAccessDecision.reason`.
 * Render them for clients via `storageAccessDeniedCopy()` (access-denied.ts) —
 * never return them (or English prose) straight to the API surface.
 */
export const STORAGE_ACCESS_DENIED_REASONS = {
  missingPermission: "no_permission",
  noAccess: "no_access",
  pathNotAllowed: "path_not_allowed",
  fileTooLarge: "file_too_large",
  quotaExceeded: "quota_exceeded",
} as const;

export type StorageAccessDecision = Partial<StorageMutationGuard> & {
  allowed: boolean;
  reason?: string;
  matchedGrantId?: string;
  verifyMove?: () => Promise<void>;
  /** Release after the FileEntry commit or on any early failure. */
  releaseQuotaGuard?: () => Promise<void>;
};

export type StorageAccessInput = {
  session: SessionPayload;
  storageNodeId: string;
  relativePath?: string | null;
  operation: StorageAccessOperation;
  writeBytes?: number | bigint | null;
  /** Directory sync cannot account for files before they are written. */
  unmeteredTreeWrite?: boolean;
  writeMembers?: ReadonlyArray<WriteMember>;
  quotaLock?: StorageMutationLockHandle;
  measureMove?: () => Promise<{ bytes: bigint; largest: bigint; version: string }>;
  /** A directory arriving at once: the per-file limit applies to its largest file, the quota to writeBytes. */
  largestFileBytes?: number | bigint | null;
  /**
   * The bytes are moved from this path on the same node. Already under the
   * grant's prefix, they are counted there and the move does not grow it.
   */
  movedFrom?: string | null;
};

type StorageAccessGrantRow = Prisma.UserStorageAccessGetPayload<Record<string, never>>;

export type StorageGrantScope = {
  targetPath: string;
  caseInsensitive: boolean;
  grants: StorageAccessGrantRow[];
  matchingGrants: StorageAccessGrantRow[];
  operationGrant: StorageAccessGrantRow;
};

export function grantAllowsOperation(
  grant: { canRead: boolean; canWrite: boolean; canDelete: boolean },
  operation: StorageAccessOperation,
) {
  if (operation === "read") return grant.canRead;
  if (operation === "write") return grant.canWrite;
  return grant.canDelete;
}

export function bypassesStorageGrants(session: SessionPayload) {
  return isGlobalTeamManager(session) || sessionHasPermission(session, "storage:manage-node");
}

/** Managers and users without grant rows have no path limits after role and tenant checks. */
export async function resolveStorageGrants(
  input: StorageAccessInput,
  db: Pick<Prisma.TransactionClient, "storageNode" | "userStorageAccess">,
): Promise<{ allowed: false; reason: string } | { allowed: true; scope: StorageGrantScope | null }> {
  const requiredPermission = input.operation === "delete" ? "storage:delete" : input.operation === "read" ? "storage:read" : "storage:write";
  if (!sessionHasPermission(input.session, requiredPermission)) {
    return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.missingPermission };
  }

  // Multi-tenant: node must be visible under the strict customer scope (an
  // administrator's "all customers" view sees every customer). Unassigned
  // (teamId null) nodes are quarantined legacy data, so a foreign team's
  // storage_manager cannot authorize them by id — grants and the legacy
  // fallback cannot reach a quarantined node either. An archived customer's
  // files stay unreadable, even to that all-customers view, until it is
  // restored (activeCustomerTeamWhere); backups and exports do not come
  // through this operational gate.
  const nodeScope = activeCustomerTeamWhere(input.session);
  const node = await db.storageNode.findFirst({
    where: { id: input.storageNodeId, ...nodeScope },
    select: { id: true, driver: true, basePath: true, server: { select: { operatingSystem: true } } },
  });
  if (!node) {
    return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.noAccess };
  }

  const targetPath = normalizeAccessPath(input.relativePath);
  if (targetPath === null) {
    return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.pathNotAllowed };
  }

  // Administrators and node managers are not narrowed by path grants. The
  // permission check above still limits a token to the operation it carries.
  if (bypassesStorageGrants(input.session)) return { allowed: true, scope: null };

  const grants = await loadStorageGrants(input.session.userId, input.storageNodeId, db);

  // Path grants narrow a customer account, like per-server rows: without any
  // grant on this node the identity template's permissions apply to all of it.
  if (grants.length === 0) {
    return { allowed: true, scope: null };
  }

  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const { matching: matchingGrants, writable } = quotaGrantPolicy(grants, targetPath, caseInsensitive);
  const operationGrant = input.operation === "write" ? writable : matchingGrants.find(grant => grantAllowsOperation(grant, input.operation));

  if (!operationGrant) {
    return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.noAccess };
  }

  return { allowed: true, scope: { targetPath, caseInsensitive, grants, matchingGrants, operationGrant } };
}

export async function sessionHasQuotaGrantsOnNode(session: SessionPayload, storageNodeId: string): Promise<boolean> {
  if (bypassesStorageGrants(session)) {
    return false;
  }
  const grants = await loadStorageGrants(session.userId, storageNodeId);
  return grants.some((grant) => grant.quotaBytes !== null);
}

export async function loadStorageGrants(
  userId: string,
  storageNodeId: string | { in: string[] },
  db: Pick<Prisma.TransactionClient, "userStorageAccess"> = prisma,
) {
  const grants: StorageAccessGrantRow[] = [];
  let grantCursor: { id: string } | undefined;
  do {
    const page = await db.userStorageAccess.findMany({
      where: { userId, storageNodeId },
      orderBy: { id: "asc" },
      take: 500,
      ...(grantCursor ? { cursor: grantCursor, skip: 1 } : {}),
    });
    grants.push(...page);
    grantCursor = page.length === 500 ? { id: page[page.length - 1]!.id } : undefined;
  } while (grantCursor);
  return grants;
}

export type StorageAccessCapability = {
  canRead: boolean;
  canWrite: boolean;
  canDelete: boolean;
};

export function getStorageAccessCapabilityKey(input: {
  storageNodeId: string;
  relativePath?: string | null;
}) {
  const normalizedPath = normalizeAccessPath(input.relativePath);
  if (normalizedPath === null) return null;
  return `${input.storageNodeId}:${normalizedPath}`;
}

export async function getStorageAccessCapabilities(input: {
  session: SessionPayload;
  targets: Array<{ storageNodeId: string; relativePath?: string | null }>;
}): Promise<Map<string, StorageAccessCapability>> {
  const result = new Map<string, StorageAccessCapability>();
  const canRoleRead = sessionHasPermission(input.session, "storage:read");
  const canRoleWrite = sessionHasPermission(input.session, "storage:write");
  const canRoleDelete = sessionHasPermission(input.session, "storage:delete");
  const bypassMemberGrants = bypassesStorageGrants(input.session);

  const uniqueTargets = new Map<string, { storageNodeId: string; relativePath: string }>();
  for (const target of input.targets) {
    const normalizedPath = normalizeAccessPath(target.relativePath);
    if (normalizedPath === null) {
      result.set(`${target.storageNodeId}:`, { canRead: false, canWrite: false, canDelete: false });
      continue;
    }
    uniqueTargets.set(`${target.storageNodeId}:${normalizedPath}`, {
      storageNodeId: target.storageNodeId,
      relativePath: normalizedPath,
    });
  }

  if (uniqueTargets.size === 0) return result;

  const candidateNodeIds = [...new Set([...uniqueTargets.values()].map((target) => target.storageNodeId))];
  // Same scope as assertStorageAccess: archived customers' nodes are denied.
  const nodeScope = activeCustomerTeamWhere(input.session);
  const visibleNodes = await prisma.storageNode.findMany({
    where: { id: { in: candidateNodeIds }, ...nodeScope },
    select: { id: true, driver: true, basePath: true, server: { select: { operatingSystem: true } } },
    take: 5000,
  });
  const visibleNodeMap = new Map(visibleNodes.map((n) => [n.id, n]));
  const visibleNodeIds = new Set(visibleNodeMap.keys());

  // Mark foreign-team nodes as fully denied.
  for (const [key, target] of uniqueTargets) {
    if (!visibleNodeIds.has(target.storageNodeId)) {
      result.set(key, { canRead: false, canWrite: false, canDelete: false });
    }
  }

  if (bypassMemberGrants) {
    for (const [key, target] of uniqueTargets) {
      if (visibleNodeIds.has(target.storageNodeId)) {
        result.set(key, {
          canRead: canRoleRead,
          canWrite: canRoleWrite,
          canDelete: canRoleDelete,
        });
      }
    }
    return result;
  }

  const nodeIds = [...visibleNodeIds];
  if (nodeIds.length === 0) return result;
  const grants = await loadStorageGrants(input.session.userId, { in: nodeIds });
  const grantsByNode = new Map<string, StorageAccessGrantRow[]>();
  for (const grant of grants) {
    const rows = grantsByNode.get(grant.storageNodeId) ?? [];
    rows.push(grant);
    grantsByNode.set(grant.storageNodeId, rows);
  }

  for (const [key, target] of uniqueTargets) {
    const nodeGrants = grantsByNode.get(target.storageNodeId) ?? [];
    // No grant on the node: not narrowed, the template's permissions apply.
    if (nodeGrants.length === 0) {
      result.set(key, { canRead: canRoleRead, canWrite: canRoleWrite, canDelete: canRoleDelete });
      continue;
    }

    const caseInsensitive = isCaseInsensitiveStorageNode(visibleNodeMap.get(target.storageNodeId) ?? null);
    const matchingGrants = nodeGrants.filter((grant) => pathMatchesGrant(target.relativePath, grant.pathPrefix, caseInsensitive));
    result.set(key, {
      canRead: canRoleRead && matchingGrants.some((grant) => grant.canRead),
      canWrite: canRoleWrite && matchingGrants.some((grant) => grant.canWrite),
      canDelete: canRoleDelete && matchingGrants.some((grant) => grant.canDelete),
    });
  }

  return result;
}
