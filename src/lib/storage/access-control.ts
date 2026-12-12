import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import {
  resolveStorageGrants,
  sessionHasQuotaGrantsOnNode,
  STORAGE_ACCESS_DENIED_REASONS,
  type StorageAccessDecision,
  type StorageAccessInput,
  type WriteMember,
} from "./access-grants";
import { evaluateStorageQuota, RetryWithQuotaLockError } from "./access-quota";
import { lockStorageWrite, type StorageMutationGuard } from "./mutation-lock";

export {
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  STORAGE_ACCESS_DENIED_REASONS,
  type StorageAccessCapability,
  type StorageAccessDecision,
  type StorageAccessOperation,
} from "./access-grants";
export {
  getStorageAccessUsage,
  getStorageWriteCapacity,
  largestAllowedWrite,
  parseNullableBigIntInput,
  type StorageWriteCapacity,
} from "./access-quota";
export { pathMatchesGrant } from "./quota-policy";

type StorageWriteAccess = StorageAccessDecision & ((StorageMutationGuard & { allowed: true }) | { allowed: false });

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

/**
 * Quota semantics: a grant's quotaBytes bounds live and recycled file bytes under its
 * pathPrefix on that node, whoever wrote them — users with grants on the same
 * directory share what is stored there, each measured against their own
 * grant. writeBytes is the full size of the file being written; overwriting
 * an existing file is charged only the difference.
 */
export async function assertStorageAccess(
  input: StorageAccessInput,
  db: Pick<Prisma.TransactionClient, "storageNode" | "userStorageAccess"> = prisma,
): Promise<StorageAccessDecision> {
  const access = await resolveStorageGrants(input, db);
  if (!access.allowed) return access;

  const lock = input.quotaLock;
  const approval = {
    allowed: true,
    ...(lock && { signal: lock.signal, assertHeld: lock.assertHeld }),
    ...(lock && input.measureMove && { verifyMove: async () => lock.assertHeld() }),
  };
  if (!access.scope) return approval;
  return evaluateStorageQuota(input, access.scope, approval);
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
): Promise<StorageWriteAccess> {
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
      if (decision.allowed) {
        lock.assertHeld();
        return { ...decision, allowed: true, signal: lock.signal, assertHeld: lock.assertHeld, releaseQuotaGuard: lock.release };
      }
      await lock.release();
      return { ...decision, allowed: false };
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
