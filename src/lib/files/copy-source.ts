/**
 * The read side of a copy: the source entry and everything inside it, listed
 * per driver and authorized before anything is queued.
 */
import { readdir } from "node:fs/promises";
import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createRemoteStorageClient } from "@/lib/storage/agent-file-client";
import {
  assertStorageAccess,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
} from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { storageDirectoryListing } from "@/lib/storage/drivers/capabilities";
import type { StorageFileNode } from "@/lib/storage/file-content";
import { resolveManagedLocalEntryPath } from "@/lib/storage/fs-backend";
import { pathStartsWith } from "@/lib/storage/path-filter";
import { normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import { resolveStorageRemotePath } from "@/lib/storage/remote-containment";
import { listRemoteDirectory } from "@/lib/ssh/client";
import type { CopyContext, CopyItem } from "./copy-items";

async function listChildren(
  node: StorageFileNode,
  relativePath: string,
): Promise<CopyItem[]> {
  const listing = storageDirectoryListing(node.driver);
  if (listing === "filesystem") {
    const resolved = await resolveManagedLocalEntryPath({
      basePath: node.basePath,
      relativePath,
    });
    const entries = await readdir(resolved.absolutePath, {
      withFileTypes: true,
      encoding: "buffer",
    });
    return entries.map((entry) => {
      const name = entry.name.toString("utf8");
      if (!Buffer.from(name, "utf8").equals(entry.name))
        throw new Error(apiCopy("apiCopy.files.op.invalid"));
      if (!entry.isDirectory() && !entry.isFile())
        throw new Error(
          apiCopy("apiCopy.files.op.special", { v0: name }),
        );
      return {
        path: `${relativePath}/${name}`,
        directory: entry.isDirectory(),
      };
    });
  }
  if (listing === "remote-client")
    return (await createRemoteStorageClient(node).list(relativePath)).map((entry) => ({
      path: entry.relativePath,
      directory: entry.isDirectory,
    }));
  if (listing === "sftp") {
    const { remotePath, credentials } = await resolveStorageRemotePath(node, relativePath);
    const entries = await listRemoteDirectory({
      ...credentials,
      remotePath,
      maxEntries: 10000,
      requireComplete: true,
    });
    return entries.map((entry) => {
      if (!["file", "directory"].includes(entry.type))
        throw new Error(
          apiCopy("apiCopy.files.op.special", { v0: entry.name }),
        );
      return {
        path: `${relativePath}/${entry.name}`,
        directory: entry.type === "directory",
      };
    });
  }
  throw new Error(apiCopy("apiCopy.files.op.driver"));
}

async function ensureAccess(context: CopyContext, relativePath: string, operation: "read" | "write") {
  const access = await assertStorageAccess({
    session: context.session,
    storageNodeId: context.node.id,
    relativePath,
    operation,
  });
  if (!access.allowed)
    throw new Error(storageAccessDeniedCopy(access.reason));
}

/**
 * Batched pre-flight: ONE capabilities lookup covers a whole set of paths
 * instead of one assertStorageAccess round-trip (node lookup + paged
 * grants) per path. Quota-bearing writes still go through
 * assertStorageAccess individually — capability checks cannot serialize
 * quota against concurrent writers.
 */
export async function ensureAccessBatched(context: CopyContext, targets: Array<{ path: string; operation: "read" | "write" }>) {
  if (targets.length === 0) return;
  const capabilities = await getStorageAccessCapabilities({
    session: context.session,
    targets: targets.map((target) => ({
      storageNodeId: context.node.id,
      relativePath: target.path,
    })),
  });
  for (const target of targets) {
    const key = getStorageAccessCapabilityKey({
      storageNodeId: context.node.id,
      relativePath: target.path,
    });
    const capability = key ? capabilities.get(key) : undefined;
    const allowed =
      target.operation === "read"
        ? capability?.canRead
        : capability?.canWrite;
    if (!allowed) throw new Error(storageAccessDeniedCopy());
  }
}

/** The source and everything inside it that is not in the recycle bin, each readable by the caller. */
export async function collectCopyItems(context: CopyContext, rootIsDirectory: boolean): Promise<CopyItem[]> {
  const { node, sourcePath, caseInsensitive, keyOf } = context;
  await ensureAccess(context, sourcePath, "read");
  await assertNotRecycled(node.id, sourcePath);
  const items: CopyItem[] = [
    { path: sourcePath, directory: rootIsDirectory },
  ];
  const deleted = await prisma.fileEntry.findMany({
    where: {
      storageNodeId: node.id,
      isDeleted: true,
      relativePath: pathStartsWith(`${sourcePath}/`, caseInsensitive),
    },
    select: { relativePath: true },
    take: 10001,
  });
  if (deleted.length > 10000)
    throw new Error(apiCopy("apiCopy.files.op.entries"));
  const deletedPaths = new Set(deleted.map((item) => keyOf(item.relativePath)));
  const seen = new Set([sourcePath]);
  for (let index = 0; index < items.length; index++) {
    context.signal?.throwIfAborted();
    const current = items[index]!;
    if (!current.directory) continue;
    if (current.path.split("/").length - sourcePath.split("/").length >= 64)
      throw new Error(apiCopy("apiCopy.files.op.depth"));
    // `current` entered `items` only after its own read access was verified
    // (the source root is checked above), so listing it is authorized.
    const accepted: CopyItem[] = [];
    for (const child of await listChildren(node, current.path)) {
      const normalized = normalizeStorageRelativePath(child.path);
      if (
        !normalized.ok || normalized.path !== child.path ||
        !child.path.startsWith(`${current.path}/`) ||
        child.path.slice(current.path.length + 1).includes("/")
      )
        throw new Error(apiCopy("apiCopy.files.op.invalid"));
      // Deleted directories are excluded before traversal, so descendants
      // never enter the queue and only exact membership is needed here.
      if (deletedPaths.has(keyOf(child.path))) continue;
      if (seen.has(child.path))
        throw new Error(apiCopy("apiCopy.files.op.repeated"));
      seen.add(child.path);
      accepted.push(child);
    }
    // ONE capabilities lookup authorizes every child discovered in this
    // directory before any of them is listed or queued.
    await ensureAccessBatched(context,
      accepted.map((child) => ({
        path: child.path,
        operation: "read" as const,
      })),
    );
    items.push(...accepted);
    if (items.length > 10000)
      throw new Error(apiCopy("apiCopy.files.op.entries"));
  }
  return items;
}

