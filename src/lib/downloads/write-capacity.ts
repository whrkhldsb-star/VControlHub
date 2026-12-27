import type { Prisma } from "@prisma/client";
import {
  isCaseInsensitiveStorageNode,
  normalizeStorageTargetDirectory,
  pathEquals,
  pathStartsWith,
  quotaGrantPolicy,
  type StorageWriteCapacity,
  type getStorageWriteCapacity,
} from "@/lib/storage";
import { prisma } from "@/lib/db";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";

function minimum(a: bigint | null, b: bigint | null) {
  return a === null ? b : b === null || a < b ? a : b;
}

/** Admission and staging use every enclosing writable grant, each measured under its own prefix. */
export async function downloadWriteCapacity(input: Parameters<typeof getStorageWriteCapacity>[0], fileName: string | null,
  db: Pick<Prisma.TransactionClient, "userStorageAccess" | "fileEntry" | "storageNode"> = prisma): Promise<StorageWriteCapacity & { denied?: boolean; replacing?: boolean }> {
  const directory = input.relativePath === "." ? "" : input.relativePath;
  const target = [directory, fileName].filter(Boolean).join("/");
  const unlimited = { maxFileBytes: null, remainingBytes: null };
  const denied = { denied: true, maxFileBytes: BigInt(0), remainingBytes: BigInt(0) };
  const bypass = isGlobalTeamManager(input.session) || sessionHasPermission(input.session, "storage:manage-node");
  const grants = bypass ? [] : await db.userStorageAccess.findMany({
    where: { storageNodeId: input.storageNodeId, userId: input.session.userId },
    select: { canWrite: true, pathPrefix: true, maxFileBytes: true, quotaBytes: true },
  });
  // Windows names are a subset of POSIX names. Portable, unmetered downloads need no node lookup.
  if (!grants.length && normalizeStorageTargetDirectory(target, true).ok) return unlimited;
  const node = await db.storageNode.findUnique({
    where: { id: input.storageNodeId },
    select: { driver: true, basePath: true, server: { select: { operatingSystem: true } } },
  });
  if (!node) return denied;
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const path = normalizeStorageTargetDirectory(target, caseInsensitive);
  if (!path.ok) return denied;
  if (!grants.length) return unlimited;
  const { matching, writable } = quotaGrantPolicy(grants, path.path, caseInsensitive);
  if (!writable) return denied;
  let maxFileBytes: bigint | null = null;
  let remainingBytes: bigint | null = null;
  const replaced = fileName && matching.some(grant => grant.quotaBytes !== null) ? await db.fileEntry.findFirst({
    where: {
      storageNodeId: input.storageNodeId,
      relativePath: pathEquals(path.path, caseInsensitive),
      entryType: "FILE",
      isDeleted: false,
    },
    select: { size: true },
  }) : null;
  for (const grant of matching) {
    maxFileBytes = minimum(maxFileBytes, grant.maxFileBytes);
    if (grant.quotaBytes === null) continue;
    const prefix = normalizeStorageTargetDirectory(grant.pathPrefix, caseInsensitive);
    if (!prefix.ok) continue;
    const exactPrefix = pathEquals(prefix.path, caseInsensitive);
    const usage = await db.fileEntry.aggregate({
      // Soft-deleted (recycle-bin) files still occupy disk space under the grant.
      where: { storageNodeId: input.storageNodeId, entryType: "FILE",
        ...(prefix.path && { OR: [{ relativePath: exactPrefix }, { relativePath: pathStartsWith(prefix.path + "/", caseInsensitive) }] }) },
      _sum: { size: true },
    });
    const available = grant.quotaBytes - (usage._sum.size ?? BigInt(0)) + (replaced?.size ?? BigInt(0));
    remainingBytes = minimum(remainingBytes, available > BigInt(0) ? available : BigInt(0));
  }
  return { maxFileBytes, remainingBytes, ...(replaced ? { replacing: true } : {}) };
}
