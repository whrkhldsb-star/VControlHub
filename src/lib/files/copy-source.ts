/**
 * The read side of a copy: the source entry and everything inside it, listed
 * per driver and authorized before anything is queued.
 */
import type { Hash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import {
  assertNotRecycled,
  assertStorageAccess,
  copyVersion,
  createRemoteStorageClient,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  MAX_STORAGE_PATH_BYTES,
  normalizeStorageRelativePath,
  pathStartsWith,
  resolveManagedLocalEntryPath,
  resolveStorageRemotePath,
  statBackingObject,
  storageAccessDeniedCopy,
  type StorageFileNode,
} from "@/lib/storage";
import { isStorageStagingPath } from "@/lib/storage/staging-paths";
import { storageDirectoryListing } from "@/lib/storage/client";
import { listRemoteDirectory } from "@/lib/ssh/client";
import type { CopyContext, CopyItem } from "./copy-items";

type IndexedSource = { id: string; relativePath: string; entryType: string; updatedAt: Date };

/** Only recycle the exact tree that was copied. Every physical member needs an index row for purge. */
export async function captureMoveSource(context: CopyContext, items: CopyItem[], transfer?: {
  binding: Hash;
  verifyUnversioned: (path: string) => Promise<void>;
}) {
  const { node, sourcePath, caseInsensitive, keyOf, signal } = context;
  const directory = items[0]!.directory;
  const changed = () => new Error(apiCopy("apiCopy.files.op.changed"));
  const indexed = await prisma.fileEntry.findMany({
    where: {
      storageNodeId: node.id, isDeleted: false,
      OR: [
        { relativePath: sourcePath },
        ...(directory ? [{ relativePath: pathStartsWith(sourcePath + "/", caseInsensitive) }] : []),
      ],
    },
    select: { id: true, relativePath: true, entryType: true, updatedAt: true },
    take: 10001,
  });
  const originals = new Map(indexed.map(row => [row.id, row]));
  if (indexed.length !== items.length || new Set(indexed.map(row => keyOf(row.relativePath))).size !== items.length) {
    throw changed();
  }
  const physical = new Map<string, { directory: boolean; version: string }>();
  async function version(item: CopyItem, verifying = false) {
    const identity = await copyVersion(node, item.path);
    if (identity) return identity;
    // SFTP and WebDAV without an ETag expose only weak metadata.
    const stat = await statBackingObject({ storageNode: node, relativePath: item.path });
    if (!stat || stat.isDirectory !== item.directory) throw changed();
    if (verifying && !item.directory) await transfer?.verifyUnversioned(item.path);
    return `${stat.size}:${stat.lastModifiedMs}`;
  }
  for (const item of items) {
    signal?.throwIfAborted();
    physical.set(keyOf(item.path), { directory: item.directory, version: await version(item) });
  }
  if (physical.size !== items.length || indexed.some(row =>
    physical.get(keyOf(row.relativePath))?.directory !== (row.entryType === "DIRECTORY")
  )) throw changed();

  // A takeover may enumerate the same tree in a different order.
  if (transfer) {
    for (const id of [...originals.keys()].sort()) {
      const row = originals.get(id)!;
      transfer.binding.update(JSON.stringify([id, row.relativePath, row.entryType, row.updatedAt, physical.get(keyOf(row.relativePath))!.version]));
    }
  }

  return async (members: IndexedSource[], versions: Map<string, string>) => {
    if (members.length !== originals.size) throw changed();
    const currentVersions = new Map<string, string | undefined>();
    for (const member of members) {
      const before = originals.get(member.id);
      if (!before || member.relativePath !== before.relativePath || member.entryType !== before.entryType ||
        member.updatedAt.getTime() !== before.updatedAt.getTime()) throw changed();
      currentVersions.set(keyOf(member.relativePath), versions.get(member.id));
    }
    const current = directory ? await collectCopyItems(context, true) : items;
    if (current.length !== physical.size) throw changed();
    for (const item of current) {
      signal?.throwIfAborted();
      const key = keyOf(item.path);
      const before = physical.get(key);
      if (!before || before.directory !== item.directory ||
        before.version !== (currentVersions.get(key) ?? await version(item, true))) throw changed();
    }
  };
}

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

/**
 * Access to where a copy goes covers everything below it (the storage DOMAIN, invariant 4): a path there can only be
 * refused for growing longer than the index holds, and that is refused before a byte is written.
 */
export function assertCopyFits(sourcePath: string, root: string, items: CopyItem[]) {
  const grows = Buffer.byteLength(root) - Buffer.byteLength(sourcePath);
  if (items.some(item => Buffer.byteLength(item.path) + grows > MAX_STORAGE_PATH_BYTES)) throw new ValidationError(t("backend.storagePath.tooLong"));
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
  const seen = new Set([keyOf(sourcePath)]);
  for (let index = 0; index < items.length; index++) {
    context.signal?.throwIfAborted();
    const current = items[index]!;
    if (!current.directory) continue;
    if (current.path.split("/").length - sourcePath.split("/").length >= 64)
      throw new Error(apiCopy("apiCopy.files.op.depth"));
    // Reading the source root, checked above, covers everything below it (the storage DOMAIN, invariant 4).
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
      const key = keyOf(child.path);
      // The platform's own bytes in progress, left behind by a crash: the file manager does not show them and the
      // index does not know them, so they are no part of what a person copies or moves.
      if (deletedPaths.has(key) || isStorageStagingPath(key)) continue;
      if (seen.has(key))
        throw new Error(apiCopy("apiCopy.files.op.repeated"));
      seen.add(key);
      accepted.push(child);
    }
    items.push(...accepted);
    if (items.length > 10000)
      throw new Error(apiCopy("apiCopy.files.op.entries"));
  }
  return items;
}

