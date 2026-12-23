import {
  assertNotRecycled,
  FileOperationUncertainError,
  isCaseInsensitiveStorageNode,
  lockStorageOperation,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
  pathEquals,
  statBackingObject,
  storageFileNodeSelect,
} from "@/lib/storage";
import { storageDriverCapabilities } from "@/lib/storage/client";
import { apiCopy } from "@/lib/i18n/api-copy";
import { ConflictError } from "@/lib/errors";
import { LocalExistenceIndex } from "./local-existence-index";
import { auditUserAction } from "@/lib/auth/audit-log";
import path from "node:path";
import { prisma } from "@/lib/db";
import { teamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { FileOperationBusyError } from "./operation-schema";
import { copyItems, type ConflictPolicy, type CopyContext, type CopyDestination } from "./copy-items";
import { captureMoveSource, collectCopyItems, ensureAccessBatched } from "./copy-source";
import type { LockedMove } from "./move-target";

export function copyCandidateName(name: string, index: number, directory: boolean) {
  if (!index) return name;
  const ext = directory ? "" : path.posix.extname(name);
  return `${ext ? name.slice(0, -ext.length) : name} (${index})${ext}`;
}

type CopyInput = {
  session: SessionPayload;
  claim?: CopyContext["claim"];
  fileEntryId: string;
  targetDir: string;
  policy: ConflictPolicy;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => Promise<void>;
  /** How long to wait for another operation on the same paths (a queued job waits longer). */
  lockWaitMs?: number;
};

export type CopyPlan = CopyContext & {
  entry: { id: string; name: string; relativePath: string; storageNodeId: string; entryType: string };
  /** The destination path of the copy's root for a given rename index. */
  candidatePath: (index: number) => string;
};

type CopyOutcome = {
  path: string; skipped: boolean; copied: number;
  verifySource?: Awaited<ReturnType<typeof captureMoveSource>>;
};

async function planCopy(input: CopyInput): Promise<CopyPlan> {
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
  const node = entry.storageNode;
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  const keyOf = (path: string) => caseInsensitive ? path.toLowerCase() : path;
  if (
    entry.entryType === "DIRECTORY" &&
    (keyOf(target.path) === keyOf(source.path) || keyOf(target.path).startsWith(`${keyOf(source.path)}/`))
  )
    throw new Error(apiCopy("apiCopy.files.op.descendant"));
  return {
    session: input.session, policy: input.policy, signal: input.signal, claim: input.claim, onProgress: input.onProgress,
    entry, node, sourcePath: source.path, caseInsensitive,
    keyOf,
    candidatePath: (index: number) =>
      [target.path, copyCandidateName(entry.name, index, entry.entryType === "DIRECTORY")]
        .filter(Boolean)
        .join("/"),
  };
}

/**
 * The name the copy will most likely get, found before anything is locked,
 * so that only the source and that one destination are locked instead of the
 * whole node. The choice is made again under the lock.
 */
export async function probeRoot(plan: CopyPlan) {
  if (plan.policy !== "rename") return plan.candidatePath(0);
  const { node, caseInsensitive } = plan;
  // The index alone: what is on the node but not listed is found under the lock, which then moves to that name.
  for (let index = 0; index < 1000; index++) {
    const candidate = plan.candidatePath(index);
    const normalized = normalizeStorageRelativePath(candidate);
    if (!normalized.ok) throw new Error(normalized.reason);
    // The same lookups the choice under the lock makes. A name only the recycle bin holds is free: its object
    // steps aside under the lock.
    const indexed = caseInsensitive
      ? await prisma.fileEntry.findFirst({
          where: { storageNodeId: node.id, relativePath: pathEquals(candidate, true) },
          select: { id: true, isDeleted: true },
          orderBy: [{ isDeleted: "asc" }],
        })
      : await prisma.fileEntry.findUnique({
          where: { storageNodeId_relativePath: { storageNodeId: node.id, relativePath: candidate } },
          select: { id: true, isDeleted: true },
        });
    if (!indexed || indexed.isDeleted) return candidate;
  }
  throw new Error(apiCopy("apiCopy.files.op.names"));
}

export async function assertEntryUnchanged(plan: CopyPlan) {
  const { entry } = plan;
  const currentEntry = await prisma.fileEntry.findFirst({
    where: {
      id: entry.id,
      isDeleted: false,
      storageNode: teamWhere(plan.session),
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
}

/**
 * Pick the destination root under the lock: the first free name, or the policy's answer to a taken one.
 * `plan.node` is the node written to; a copy to another node passes that node with the copied entry.
 */
export async function chooseCopyRoot(
  plan: CopyPlan,
  physicalExists: (relativePath: string) => Promise<boolean>,
  lockedRoot: string,
): Promise<{ root: string } | CopyOutcome> {
  const { node, caseInsensitive, keyOf } = plan;
  let root = "";
  for (let index = 0; index < 1000; index++) {
    root = plan.candidatePath(index);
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
    // A file or folder of the locked name in the recycle bin steps aside before the name is probed on the node.
    // When it cannot, it keeps the name, and the policy decides as for any taken one.
    if (indexed?.isDeleted && keyOf(candidate) === keyOf(lockedRoot)) {
      const stepped = await assertNotRecycled(node.id, candidate, "create", node.driver, caseInsensitive, plan.moveLock?.assertHeld)
        .then(() => true, (error: unknown) => {
          plan.moveLock?.assertHeld();
          if (error instanceof ConflictError) return false;
          throw error;
        });
      if (stepped) indexed = await findIndexed();
    }
    const physical = await physicalExists(root);
    if (!indexed && !physical) break;
    if (plan.policy === "skip")
      return { path: root, skipped: true, copied: 0 };
    if (plan.policy === "overwrite") {
      if (plan.entry.storageNodeId === node.id && keyOf(root) === keyOf(plan.sourcePath))
        throw new Error(apiCopy("apiCopy.files.op.same"));
      if (indexed?.isDeleted)
        throw new Error(apiCopy("apiCopy.files.op.trash"));
      break;
    }
    if (index === 999) throw new Error(apiCopy("apiCopy.files.op.names"));
  }
  return { root };
}

async function copyUnderLock(plan: CopyPlan, lockedRoot: string, release?: () => Promise<void>): Promise<CopyOutcome | { relock: string }> {
  const progress = { copied: 0 };
  try {
    await assertEntryUnchanged(plan);
    const items = await collectCopyItems(plan, plan.entry.entryType === "DIRECTORY");
    const { node, sourcePath, caseInsensitive, keyOf } = plan;
    // Existence probing for candidate/destination paths. On LOCAL one readdir
    // per distinct parent directory replaces one stat per path; remote
    // drivers keep the per-path stat (each is a round-trip on a pooled
    // connection).
    const local = storageDriverCapabilities[node.driver].transport === "filesystem";
    const localExistence = local ? new LocalExistenceIndex(node) : null;
    const physicalExists = (relativePath: string): Promise<boolean> =>
      localExistence
        ? localExistence.exists(relativePath)
        : statBackingObject({ storageNode: node, relativePath }).then(
            (stat) => stat !== null,
          );
    const chosen = await chooseCopyRoot(plan, physicalExists, lockedRoot);
    if (!("root" in chosen)) return chosen;
    const { root } = chosen;
    // The name chosen before the lock was taken has gone to someone else:
    // nothing was written yet, so lock the name chosen now and start over.
    if (root.toLowerCase() !== lockedRoot.toLowerCase()) return { relock: root };
    if (keyOf(sourcePath).startsWith(`${keyOf(root)}/`))
      throw new Error(apiCopy("apiCopy.files.op.ancestor"));
    const destinations = items.map((item) => root + item.path.slice(sourcePath.length));
    // ONE batched pre-flight for the chosen root, every source read, and
    // every destination write — the item loop previously ran two
    // assertStorageAccess round-trips per item.
    await ensureAccessBatched(plan, [
      { path: root, operation: "write" },
      ...items.map((item) => ({ path: item.path, operation: "read" as const })),
      ...destinations.map((destination) => ({
        path: destination,
        operation: "write" as const,
      })),
    ]);
    // The operation lock keeps the chosen root and its ancestors stable
    // during the copy. The occupant query in copyItems also covers its children.
    await assertNotRecycled(node.id, root, "create", node.driver, caseInsensitive, plan.moveLock?.assertHeld);
    const destination: CopyDestination = { root, local, physicalExists };
    const verifySource = plan.moveLock ? await captureMoveSource(plan, items) : undefined;
    await copyItems(plan, destination, items, progress);
    return { path: root, skipped: false, copied: progress.copied, ...(verifySource && { verifySource }) };
  } catch (error) {
    if (progress.copied > 0 && !(error instanceof FileOperationUncertainError))
      throw new FileOperationUncertainError(
        apiCopy("apiCopy.files.op.partial", {
          v0: progress.copied,
          v1: error instanceof Error ? error.message : String(error),
        }),
      );
    throw error;
  } finally {
    await release?.();
  }
}

export async function copyFileEntry(input: CopyInput, move?: LockedMove) {
  const plan = await planCopy(input);
  const { node, sourcePath } = plan;
  const audit = (targetPath: string, status: string, copied?: number) =>
    auditUserAction(input.session.userId, "storage.file_copy", {
      sourceNodeId: node.id, sourcePath, targetNodeId: node.id, targetPath,
      status, ...(copied !== undefined && { count: copied }),
    }, status === "failed" || status === "uncertain" ? "WARNING" : "INFO", node.teamId);
  let lockedRoot = await probeRoot(plan);
  if (move) {
    move.lock.assertHeld();
    const { entry, newRelativePath } = move.target;
    if (move.lock.nodeId !== node.id || input.policy !== "overwrite" || entry.id !== plan.entry.id || entry.storageNodeId !== node.id ||
        entry.relativePath !== sourcePath || entry.entryType !== plan.entry.entryType || newRelativePath !== lockedRoot) {
      throw new Error(apiCopy("apiCopy.files.op.changed"));
    }
    plan.moveLock = move.lock;
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const release = move ? undefined : await lockStorageOperation(plan.entry.storageNodeId, lockedRoot, {
      sourcePath,
      waitMs: input.lockWaitMs,
    });
    if (release === null) throw new FileOperationBusyError(apiCopy("apiCopy.files.op.busy"));
    const outcome = await copyUnderLock(plan, lockedRoot, release).catch(async (error: unknown) => {
      await audit(lockedRoot, error instanceof FileOperationUncertainError ? "uncertain" : "failed");
      throw error;
    });
    if ("relock" in outcome) {
      if (move) throw new Error(apiCopy("apiCopy.files.op.changed"));
      lockedRoot = outcome.relock;
      continue;
    }
    await audit(outcome.path, outcome.skipped ? "skipped" : "completed", outcome.copied);
    return outcome;
  }
  throw new FileOperationBusyError(apiCopy("apiCopy.files.op.busy"));
}
