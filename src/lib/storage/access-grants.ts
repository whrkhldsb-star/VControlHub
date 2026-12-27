import type { Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, isGlobalTeamManager } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { StorageMutationGuard, StorageMutationLockHandle } from "./mutation-lock";
import { isCaseInsensitiveStorageNode } from "./path-utils";
import { indexedAncestors } from "./indexed-path";
import { normalizeAccessPath, quotaGrantPolicy } from "./quota-policy";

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

const grantSelect = {
  id: true, storageNodeId: true, pathPrefix: true, canRead: true, canWrite: true, canDelete: true,
  quotaBytes: true, maxFileBytes: true,
} satisfies Prisma.UserStorageAccessSelect;
type StorageAccessGrantRow = Prisma.UserStorageAccessGetPayload<{ select: typeof grantSelect }>;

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
  // Saving permissions replaces the grant rows. Losing a cursor between pages would
  // silently drop later limits or make a restricted node inherit the full template.
  // Use one snapshot for the requested node or the bounded set of visible targets.
  return db.userStorageAccess.findMany({
    where: { userId, storageNodeId },
    select: grantSelect,
    orderBy: { id: "asc" },
  });
}

export type StorageAccessCapability = {
  canRead: boolean;
  canWrite: boolean;
  canDelete: boolean;
};

// A colon is legal in both a node id and a non-Windows path. Escape the id before joining them.
function capabilityKey(storageNodeId: string, normalizedPath: string) {
  return `${storageNodeId.replaceAll("%", "%25").replaceAll(":", "%3A")}:${normalizedPath}`;
}

export function getStorageAccessCapabilityKey(input: {
  storageNodeId: string;
  relativePath?: string | null;
}) {
  const normalizedPath = normalizeAccessPath(input.relativePath);
  if (normalizedPath === null) return null;
  return capabilityKey(input.storageNodeId, normalizedPath);
}

/** Index each grant once. The root and the exact ancestors of a normalized
 * path are precisely the prefixes that pathMatchesGrant accepts. */
function indexGrants(grants: StorageAccessGrantRow[], caseInsensitive: boolean) {
  const spelling = (path: string) => caseInsensitive ? path.toLowerCase() : path;
  const byPrefix = Map.groupBy(grants, grant => {
    const prefix = normalizeAccessPath(grant.pathPrefix);
    // An invalid grant still narrows access, but matches no path.
    return prefix === null ? null : spelling(prefix);
  });
  return (normalizedPath: string) => {
    const prefixes = normalizedPath ? ["", ...indexedAncestors(spelling(normalizedPath))] : [""];
    return prefixes.flatMap(prefix => byPrefix.get(prefix) ?? []);
  };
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
      result.set(capabilityKey(target.storageNodeId, ""), { canRead: false, canWrite: false, canDelete: false });
      continue;
    }
    uniqueTargets.set(capabilityKey(target.storageNodeId, normalizedPath), {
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
  const grants = bypassMemberGrants || !visibleNodeMap.size ? []
    : await loadStorageGrants(input.session.userId, { in: [...visibleNodeMap.keys()] });
  const grantsByNode = new Map<string, ReturnType<typeof indexGrants>>();
  for (const [nodeId, rows] of Map.groupBy(grants, grant => grant.storageNodeId)) {
    const node = visibleNodeMap.get(nodeId);
    if (node) grantsByNode.set(nodeId, indexGrants(rows, isCaseInsensitiveStorageNode(node)));
  }

  for (const [key, target] of uniqueTargets) {
    // Only a visible node can inherit the template's permissions when it has no grants.
    if (!visibleNodeMap.has(target.storageNodeId)) {
      result.set(key, { canRead: false, canWrite: false, canDelete: false });
      continue;
    }
    const matches = grantsByNode.get(target.storageNodeId);
    if (!matches) {
      result.set(key, { canRead: canRoleRead, canWrite: canRoleWrite, canDelete: canRoleDelete });
      continue;
    }

    const matchingGrants = matches(target.relativePath);
    result.set(key, {
      canRead: canRoleRead && matchingGrants.some((grant) => grant.canRead),
      canWrite: canRoleWrite && matchingGrants.some((grant) => grant.canWrite),
      canDelete: canRoleDelete && matchingGrants.some((grant) => grant.canDelete),
    });
  }

  return result;
}
