import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { ConflictError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import {
  bypassesStorageGrants,
  grantAllowsOperation,
  loadStorageGrants,
  STORAGE_ACCESS_DENIED_REASONS,
  type StorageAccessDecision,
  type StorageAccessInput,
  type StorageGrantScope,
} from "./access-grants";
import { isCaseInsensitiveStorageNode } from "./path-utils";
import { normalizeAccessPath, pathMatchesGrant } from "./quota-policy";

export class RetryWithQuotaLockError extends Error {}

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

export async function evaluateStorageQuota(
  input: StorageAccessInput,
  scope: StorageGrantScope,
  approval: StorageAccessDecision,
): Promise<StorageAccessDecision> {
  const { targetPath, caseInsensitive, grants, matchingGrants, operationGrant } = scope;
  const lock = input.quotaLock;
  if (input.unmeteredTreeWrite && input.operation === "write") {
    // Include narrower grants below the target: rsync can populate their files too.
    const limited = grants.some(grant => (grant.maxFileBytes !== null || grant.quotaBytes !== null)
      && (pathMatchesGrant(targetPath, grant.pathPrefix, caseInsensitive) || pathMatchesGrant(grant.pathPrefix, targetPath, caseInsensitive)));
    if (limited) return { allowed: false, reason: "unmetered_tree_write" };
  }
  let verifyMove = approval.verifyMove;
  const members = input.writeMembers;
  let capacityGrants = members
    ? grants.filter(grant => members.some(member => pathMatchesGrant(member.relativePath, grant.pathPrefix, caseInsensitive)))
    : matchingGrants;
  if (input.measureMove) {
    const limited = grants.filter(grant => grant.maxFileBytes !== null || grant.quotaBytes !== null);
    // One aggregate cannot admit a subtree against a second, nested destination prefix.
    if (limited.some(grant => {
      const prefix = normalizeAccessPath(grant.pathPrefix);
      if (prefix === null) return false;
      const samePath = caseInsensitive ? prefix.toLowerCase() === targetPath.toLowerCase() : prefix === targetPath;
      return !samePath && pathMatchesGrant(prefix, targetPath, caseInsensitive);
    })) {
      return { allowed: false, reason: "unmetered_tree_write" };
    }
    capacityGrants = limited.filter(grant => pathMatchesGrant(targetPath, grant.pathPrefix, caseInsensitive));
    if (capacityGrants.length) {
      const measure = input.measureMove;
      const first = await measure();
      input = { ...input, writeBytes: first.bytes, largestFileBytes: first.largest };
      verifyMove = async () => {
        const current = await measure();
        lock?.assertHeld();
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
        ...approval,
        matchedGrantId: operationGrant.id,
        releaseQuotaGuard, verifyMove,
      };
    }
  }

  return { ...approval, matchedGrantId: operationGrant.id, verifyMove };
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
  if (bypassesStorageGrants(input.session)) return unlimited;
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

export async function getStorageAccessUsage(input: { storageNodeId: string; pathPrefix: string }) {
  return getGrantUsageBytes(input);
}
