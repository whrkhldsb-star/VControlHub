import { hasCaseInsensitiveLocalPaths, isWindowsStorageBasePath } from "./path-utils";
import { lockStorageWrite } from "./mutation-lock";
import { normalizeAccessPath, pathMatchesGrant, quotaGrantPolicy } from "./quota-policy";
import { ConflictError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, isGlobalTeamManager } from "@/lib/auth/team-scope";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";

export type StorageAccessOperation = "read" | "write" | "delete";
type WriteMember = { relativePath: string; size: number | bigint | null; indexedSize?: number | bigint | null };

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

export type StorageAccessDecision = {
  allowed: boolean;
  reason?: string;
  matchedGrantId?: string;
  verifyMove?: () => Promise<void>;
  /**
   * Present when a grant quota check was serialized via advisory lock.
   * Callers that pass writeBytes MUST release this after the FileEntry index
   * is updated (or on any early failure) so concurrent writers can re-check
   * usage against committed sizes.
   */
  releaseQuotaGuard?: () => Promise<void>;
};

/** Best-effort release helper for optional quota serialization guards. */
export async function releaseStorageQuotaGuard(
  decision: StorageAccessDecision | null | undefined,
): Promise<void> {
  if (!decision?.releaseQuotaGuard) return;
  try {
    await decision.releaseQuotaGuard();
  } catch {
    // Advisory unlock is best-effort; never fail the request path on release.
  }
}

type StorageAccessGrantRow = Prisma.UserStorageAccessGetPayload<Record<string, never>>;

/**
 * Normalize grant / target relative paths for matching.
 * Empty prefix means whole-node access. Invalid paths (absolute, `..`) return null.
 * Delegates to path-utils so grant matching shares rules with listing/upload paths.
 */
export { pathMatchesGrant } from "./quota-policy";

function grantAllowsOperation(
  grant: { canRead: boolean; canWrite: boolean; canDelete: boolean },
  operation: StorageAccessOperation,
) {
  if (operation === "read") return grant.canRead;
  if (operation === "write") return grant.canWrite;
  return grant.canDelete;
}

export function parseNullableBigIntInput(value: unknown): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "bigint") return value >= BigInt(0) ? value : null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? BigInt(Math.floor(value)) : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^\d+$/.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

async function getGrantUsageBytes(input: { storageNodeId: string; pathPrefix: string; caseInsensitive?: boolean }) {
  const normalizedPrefix = normalizeAccessPath(input.pathPrefix);
  if (normalizedPrefix === null) return BigInt(0);
  const exact = input.caseInsensitive ? { equals: escapeLikeLiteral(normalizedPrefix), mode: "insensitive" as const } : normalizedPrefix;
  const mode = input.caseInsensitive ? { mode: "insensitive" as const } : {};
  const usage = await prisma.fileEntry.aggregate({
    where: {
      storageNodeId: input.storageNodeId,
      // Count both live and recycle-bin files because soft-deleted files remain
      // on disk until permanently purged and must not bypass grant quotas.
      entryType: "FILE",
      ...(normalizedPrefix
        ? {
            OR: [
              { relativePath: exact },
              { relativePath: { startsWith: escapeLikeLiteral(`${normalizedPrefix}/`), ...mode } },
            ],
          }
        : {}),
    },
    _sum: { size: true },
  });

  return usage._sum.size ?? BigInt(0);
}

/** Size of the live file at the write target (0 for a new file or a directory target). */
async function getReplacedFileBytes(storageNodeId: string, targetPath: string, caseInsensitive = false) {
  if (!targetPath) return BigInt(0);
  const existing = await prisma.fileEntry.findFirst({
    where: {
      storageNodeId,
      relativePath: caseInsensitive ? { equals: escapeLikeLiteral(targetPath), mode: "insensitive" as const } : targetPath,
      isDeleted: false,
      entryType: "FILE",
    },
    select: { size: true },
  });
  return existing?.size ?? BigInt(0);
}

/**
 * Quota semantics: a grant's quotaBytes bounds live and recycled file bytes under its
 * pathPrefix on that node, whoever wrote them — users with grants on the same
 * directory share what is stored there, each measured against their own
 * grant. writeBytes is the full size of the file being written; overwriting
 * an existing file is charged only the difference.
 */
export async function assertStorageAccess(input: {
  session: SessionPayload;
  storageNodeId: string;
  relativePath?: string | null;
  operation: StorageAccessOperation;
  writeBytes?: number | bigint | null;
  /** Directory sync cannot account for files before they are written. */
  unmeteredTreeWrite?: boolean;
  writeMembers?: ReadonlyArray<WriteMember>;
  quotaLock?: Awaited<ReturnType<typeof lockStorageWrite>>;
  measureMove?: () => Promise<{ bytes: bigint; largest: bigint; version: string }>;
  /** A directory arriving at once: the per-file limit applies to its largest file, the quota to writeBytes. */
  largestFileBytes?: number | bigint | null;
  /**
   * The bytes are moved from this path on the same node. Already under the
   * grant's prefix, they are counted there and the move does not grow it.
   */
  movedFrom?: string | null;
}, db: Pick<Prisma.TransactionClient, "storageNode" | "userStorageAccess"> = prisma): Promise<StorageAccessDecision> {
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
  if (
    isGlobalTeamManager(input.session)
    || sessionHasPermission(input.session, "storage:manage-node")
  ) {
    return { allowed: true };
  }

  const grants = await loadStorageGrants(input.session.userId, input.storageNodeId, db);

  // Path grants narrow a customer account, like per-server rows: without any
  // grant on this node the identity template's permissions apply to all of it.
  if (grants.length === 0) {
    return { allowed: true };
  }

  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const { matching: matchingGrants, writable } = quotaGrantPolicy(grants, targetPath, caseInsensitive);
  const operationGrant = input.operation === "write" ? writable : matchingGrants.find(grant => grantAllowsOperation(grant, input.operation));

  if (!operationGrant) {
    return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.noAccess };
  }

  if (input.unmeteredTreeWrite && input.operation === "write") {
    // Include narrower grants below the target: rsync can populate their files too.
    const limited = grants.some(grant => (grant.maxFileBytes !== null || grant.quotaBytes !== null)
      && (pathMatchesGrant(targetPath, grant.pathPrefix, caseInsensitive) || pathMatchesGrant(grant.pathPrefix, targetPath, caseInsensitive)));
    if (limited) return { allowed: false, reason: "unmetered_tree_write" };
  }
  let verifyMove: (() => Promise<void>) | undefined;
  const members = input.writeMembers;
  let capacityGrants = members
    ? grants.filter(grant => members.some(member => pathMatchesGrant(member.relativePath, grant.pathPrefix, caseInsensitive)))
    : matchingGrants;
  if (input.measureMove) {
    const limited = grants.filter(grant => grant.maxFileBytes !== null || grant.quotaBytes !== null);
    // One aggregate cannot admit a subtree against a second, nested destination prefix.
    if (limited.some(grant => { const gp = normalizeAccessPath(grant.pathPrefix); return gp !== null && (caseInsensitive ? gp.toLowerCase() !== targetPath.toLowerCase() : gp !== targetPath) && pathMatchesGrant(gp, targetPath, caseInsensitive); })) {
      return { allowed: false, reason: "unmetered_tree_write" };
    }
    capacityGrants = limited.filter(grant => pathMatchesGrant(targetPath, grant.pathPrefix, caseInsensitive));
    if (capacityGrants.length) {
      const measure = input.measureMove;
      const first = await measure();
      input = { ...input, writeBytes: first.bytes, largestFileBytes: first.largest };
      verifyMove = async () => {
        const current = await measure();
        if (current.version !== first.version || current.bytes !== first.bytes || current.largest !== first.largest) {
          throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
        }
      };
    }
  }
  const writeBytes = input.writeBytes === null || input.writeBytes === undefined
    ? null
    : typeof input.writeBytes === "bigint"
      ? input.writeBytes
      : BigInt(Math.max(0, Math.floor(input.writeBytes)));

  // Restore retains delete authorization but must admit the revived bytes.
  if ((input.operation === "write" || input.operation === "delete") && writeBytes !== null) {
    const largestFileBytes = input.largestFileBytes === null || input.largestFileBytes === undefined
      ? writeBytes
      : BigInt(input.largestFileBytes);
    const charges = new Map(capacityGrants.map(grant => {
      let bytes = writeBytes, largest = largestFileBytes;
      if (members) {
        bytes = BigInt(0);
        largest = BigInt(0);
        for (const member of members) {
          if (member.size == null || !pathMatchesGrant(member.relativePath, grant.pathPrefix, caseInsensitive)) continue;
          const size = BigInt(member.size);
          bytes += size;
          if (size > largest) largest = size;
        }
      }
      return [grant.id, { bytes, largest }];
    }));
    const tooSmall = capacityGrants.find(grant => grant.maxFileBytes !== null && charges.get(grant.id)!.largest > grant.maxFileBytes);
    if (tooSmall) return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.fileTooLarge, matchedGrantId: tooSmall.id };

    const movedFrom = input.movedFrom === null || input.movedFrom === undefined ? null : normalizeAccessPath(input.movedFrom);
    const quotas = capacityGrants.filter(grant => grant.quotaBytes !== null &&
      (movedFrom === null || !pathMatchesGrant(movedFrom, grant.pathPrefix, caseInsensitive)));
    if (quotas.length) {
      // If the caller pre-acquired a single-connection path lock WITHOUT the node
      // quota lock (because no quota grant existed at precheck, then one raced in),
      // tell `lockStorageWriteAccess` to release and re-acquire with `withQuota: true`
      // so we never hold two separate lock connections simultaneously.
      if (input.quotaLock && (input.quotaLock.nodeId !== input.storageNodeId || !input.quotaLock.hasQuotaLock)) {
        throw new RetryWithQuotaLockError();
      }
      // Grants on overlapping paths (including different users) count the
      // same files. Serialize by node, never by grant id.
      // Lock is held until the caller releases after FileEntry create/update.
      const releaseQuotaGuard =
        input.quotaLock?.nodeId === input.storageNodeId && input.quotaLock.hasQuotaLock
          ? async () => {}
          : await acquireAdvisoryLock("storage-quota", input.storageNodeId);
      try {
        // The grant already counts the live file being replaced AND any files currently
        // sitting in the recycle bin. On recycle-bin restore (`operation === "delete"`),
        // the revived bytes are already in `usedBytes`, so we verify `usedBytes <= quotaBytes`
        // without double-charging them.
        const isRecycleRestore = input.operation === "delete";
        const replacedBytes = isRecycleRestore || members ? BigInt(0) : await getReplacedFileBytes(input.storageNodeId, targetPath, caseInsensitive);
        for (const grant of quotas) {
          const usedBytes = await getGrantUsageBytes({ storageNodeId: input.storageNodeId, pathPrefix: grant.pathPrefix, caseInsensitive });
          // The bin already pays for indexed sizes. Restore charges just the change on disk, per grant.
          const addedBytes = isRecycleRestore ? (members ?? []).reduce((delta, member) =>
            member.indexedSize !== undefined && pathMatchesGrant(member.relativePath, grant.pathPrefix, caseInsensitive)
              ? delta + BigInt(member.size ?? 0) - BigInt(member.indexedSize ?? 0) : delta, BigInt(0)) : charges.get(grant.id)!.bytes;
          if (usedBytes - replacedBytes + addedBytes > grant.quotaBytes!) {
            await releaseQuotaGuard();
            return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.quotaExceeded, matchedGrantId: grant.id };
          }
        }
      } catch (error) {
        await releaseQuotaGuard();
        throw error;
      }
      return {
        allowed: true,
        matchedGrantId: operationGrant.id,
        releaseQuotaGuard, verifyMove,
      };
    }
  }

  return { allowed: true, matchedGrantId: operationGrant.id, verifyMove };
}

class RetryWithQuotaLockError extends Error {}

async function sessionHasQuotaGrantsOnNode(session: SessionPayload, storageNodeId: string): Promise<boolean> {
  if (isGlobalTeamManager(session) || sessionHasPermission(session, "storage:manage-node")) {
    return false;
  }
  const grants = await loadStorageGrants(session.userId, storageNodeId);
  return grants.some((grant) => grant.quotaBytes !== null);
}

/**
 * Keep quota admission and the protected path on ONE dedicated connection.
 * Only takes the node-wide `storage-quota` lock when the caller actually has
 * quota-bearing grants on the node so admins and ungranted users can upload
 * distinct files in parallel without serializing on the whole node.
 */
export async function lockStorageWriteAccess(
  input: Parameters<typeof assertStorageAccess>[0] & {
    relativePath: string;
    sourcePath?: string;
    withOperationLock?: boolean;
    measureRestore?: () => Promise<WriteMember[]>;
  },
) {
  const needsMeteredQuota =
    (input.writeBytes !== null && input.writeBytes !== undefined) || input.measureMove !== undefined || input.measureRestore !== undefined;
  let withQuota = needsMeteredQuota
    ? await sessionHasQuotaGrantsOnNode(input.session, input.storageNodeId)
    : false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const lock = await lockStorageWrite(input.storageNodeId, input.relativePath, {
      withQuota,
      sourcePath: input.sourcePath,
      withOperationLock: input.withOperationLock,
    });
    try {
      let decision = await assertStorageAccess({ ...input, quotaLock: lock });
      if (decision.allowed && input.measureRestore) {
        const members = await input.measureRestore();
        decision = await assertStorageAccess({ ...input, quotaLock: lock, writeMembers: members,
          writeBytes: members.reduce((sum, member) => sum + BigInt(member.size ?? 0), BigInt(0)) });
      }
      if (decision.allowed) return { ...decision, releaseQuotaGuard: lock.release };
      await lock.release();
      return decision;
    } catch (error) {
      await lock.release();
      if (error instanceof RetryWithQuotaLockError && !withQuota) {
        withQuota = true;
        continue;
      }
      throw error;
    }
  }
  return { allowed: false, reason: STORAGE_ACCESS_DENIED_REASONS.noAccess } satisfies StorageAccessDecision;
}

async function loadStorageGrants(userId: string, storageNodeId: string, db: Pick<Prisma.TransactionClient, "userStorageAccess"> = prisma) {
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

function isCaseInsensitiveStorageNode(node: { driver: string; basePath: string | null; server: { operatingSystem: string } | null } | null): boolean {
  if (!node) return false;
  return hasCaseInsensitiveLocalPaths(node.driver)
    || (node.driver === "SFTP" && (node.server?.operatingSystem === "WINDOWS" || Boolean(node.basePath && isWindowsStorageBasePath(node.basePath))));
}

/** Limits on a write; null means none. */
export type StorageWriteCapacity = { maxFileBytes: bigint | null; remainingBytes: bigint | null };

/**
 * What a write may add under the caller's grant for this path, for work whose
 * size is only known once it has run (a remote download): the per-file limit
 * and what is left of the quota. Read without the quota lock, so concurrent
 * downloads into one grant can still overrun it together; an upload, whose
 * size is known up front, goes through assertStorageAccess and is exact.
 * Call after access itself was allowed.
 */
export async function getStorageWriteCapacity(input: {
  session: SessionPayload;
  storageNodeId: string;
  relativePath?: string | null;
}): Promise<StorageWriteCapacity> {
  const unlimited = { maxFileBytes: null, remainingBytes: null };
  if (isGlobalTeamManager(input.session) || sessionHasPermission(input.session, "storage:manage-node")) return unlimited;
  const grants = await loadStorageGrants(input.session.userId, input.storageNodeId);
  if (grants.length === 0) return unlimited;
  const node = await prisma.storageNode.findFirst({
    where: { id: input.storageNodeId, ...activeCustomerTeamWhere(input.session) },
    select: { driver: true, basePath: true, server: { select: { operatingSystem: true } } },
  });
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const targetPath = normalizeAccessPath(input.relativePath);
  const matching = targetPath === null ? [] : grants.filter(grant => pathMatchesGrant(targetPath, grant.pathPrefix, caseInsensitive));
  if (!matching.some(grant => grantAllowsOperation(grant, "write"))) return { maxFileBytes: BigInt(0), remainingBytes: BigInt(0) };
  const capacity: StorageWriteCapacity = { ...unlimited };
  for (const grant of matching) {
    if (grant.maxFileBytes !== null && (capacity.maxFileBytes === null || grant.maxFileBytes < capacity.maxFileBytes)) {
      capacity.maxFileBytes = grant.maxFileBytes;
    }
    if (grant.quotaBytes === null) continue;
    const used = await getGrantUsageBytes({ storageNodeId: input.storageNodeId, pathPrefix: grant.pathPrefix, caseInsensitive });
    const remaining = grant.quotaBytes - used;
    if (capacity.remainingBytes === null || remaining < capacity.remainingBytes) {
      capacity.remainingBytes = remaining > BigInt(0) ? remaining : BigInt(0);
    }
  }
  return capacity;
}

/** The most one file may be under these limits; null when unlimited. */
export function largestAllowedWrite(capacity: StorageWriteCapacity): bigint | null {
  const limits = [capacity.maxFileBytes, capacity.remainingBytes].filter((value): value is bigint => value !== null);
  return limits.length ? limits.reduce((a, b) => (a < b ? a : b)) : null;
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
  const bypassMemberGrants = isGlobalTeamManager(input.session)
    || sessionHasPermission(input.session, "storage:manage-node");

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
  const grants: StorageAccessGrantRow[] = [];
  let grantCursor: { id: string } | undefined;
  do {
    const page = await prisma.userStorageAccess.findMany({
      where: { userId: input.session.userId, storageNodeId: { in: nodeIds } },
      orderBy: { id: "asc" },
      take: 500,
      ...(grantCursor ? { cursor: grantCursor, skip: 1 } : {}),
    });
    grants.push(...page);
    grantCursor = page.length === 500 ? { id: page[page.length - 1]!.id } : undefined;
  } while (grantCursor);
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

export async function getStorageAccessUsage(input: { storageNodeId: string; pathPrefix: string }) {
  return getGrantUsageBytes(input);
}
