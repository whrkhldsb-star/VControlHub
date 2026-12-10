import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { pathEquals, pathStartsWith } from "@/lib/storage/path-filter";
import { apiCopy } from "@/lib/i18n/api-copy";
import { assertNotRecycled, releaseStaleRecycleHold } from "@/lib/storage/archive-access";
import { copyWorkspace } from "./copy-workspace";
import { readdir, lstat, rmdir } from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/db";
import { teamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import {
  assertStorageAccess,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  lockStorageWriteAccess,
  releaseStorageQuotaGuard,
} from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import {
  storageFileNodeSelect,
  type StorageFileNode,
} from "@/lib/storage/file-content";
import {
  createManagedFolder,
  resolveManagedLocalEntryPath,
  statBackingObject,
} from "@/lib/storage/fs-backend";
import { createRemoteStorageClient } from "@/lib/storage/agent-file-client";
import { resolveStorageRemotePath } from "@/lib/storage/remote-containment";
import { listRemoteDirectory } from "@/lib/ssh/client";
import {
  expandStorageBasePath,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
} from "@/lib/storage/path-utils";
import { snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import { lockStorageOperation } from "@/lib/storage/operation-lock";
import { FileOperationBusyError, FileOperationUncertainError } from "./operation-schema";

export type ConflictPolicy = "skip" | "rename" | "overwrite";
type CopyItem = { path: string; directory: boolean };

/**
 * Per-directory name index for LOCAL nodes: one `readdir` per distinct parent
 * directory answers "does this path exist?" for every candidate/destination
 * inside it, replacing one lstat (or one remote stat round-trip) per path —
 * the destination-probe loop alone could stat the same directory hundreds of
 * times. Listings are loaded lazily and cached; a path is only ever probed
 * before the copy creates that exact name, and names within one copy are
 * unique, so cache staleness cannot flip an answer.
 */
class LocalExistenceIndex {
  private readonly dirs = new Map<string, Promise<Set<string>>>();
  private readonly caseInsensitive: boolean;

  constructor(private readonly node: StorageFileNode) {
    this.caseInsensitive = isCaseInsensitiveStorageNode(node);
  }

  exists(relativePath: string): Promise<boolean> {
    const dir = path.posix.dirname(relativePath);
    const dirKey = this.caseInsensitive ? dir.toLowerCase() : dir;
    let names = this.dirs.get(dirKey);
    if (!names) {
      names = this.loadDir(dir);
      this.dirs.set(dirKey, names);
    }
    const base = path.posix.basename(relativePath);
    const lookup = this.caseInsensitive ? base.toLowerCase() : base;
    return names.then((set) => set.has(lookup));
  }

  private async loadDir(relativeDir: string): Promise<Set<string>> {
    // The storage root is the parent of a top-level name ("." or ""), and it is not a "relative path" to the
    // containment check: asking it to resolve "." failed every copy to the top level of a LOCAL node.
    const isRoot = relativeDir === "." || relativeDir === "";
    const resolved = isRoot
      ? { absolutePath: path.resolve(expandStorageBasePath(this.node.basePath)) }
      : await resolveManagedLocalEntryPath({
          basePath: this.node.basePath,
          relativePath: relativeDir,
        });
    try {
      const entries = await readdir(resolved.absolutePath);
      return new Set(this.caseInsensitive ? entries.map((e) => e.toLowerCase()) : entries);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return new Set();
      }
      throw error;
    }
  }
}

export function copyCandidateName(
  name: string,
  index: number,
  directory: boolean,
) {
  if (!index) return name;
  const ext = directory ? "" : path.posix.extname(name);
  return `${ext ? name.slice(0, -ext.length) : name} (${index})${ext}`;
}

async function listChildren(
  node: StorageFileNode,
  relativePath: string,
): Promise<CopyItem[]> {
  if (node.driver === "LOCAL") {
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
  if (node.driver === "WEBDAV" || node.driver === "AGENT")
    return (await createRemoteStorageClient(node).list(relativePath)).map((entry) => ({
      path: entry.relativePath,
      directory: entry.isDirectory,
    }));
  if (node.driver === "SFTP") {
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

export async function copyFileEntry(input: {
  session: SessionPayload;
  fileEntryId: string;
  targetDir: string;
  policy: ConflictPolicy;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => Promise<void>;
  /** How long to wait for another operation on the same paths (a queued job waits longer). */
  lockWaitMs?: number;
}) {
  const entry = await prisma.fileEntry.findFirst({
    where: {
      id: input.fileEntryId,
      isDeleted: false,
      storageNode: teamWhere(input.session),
    },
    include: { storageNode: { select: storageFileNodeSelect } },
  });
  if (!entry) throw new Error(apiCopy("apiCopy.files.op.missing"));
  const target = normalizeStorageTargetDirectory(input.targetDir);
  if (!target.ok) throw new Error(target.reason);
  const source = normalizeStorageRelativePath(entry.relativePath);
  if (!source.ok) throw new Error(source.reason);
  if (
    entry.entryType === "DIRECTORY" &&
    (target.path === source.path || target.path.startsWith(`${source.path}/`))
  )
    throw new Error(apiCopy("apiCopy.files.op.descendant"));
  const node = entry.storageNode;
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const candidatePath = (index: number) =>
    [target.path, copyCandidateName(entry.name, index, entry.entryType === "DIRECTORY")]
      .filter(Boolean)
      .join("/");
  /**
   * The name the copy will most likely get, found before anything is locked,
   * so that only the source and that one destination are locked instead of the
   * whole node (S3-P2-2). The choice is made again under the lock.
   */
  const probeRoot = async () => {
    if (input.policy !== "rename") return candidatePath(0);
    // The index alone: what is on the node but not listed is found under the lock, which then moves to that name.
    for (let index = 0; index < 1000; index++) {
      const candidate = candidatePath(index);
      const normalized = normalizeStorageRelativePath(candidate);
      if (!normalized.ok) throw new Error(normalized.reason);
      // The same lookups the choice under the lock makes: a name in the recycle bin is taken too.
      const indexed = caseInsensitive
        ? await prisma.fileEntry.findFirst({
            where: { storageNodeId: node.id, relativePath: pathEquals(candidate, true) },
            select: { id: true },
          })
        : await prisma.fileEntry.findUnique({
            where: { storageNodeId_relativePath: { storageNodeId: node.id, relativePath: candidate } },
            select: { id: true },
          });
      if (!indexed) return candidate;
    }
    throw new Error(apiCopy("apiCopy.files.op.names"));
  };
  const copyUnderLock = async (lockedRoot: string, release: () => Promise<void>) => {
  let copied = 0;
  try {
    const currentEntry = await prisma.fileEntry.findFirst({
      where: {
        id: entry.id,
        isDeleted: false,
        storageNode: teamWhere(input.session),
      },
      select: { relativePath: true, storageNodeId: true, entryType: true },
    });
    if (
      !currentEntry ||
      currentEntry.relativePath !== entry.relativePath ||
      currentEntry.storageNodeId !== entry.storageNodeId ||
      currentEntry.entryType !== entry.entryType
    )
      throw new Error(apiCopy("apiCopy.files.op.changed"));
    const ensureAccess = async (
      relativePath: string,
      operation: "read" | "write",
    ) => {
      const access = await assertStorageAccess({
        session: input.session,
        storageNodeId: node.id,
        relativePath,
        operation,
      });
      if (!access.allowed)
        throw new Error(storageAccessDeniedCopy(access.reason));
    };
    // Batched pre-flight: ONE capabilities lookup covers a whole set of paths
    // instead of one assertStorageAccess round-trip (node lookup + paged
    // grants) per path. Quota-bearing writes still go through
    // assertStorageAccess individually — capability checks cannot serialize
    // quota against concurrent writers.
    const ensureAccessBatched = async (
      targets: Array<{ path: string; operation: "read" | "write" }>,
    ) => {
      if (targets.length === 0) return;
      const capabilities = await getStorageAccessCapabilities({
        session: input.session,
        targets: targets.map((target) => ({
          storageNodeId: node.id,
          relativePath: target.path,
        })),
      });
      for (const target of targets) {
        const key = getStorageAccessCapabilityKey({
          storageNodeId: node.id,
          relativePath: target.path,
        });
        const capability = key ? capabilities.get(key) : undefined;
        const allowed =
          target.operation === "read"
            ? capability?.canRead
            : capability?.canWrite;
        if (!allowed) throw new Error(storageAccessDeniedCopy());
      }
    };
    await ensureAccess(source.path, "read");
    await assertNotRecycled(node.id, source.path);
    const items: CopyItem[] = [
      { path: source.path, directory: entry.entryType === "DIRECTORY" },
    ];
    const deleted = await prisma.fileEntry.findMany({
      where: {
        storageNodeId: node.id,
        isDeleted: true,
        relativePath: pathStartsWith(`${source.path}/`, caseInsensitive),
      },
      select: { relativePath: true },
      take: 10001,
    });
    if (deleted.length > 10000)
      throw new Error(apiCopy("apiCopy.files.op.entries"));
    const deletedPaths = new Set(deleted.map((item) => keyOf(item.relativePath)));
    const seen = new Set([source.path]);
    for (let index = 0; index < items.length; index++) {
      input.signal?.throwIfAborted();
      const current = items[index]!;
      if (!current.directory) continue;
      if (current.path.split("/").length - source.path.split("/").length >= 64)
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
      await ensureAccessBatched(
        accepted.map((child) => ({
          path: child.path,
          operation: "read" as const,
        })),
      );
      items.push(...accepted);
      if (items.length > 10000)
        throw new Error(apiCopy("apiCopy.files.op.entries"));
    }
    // Existence probing for candidate/destination paths. On LOCAL one readdir
    // per distinct parent directory replaces one stat per path; remote
    // drivers keep the per-path stat (each is a round-trip on a pooled
    // connection).
    const localExistence = node.driver === "LOCAL"
      ? new LocalExistenceIndex(node)
      : null;
    const physicalExists = (relativePath: string): Promise<boolean> =>
      localExistence
        ? localExistence.exists(relativePath)
        : statBackingObject({ storageNode: node, relativePath }).then(
            (stat) => stat !== null,
          );
    let root = "";
    for (let index = 0; index < 1000; index++) {
      root = candidatePath(index);
      const normalized = normalizeStorageRelativePath(root);
      if (!normalized.ok) throw new Error(normalized.reason);
      const candidate = root;
      const findIndexed = () => caseInsensitive
        ? prisma.fileEntry.findFirst({
            where: {
              storageNodeId: node.id,
              relativePath: pathEquals(candidate, true),
            },
            orderBy: [{ isDeleted: "desc" }],
          })
        : prisma.fileEntry.findUnique({
            where: {
              storageNodeId_relativePath: {
                storageNodeId: node.id,
                relativePath: candidate,
              },
            },
          });
      let indexed = await findIndexed();
      // A recycle-bin row an old directory sync left for a file that was already gone holds nothing: it is
      // let go instead of taking the name; one made by a delete in the hub still has its bytes (S3-P1-2).
      if (indexed?.isDeleted && await releaseStaleRecycleHold(node.id, candidate, caseInsensitive)) indexed = await findIndexed();
      const physical = await physicalExists(root);
      if (!indexed && !physical) break;
      if (input.policy === "skip")
        return { path: root, skipped: true, copied: 0 };
      if (input.policy === "overwrite") {
        if (keyOf(root) === keyOf(source.path))
          throw new Error(apiCopy("apiCopy.files.op.same"));
        if (indexed?.isDeleted)
          throw new Error(apiCopy("apiCopy.files.op.trash"));
        break;
      }
      if (index === 999) throw new Error(apiCopy("apiCopy.files.op.names"));
    }
    // The name chosen before the lock was taken has gone to someone else:
    // nothing was written yet, so lock the name chosen now and start over.
    if (root.toLowerCase() !== lockedRoot.toLowerCase()) return { relock: root };
    if (keyOf(source.path).startsWith(`${keyOf(root)}/`))
      throw new Error(apiCopy("apiCopy.files.op.ancestor"));
    const destinations = items.map((item) => root + item.path.slice(source.path.length));
    // ONE batched pre-flight for the chosen root, every source read, and
    // every destination write — the loop below previously ran two
    // assertStorageAccess round-trips per item.
    await ensureAccessBatched([
      { path: root, operation: "write" },
      ...items.map((item) => ({ path: item.path, operation: "read" as const })),
      ...destinations.map((destination) => ({
        path: destination,
        operation: "write" as const,
      })),
    ]);
    // The operation lock keeps the chosen root and its ancestors stable
    // during the copy. The occupant query below also covers its children.
    await assertNotRecycled(node.id, root, "write", node.driver, caseInsensitive);
    // Prefetch every indexed occupant in one paged query instead of one
    // findUnique per destination.
    const occupantRows: Array<{
      id: string;
      relativePath: string;
      entryType: string;
      isDeleted: boolean;
    }> = [];
    for (let offset = 0; offset < destinations.length; offset += 500) {
      const page = await prisma.fileEntry.findMany({
        where: {
          storageNodeId: node.id,
          relativePath: {
            in: destinations.slice(offset, offset + 500),
            ...(caseInsensitive ? { mode: "insensitive" as const } : {}),
          },
        },
        select: { id: true, relativePath: true, entryType: true, isDeleted: true },
      });
      occupantRows.push(...page);
    }
    const occupantsByPath = new Map<string, (typeof occupantRows)[number]>();
    for (const row of occupantRows) {
      const key = keyOf(row.relativePath);
      const prev = occupantsByPath.get(key);
      // Preserve recycle-bin tombstones on legacy case-variant collisions.
      if (!prev || (!prev.isDeleted && row.isDeleted)) occupantsByPath.set(key, row);
    }
    for (const item of items) {
      input.signal?.throwIfAborted();
      const destination = root + item.path.slice(source.path.length);
      let occupant = occupantsByPath.get(keyOf(destination));
      // The same for a stale row on something inside the copied folder.
      if (occupant?.isDeleted && await releaseStaleRecycleHold(node.id, destination, caseInsensitive)) {
        occupant = await prisma.fileEntry.findFirst({
          where: { storageNodeId: node.id, relativePath: pathEquals(destination, caseInsensitive) },
          select: { id: true, relativePath: true, entryType: true, isDeleted: true },
          orderBy: [{ isDeleted: "desc" }],
        }) ?? undefined;
      }
      if (occupant?.isDeleted)
        throw new Error(
          apiCopy("apiCopy.files.op.trashPath", { v0: destination }),
        );
      if (occupant && (occupant.entryType === "DIRECTORY") !== item.directory)
        throw new Error(apiCopy("apiCopy.files.op.type", { v0: destination }));
      let physical = await physicalExists(destination);
      if (item.directory) {
        let createdIdentity: { dev: number; ino: number } | undefined;
        let creationAttempted = false;
        let created = false;
        try {
          if (!physical) {
            creationAttempted = true;
            await createManagedFolder({
              storageNode: node,
              relativePath: destination,
            });
            created = true;
            if (node.driver === "LOCAL") {
              const resolved = await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath: destination });
              createdIdentity = await lstat(resolved.absolutePath);
            }
          } else if (!occupant || input.policy !== "overwrite")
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
          if (creationAttempted && node.driver !== "LOCAL") {
            // Remote mkdir/DB responses may be lost after commit. Never use a
            // recursive delete to compensate a directory that could have changed.
            throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.directoryUnconfirmed", { v0: destination, v1: String(error) }));
          }
          if (created) {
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
              if (indexed) throw new Error(apiCopy("apiCopy.files.op.changed"));
              const resolved = await resolveManagedLocalEntryPath({ basePath: node.basePath, relativePath: destination });
              const current = await lstat(resolved.absolutePath);
              if (!createdIdentity || current.dev !== createdIdentity.dev || current.ino !== createdIdentity.ino)
                throw new Error(apiCopy("apiCopy.files.op.changed"));
              // rmdir only removes an empty directory: preserve any new contents.
              await rmdir(resolved.absolutePath);
            } catch (recoveryError) {
              throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.directoryUnconfirmed", { v0: destination, v1: String(recoveryError) }));
            }
          }
          throw error;
        }
      } else {
        if ((occupant || physical) && input.policy !== "overwrite")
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
          session: input.session,
          storageNodeId: node.id,
          relativePath: destination,
          operation: "write",
          writeBytes: sourceStat.size,
        });
        if (!access.allowed)
          throw new Error(storageAccessDeniedCopy(access.reason));
        const workspace = copyWorkspace(node, destination);
        let backupAttempted = false;
        let backedUp = false;
        let promoted = false;
        let remotePromotionAttempted = false;
        try {
          occupant = (caseInsensitive
            ? await prisma.fileEntry.findFirst({
                where: { storageNodeId: node.id, relativePath: pathEquals(destination, true) },
                select: { id: true, relativePath: true, entryType: true, isDeleted: true },
                orderBy: [{ isDeleted: "desc" }],
              })
            : await prisma.fileEntry.findUnique({
                where: { storageNodeId_relativePath: { storageNodeId: node.id, relativePath: destination } },
                select: { id: true, relativePath: true, entryType: true, isDeleted: true },
              })) ?? undefined;
          physical = await physicalExists(destination);
          if (occupant?.isDeleted) throw new Error(apiCopy("apiCopy.files.op.trashPath", { v0: destination }));
          if (occupant?.entryType === "DIRECTORY") throw new Error(apiCopy("apiCopy.files.op.type", { v0: destination }));
          if ((occupant || physical) && input.policy !== "overwrite") throw new Error(apiCopy("apiCopy.files.op.exists", { v0: destination }));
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
          input.signal?.throwIfAborted();
          if (occupant && physical)
            await snapshotFileVersionBeforeOverwrite({
              fileEntryId: occupant.id,
              userId: input.session.userId,
              reason: "UPLOAD",
            });
          if (physical) {
            backupAttempted = true;
            await workspace.backup();
            backedUp = true;
          }
          remotePromotionAttempted = node.driver !== "LOCAL";
          await workspace.promote();
          promoted = true;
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
        } catch (error) {
          try {
            if (
              remotePromotionAttempted &&
              !promoted &&
              (await statBackingObject({
                storageNode: node,
                relativePath: destination,
              }))
            )
              throw new Error(apiCopy("apiCopy.files.op.changed"));
            if (promoted) await workspace.rollback();
            // A remote rename may commit before its response is lost. Probe the
            // unique backup path before deciding the old bytes never moved.
            if (
              backedUp ||
              (backupAttempted && await workspace.hasBackup())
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
          throw error;
        } finally {
          await releaseStorageQuotaGuard(access);
          await workspace.dropStage().catch(() => undefined);
        }
        if (backedUp)
          await workspace.dropBackup().catch((error) => {
            throw new FileOperationUncertainError(
              apiCopy("apiCopy.files.op.recovery", {
                v0: workspace.reference,
                v1: destination,
                v2: String(error),
              }),
            );
          });
      }
      copied++;
      await input.onProgress?.(copied, items.length);
    }
    return { path: root, skipped: false, copied };
  } catch (error) {
    if (copied > 0 && !(error instanceof FileOperationUncertainError))
      throw new FileOperationUncertainError(
        apiCopy("apiCopy.files.op.partial", {
          v0: copied,
          v1: error instanceof Error ? error.message : String(error),
        }),
      );
    throw error;
  } finally {
    await release();
  }
  };
  let lockedRoot = await probeRoot();
  for (let attempt = 0; attempt < 4; attempt++) {
    const release = await lockStorageOperation(entry.storageNodeId, lockedRoot, {
      sourcePath: source.path,
      waitMs: input.lockWaitMs,
    });
    if (!release) throw new FileOperationBusyError(apiCopy("apiCopy.files.op.busy"));
    const outcome = await copyUnderLock(lockedRoot, release);
    if ("relock" in outcome && typeof outcome.relock === "string") {
      lockedRoot = outcome.relock;
      continue;
    }
    return outcome;
  }
  throw new FileOperationBusyError(apiCopy("apiCopy.files.op.busy"));
}
