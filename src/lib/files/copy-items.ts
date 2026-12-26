/** Write each copy under its operation lock, retaining the old bytes until the index commits. */
import path from "node:path";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import type { SessionPayload } from "@/lib/auth/session";
import type { Claim } from "@/lib/job/claim-context";
import { lockJobAttempt } from "@/lib/job/checkpoint";
import { apiCopy } from "@/lib/i18n/api-copy";
import {
  assertStorageAccess,
  createManagedFolder,
  FileOperationUncertainError,
  indexPublishedFile,
  lockStorageWriteAccess,
  pathEquals,
  releaseStaleRecycleHold,
  releaseStorageQuotaGuard,
  resolveManagedLocalEntryPath,
  snapshotFileVersionBeforeOverwrite,
  statBackingObject,
  storageAccessDeniedCopy,
  type storageFileNodeSelect,
} from "@/lib/storage";
import { copyWorkspace } from "./copy-workspace";
import type { LockedMove } from "./move-target";

export type ConflictPolicy = "skip" | "rename" | "overwrite";
export type CopyItem = { path: string; directory: boolean };

/** What every step of one copy reads: the request, the source and the node it stays on. */
export type CopyContext = {
  session: SessionPayload;
  claim?: Claim;
  moveLock?: LockedMove["lock"];
  policy: ConflictPolicy;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => Promise<void>;
  node: Prisma.StorageNodeGetPayload<{ select: typeof storageFileNodeSelect }>;
  /** Normalized path of the copied entry. */
  sourcePath: string;
  caseInsensitive: boolean;
  /** Path comparison key: case-folded on nodes whose paths ignore case. */
  keyOf: (p: string) => string;
  /** A worker that takes the copy over goes on in folders its predecessor made and ended before indexing. */
  adoptFolders?: boolean;
};

/** The destination side of a copy, under the lock: its root and how a path's existence is probed. */
export type CopyDestination = {
  root: string;
  local: boolean;
  physicalExists: (relativePath: string) => Promise<boolean>;
};

export type Occupant = { id: string; relativePath: string; entryType: string; isDeleted: boolean };

/** Writes one file of the copy at `destination`; `occupant` and `physical` say what already holds that name. */
export type CopyFileWriter = (
  context: CopyContext, destinationRoot: CopyDestination, item: CopyItem, destination: string,
  occupant: Occupant | undefined, physical: boolean,
) => Promise<void>;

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
    // compat(remove by 2027-06-30): an index written before 2026-11-23 can hold case-variant duplicates of one path
    // on a case-insensitive node. Of such a pair keep the recycle-bin tombstone.
    if (!prev || (!prev.isDeleted && row.isDeleted)) occupantsByPath.set(key, row);
  }
  return occupantsByPath;
}

// A scan can lag the backing store. An unindexed collection must never enter
// the single-file backup path, where a WebDAV DELETE would remove its children.
export async function assertOverwriteType(context: CopyContext, destination: string, directory: boolean) {
  const actual = await statBackingObject({ storageNode: context.node, relativePath: destination });
  if (!actual) throw new Error(apiCopy("apiCopy.files.op.changed"));
  if (actual.isDirectory !== directory) throw new Error(apiCopy("apiCopy.files.op.type", { v0: destination }));
}

export async function indexCopy(context: CopyContext, write: (tx: Prisma.TransactionClient) => Promise<unknown>, file?: Pick<FileWrite, "commitPending">) {
  await prisma.$transaction(async tx => {
    if (context.claim) await lockJobAttempt(tx, context.claim);
    context.signal?.throwIfAborted();
    await write(tx);
    context.signal?.throwIfAborted();
    if (file) file.commitPending = true;
  });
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
    if (!physical && context.claim) await lockJobAttempt(prisma, context.claim);
    context.signal?.throwIfAborted();
    if (!physical) {
      creationAttempted = true;
      folder = await createManagedFolder({
        storageNode: node,
        relativePath: destination,
      });
      if (local) await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath: destination });
    } else {
      if ((!occupant && !context.adoptFolders) || context.policy !== "overwrite") throw new Error(apiCopy("apiCopy.files.op.exists", { v0: destination }));
      await assertOverwriteType(context, destination, true);
    }
    const indexedDirPath = occupant?.relativePath ?? destination;
    context.signal?.throwIfAborted();
    await indexCopy(context, tx => tx.fileEntry.upsert({
      where: { storageNodeId_relativePath: { storageNodeId: node.id, relativePath: indexedDirPath } },
      create: {
        storageNodeId: node.id,
        relativePath: indexedDirPath,
        name: path.posix.basename(indexedDirPath),
        entryType: "DIRECTORY",
        mimeType: "inode/directory",
      },
      update: {},
    }));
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
  assertHeld: () => void;
  backupAttempted: boolean;
  backedUp: boolean;
  promoted: boolean;
  commitPending: boolean;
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
  write.assertHeld();
  const result = await workspace.stage(item.path);
  write.assertHeld();
  const afterCopy = await statBackingObject({ storageNode: node, relativePath: item.path });
  if (
    result.size !== sourceStat.size ||
    !afterCopy ||
    afterCopy.size !== sourceStat.size ||
    afterCopy.lastModifiedMs !== sourceStat.lastModifiedMs
  )
    throw new Error(apiCopy("apiCopy.files.op.changed"));
  write.assertHeld();
  if (physical) await assertOverwriteType(context, destination, false);
  if (occupant && physical)
    await snapshotFileVersionBeforeOverwrite({
      fileEntryId: occupant.id,
      userId: context.session.userId,
      reason: "UPLOAD",
      assertHeld: write.assertHeld,
    });
  if (context.claim) await lockJobAttempt(prisma, context.claim);
  if (physical) {
    write.assertHeld();
    write.backupAttempted = true;
    await workspace.backup();
    // A confirmed MOVE must be undone even if the next probe cannot see it.
    write.backedUp = true;
    await workspace.verifyBackup?.();
  }
  write.assertHeld();
  write.remotePromotionAttempted = !destinationRoot.local;
  await workspace.promote();
  write.promoted = true;
  const sourceIndex = await prisma.fileEntry.findUnique({
    where: { storageNodeId_relativePath: { storageNodeId: node.id, relativePath: item.path } },
    select: { mimeType: true },
  });
  const indexedDestPath = occupant?.relativePath ?? destination;
  await indexCopy(context, async tx => {
    write.assertHeld();
    // The copy is not hashed: what the row said of the replaced bytes goes.
    await indexPublishedFile(tx, {
      storageNodeId: node.id, relativePath: indexedDestPath, size: result.size, mimeType: sourceIndex?.mimeType, content: "unhashed",
    });
    write.assertHeld();
  }, write);
}

/** Undo a failed file write; when that cannot be done safely the outcome is uncertain. */
async function recoverFailedFileWrite(context: CopyContext, destination: string, write: FileWrite, error: unknown) {
  const { node } = context;
  const { workspace } = write;
  try {
    // A lost COMMIT reply can leave a live index row. Preserve both versions for reconciliation.
    if (write.commitPending) throw error;
    if (write.remotePromotionAttempted && !write.promoted) {
      const published = await statBackingObject({ storageNode: node, relativePath: destination });
      if (published) throw new Error(apiCopy("apiCopy.files.op.changed"));
    }
    if (write.promoted) await workspace.rollback();
    // A remote rename may commit before its response is lost. Probe the
    // unique backup path before deciding the old bytes never moved.
    if (write.backupAttempted) {
      const saved = write.backedUp || await workspace.hasBackup();
      const occupied = await statBackingObject({ storageNode: node, relativePath: destination });
      if (!saved) {
        if (!occupied) throw new Error(apiCopy("apiCopy.files.op.changed"));
        return;
      }
      if (occupied) throw new Error(apiCopy("apiCopy.files.op.exists", { v0: destination }));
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

/** A move already holds the destination subtree and any required quota lock on its own session. */
export async function acquireCopyWrite(request: Parameters<typeof lockStorageWriteAccess>[0], moveLock?: CopyContext["moveLock"]) {
  if (!moveLock) return lockStorageWriteAccess(request);
  return {
    ...await assertStorageAccess({ ...request, quotaLock: moveLock }),
    signal: moveLock.signal, assertHeld: moveLock.assertHeld,
  };
}

const copyFileItem: CopyFileWriter = async (context, destinationRoot, item, destination, occupant, physical) => {
  const { node } = context;
  if ((occupant || physical) && context.policy !== "overwrite") {
    throw new Error(apiCopy("apiCopy.files.op.exists", { v0: destination }));
  }
  const sourceStat = await statBackingObject({ storageNode: node, relativePath: item.path });
  if (!sourceStat) throw new Error(apiCopy("apiCopy.files.op.sourceMissing", { v0: item.path }));
  const access = await acquireCopyWrite({
    session: context.session, storageNodeId: node.id, relativePath: destination,
    operation: "write", writeBytes: sourceStat.size,
  }, context.moveLock);
  if (!access.allowed)
    throw new Error(storageAccessDeniedCopy(access.reason));
  const signal = context.signal ? AbortSignal.any([context.signal, access.signal]) : access.signal;
  const write: FileWrite = {
    workspace: copyWorkspace(node, destination, signal),
    assertHeld() {
      access.assertHeld();
      signal.throwIfAborted();
    },
    backupAttempted: false,
    backedUp: false,
    promoted: false,
    commitPending: false,
    remotePromotionAttempted: false,
  };
  try {
    await stageAndPromoteFile(context, destinationRoot, item, destination, sourceStat, write);
  } catch (error) {
    await recoverFailedFileWrite(context, destination, write, error);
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
};

/**
 * Copy every item under the chosen root; `progress.copied` counts what is already written. `context.node` is the
 * node written to. A copy to another node passes its own `writeFile`, which reads each file from the source node.
 */
export async function copyItems(
  context: CopyContext,
  destinationRoot: CopyDestination,
  items: CopyItem[],
  progress: { copied: number },
  writeFile: CopyFileWriter = copyFileItem,
) {
  const { node, sourcePath, caseInsensitive, keyOf } = context;
  const { root } = destinationRoot;
  const destinations = items.map((item) => root + item.path.slice(sourcePath.length));
  // Two distinct names on the source may refer to a single file on the destination.
  if (caseInsensitive && new Set(destinations.map(keyOf)).size !== destinations.length) {
    throw new ValidationError(apiCopy("apiCopy.files.op.repeated"));
  }
  const occupantsByPath = await prefetchOccupants(context, destinations);
  for (const [index, item] of items.entries()) {
    context.signal?.throwIfAborted();
    const destination = destinations[index]!;
    let occupant = occupantsByPath.get(keyOf(destination));
    // The same for a stale row on something inside the copied folder.
    if (occupant?.isDeleted && await releaseStaleRecycleHold(node.id, destination, caseInsensitive, context.moveLock?.assertHeld)) {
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
    else await writeFile(context, destinationRoot, item, destination, occupant, physical);
    progress.copied++;
    await context.onProgress?.(progress.copied, items.length);
  }
}
