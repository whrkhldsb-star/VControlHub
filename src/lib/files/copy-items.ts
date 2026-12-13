/**
 * Writing a copy, item by item, once `copyFileEntry` (./copy-operation) has
 * listed the source, chosen the destination root and taken the locks: folders
 * are created and indexed, files staged next to their destination, the old
 * bytes backed up, the copy promoted, and every failure either rolled back or
 * reported as uncertain.
 */
import path from "node:path";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { apiCopy } from "@/lib/i18n/api-copy";
import { releaseStaleRecycleHold } from "@/lib/storage/archive-access";
import { lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import type { storageFileNodeSelect } from "@/lib/storage/file-content";
import { snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import { createManagedFolder, resolveManagedLocalEntryPath, statBackingObject } from "@/lib/storage/fs-backend";
import { FileOperationUncertainError } from "@/lib/storage/operation-result";
import { pathEquals } from "@/lib/storage/path-filter";
import { copyWorkspace } from "./copy-workspace";

export type ConflictPolicy = "skip" | "rename" | "overwrite";
export type CopyItem = { path: string; directory: boolean };

/** What every step of one copy reads: the request, the source and the node it stays on. */
export type CopyContext = {
  session: SessionPayload;
  policy: ConflictPolicy;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => Promise<void>;
  node: Prisma.StorageNodeGetPayload<{ select: typeof storageFileNodeSelect }>;
  /** Normalized path of the copied entry. */
  sourcePath: string;
  caseInsensitive: boolean;
  /** Path comparison key: case-folded on nodes whose paths ignore case. */
  keyOf: (p: string) => string;
};

/** The destination side of a copy, under the lock: its root and how a path's existence is probed. */
export type CopyDestination = {
  root: string;
  local: boolean;
  physicalExists: (relativePath: string) => Promise<boolean>;
};

type Occupant = { id: string; relativePath: string; entryType: string; isDeleted: boolean };

const OCCUPANT_SELECT = { id: true, relativePath: true, entryType: true, isDeleted: true } as const;

/** Prefetch every indexed occupant in one paged query instead of one findUnique per destination. */
async function prefetchOccupants(context: CopyContext, destinations: string[]): Promise<Map<string, Occupant>> {
  const { node, caseInsensitive, keyOf } = context;
  const occupantRows: Occupant[] = [];
  for (let offset = 0; offset < destinations.length; offset += 500) {
    const page = await prisma.fileEntry.findMany({
      where: {
        storageNodeId: node.id,
        relativePath: {
          in: destinations.slice(offset, offset + 500),
          ...(caseInsensitive ? { mode: "insensitive" as const } : {}),
        },
      },
      select: OCCUPANT_SELECT,
    });
    occupantRows.push(...page);
  }
  const occupantsByPath = new Map<string, Occupant>();
  for (const row of occupantRows) {
    const key = keyOf(row.relativePath);
    const prev = occupantsByPath.get(key);
    // Preserve recycle-bin tombstones on legacy case-variant collisions.
    if (!prev || (!prev.isDeleted && row.isDeleted)) occupantsByPath.set(key, row);
  }
  return occupantsByPath;
}

async function copyDirectoryItem(
  context: CopyContext,
  destinationRoot: CopyDestination,
  destination: string,
  occupant: Occupant | undefined,
  physical: boolean,
) {
  const { node, caseInsensitive } = context;
  const { local } = destinationRoot;
  let creationAttempted = false;
  let folder: Awaited<ReturnType<typeof createManagedFolder>> | undefined;
  try {
    if (!physical) {
      creationAttempted = true;
      folder = await createManagedFolder({
        storageNode: node,
        relativePath: destination,
      });
      if (local) await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath: destination });
    } else if (!occupant || context.policy !== "overwrite")
      throw new Error(
        apiCopy("apiCopy.files.op.exists", { v0: destination }),
      );
    const indexedDirPath = occupant?.relativePath ?? destination;
    await prisma.fileEntry.upsert({
      where: {
        storageNodeId_relativePath: {
          storageNodeId: node.id,
          relativePath: indexedDirPath,
        },
      },
      create: {
        storageNodeId: node.id,
        relativePath: indexedDirPath,
        name: path.posix.basename(indexedDirPath),
        entryType: "DIRECTORY",
        mimeType: "inode/directory",
      },
      update: {},
    });
  } catch (error) {
    if (creationAttempted && !local) {
      // Remote mkdir/DB responses may be lost after commit. Never use a
      // recursive delete to compensate a directory that could have changed.
      throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.directoryUnconfirmed", { v0: destination, v1: String(error) }));
    }
    if (folder?.created) {
      try {
        const indexed = caseInsensitive
          ? await prisma.fileEntry.findFirst({
              where: { storageNodeId: node.id, relativePath: pathEquals(destination, true) },
              select: { id: true },
            })
          : await prisma.fileEntry.findUnique({
              where: { storageNodeId_relativePath: { storageNodeId: node.id, relativePath: destination } },
              select: { id: true },
            });
        if (indexed || !folder.removeIfEmpty) throw new Error(apiCopy("apiCopy.files.op.changed"));
        // Recheck containment before the driver's identity-checked, nonrecursive removal.
        await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath: destination });
        await folder.removeIfEmpty();
      } catch (recoveryError) {
        throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.directoryUnconfirmed", { v0: destination, v1: String(recoveryError) }));
      }
    }
    throw error;
  }
}

type FileWrite = {
  workspace: ReturnType<typeof copyWorkspace>;
  backupAttempted: boolean;
  backedUp: boolean;
  promoted: boolean;
  remotePromotionAttempted: boolean;
};

/** Stage the source next to the destination, back up what it replaces, promote it and index it. */
async function stageAndPromoteFile(
  context: CopyContext,
  destinationRoot: CopyDestination,
  item: CopyItem,
  destination: string,
  sourceStat: NonNullable<Awaited<ReturnType<typeof statBackingObject>>>,
  write: FileWrite,
) {
  const { node, caseInsensitive } = context;
  const { workspace } = write;
  const occupant = (caseInsensitive
    ? await prisma.fileEntry.findFirst({
        where: { storageNodeId: node.id, relativePath: pathEquals(destination, true) },
        select: OCCUPANT_SELECT,
        orderBy: [{ isDeleted: "desc" }],
      })
    : await prisma.fileEntry.findUnique({
        where: { storageNodeId_relativePath: { storageNodeId: node.id, relativePath: destination } },
        select: OCCUPANT_SELECT,
      })) ?? undefined;
  const physical = await destinationRoot.physicalExists(destination);
  if (occupant?.isDeleted) throw new Error(apiCopy("apiCopy.files.op.trashPath", { v0: destination }));
  if (occupant?.entryType === "DIRECTORY") throw new Error(apiCopy("apiCopy.files.op.type", { v0: destination }));
  if ((occupant || physical) && context.policy !== "overwrite") throw new Error(apiCopy("apiCopy.files.op.exists", { v0: destination }));
  const result = await workspace.stage(item.path);
  const afterCopy = await statBackingObject({
    storageNode: node,
    relativePath: item.path,
  });
  if (
    result.size !== sourceStat.size ||
    !afterCopy ||
    afterCopy.size !== sourceStat.size ||
    afterCopy.lastModifiedMs !== sourceStat.lastModifiedMs
  )
    throw new Error(apiCopy("apiCopy.files.op.changed"));
  context.signal?.throwIfAborted();
  if (occupant && physical)
    await snapshotFileVersionBeforeOverwrite({
      fileEntryId: occupant.id,
      userId: context.session.userId,
      reason: "UPLOAD",
    });
  if (physical) {
    write.backupAttempted = true;
    await workspace.backup();
    write.backedUp = true;
  }
  write.remotePromotionAttempted = !destinationRoot.local;
  await workspace.promote();
  write.promoted = true;
  const sourceIndex = await prisma.fileEntry.findUnique({
    where: {
      storageNodeId_relativePath: {
        storageNodeId: node.id,
        relativePath: item.path,
      },
    },
    select: { mimeType: true },
  });
  const indexedDestPath = occupant?.relativePath ?? destination;
  await prisma.fileEntry.upsert({
    where: {
      storageNodeId_relativePath: {
        storageNodeId: node.id,
        relativePath: indexedDestPath,
      },
    },
    create: {
      storageNodeId: node.id,
      relativePath: indexedDestPath,
      name: path.posix.basename(indexedDestPath),
      entryType: "FILE",
      size: BigInt(result.size),
      mimeType: sourceIndex?.mimeType,
    },
    update: {
      size: BigInt(result.size),
      mimeType: sourceIndex?.mimeType,
      checksumSha256: null,
    },
  });
}

/** Undo a failed file write; when that cannot be done safely the outcome is uncertain. */
async function recoverFailedFileWrite(context: CopyContext, destination: string, write: FileWrite) {
  const { node } = context;
  const { workspace } = write;
  try {
    if (
      write.remotePromotionAttempted &&
      !write.promoted &&
      (await statBackingObject({
        storageNode: node,
        relativePath: destination,
      }))
    )
      throw new Error(apiCopy("apiCopy.files.op.changed"));
    if (write.promoted) await workspace.rollback();
    // A remote rename may commit before its response is lost. Probe the
    // unique backup path before deciding the old bytes never moved.
    if (
      write.backedUp ||
      (write.backupAttempted && await workspace.hasBackup())
    ) {
      if (
        await statBackingObject({
          storageNode: node,
          relativePath: destination,
        })
      )
        throw new Error(
          apiCopy("apiCopy.files.op.exists", { v0: destination }),
        );
      await workspace.restore();
    }
  } catch (recoveryError) {
    throw new FileOperationUncertainError(
      apiCopy("apiCopy.files.op.recovery", {
        v0: workspace.reference,
        v1: destination,
        v2: String(recoveryError),
      }),
    );
  }
}

async function copyFileItem(
  context: CopyContext,
  destinationRoot: CopyDestination,
  item: CopyItem,
  destination: string,
  occupant: Occupant | undefined,
  physical: boolean,
) {
  const { node } = context;
  if ((occupant || physical) && context.policy !== "overwrite")
    throw new Error(
      apiCopy("apiCopy.files.op.exists", { v0: destination }),
    );
  const sourceStat = await statBackingObject({
    storageNode: node,
    relativePath: item.path,
  });
  if (!sourceStat)
    throw new Error(
      apiCopy("apiCopy.files.op.sourceMissing", { v0: item.path }),
    );
  const access = await lockStorageWriteAccess({
    session: context.session,
    storageNodeId: node.id,
    relativePath: destination,
    operation: "write",
    writeBytes: sourceStat.size,
  });
  if (!access.allowed)
    throw new Error(storageAccessDeniedCopy(access.reason));
  const write: FileWrite = {
    workspace: copyWorkspace(node, destination),
    backupAttempted: false,
    backedUp: false,
    promoted: false,
    remotePromotionAttempted: false,
  };
  try {
    await stageAndPromoteFile(context, destinationRoot, item, destination, sourceStat, write);
  } catch (error) {
    await recoverFailedFileWrite(context, destination, write);
    throw error;
  } finally {
    await releaseStorageQuotaGuard(access);
    await write.workspace.dropStage().catch(() => undefined);
  }
  if (write.backedUp)
    await write.workspace.dropBackup().catch((error) => {
      throw new FileOperationUncertainError(
        apiCopy("apiCopy.files.op.recovery", {
          v0: write.workspace.reference,
          v1: destination,
          v2: String(error),
        }),
      );
    });
}

/** Copy every item under the chosen root; `progress.copied` counts what is already written. */
export async function copyItems(
  context: CopyContext,
  destinationRoot: CopyDestination,
  items: CopyItem[],
  progress: { copied: number },
) {
  const { node, sourcePath, caseInsensitive, keyOf } = context;
  const { root } = destinationRoot;
  const destinations = items.map((item) => root + item.path.slice(sourcePath.length));
  const occupantsByPath = await prefetchOccupants(context, destinations);
  for (const item of items) {
    context.signal?.throwIfAborted();
    const destination = root + item.path.slice(sourcePath.length);
    let occupant = occupantsByPath.get(keyOf(destination));
    // The same for a stale row on something inside the copied folder.
    if (occupant?.isDeleted && await releaseStaleRecycleHold(node.id, destination, caseInsensitive)) {
      occupant = await prisma.fileEntry.findFirst({
        where: { storageNodeId: node.id, relativePath: pathEquals(destination, caseInsensitive) },
        select: OCCUPANT_SELECT,
        orderBy: [{ isDeleted: "desc" }],
      }) ?? undefined;
    }
    if (occupant?.isDeleted)
      throw new Error(
        apiCopy("apiCopy.files.op.trashPath", { v0: destination }),
      );
    if (occupant && (occupant.entryType === "DIRECTORY") !== item.directory)
      throw new Error(apiCopy("apiCopy.files.op.type", { v0: destination }));
    const physical = await destinationRoot.physicalExists(destination);
    if (item.directory) await copyDirectoryItem(context, destinationRoot, destination, occupant, physical);
    else await copyFileItem(context, destinationRoot, item, destination, occupant, physical);
    progress.copied++;
    await context.onProgress?.(progress.copied, items.length);
  }
}
