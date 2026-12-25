/**
 * Copy or move one entry to another storage node: the same root choice, conflict policies, item loop and index writes
 * as a copy within a node (`copy-operation.ts`, `copy-items.ts`), with each file read from the source node
 * (`transfer-items.ts`). A move recycles its source only after everything arrived and was compared.
 */
import { auditUserAction } from "@/lib/auth/audit-log";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { AppError, BusinessError, ForbiddenError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { Locale } from "@/lib/i18n/core";
import type { Claim } from "@/lib/job/claim-context";
import {
  assertNotRecycled,
  FileOperationUncertainError,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  getStorageDriver,
  indexStorageTree,
  isCaseInsensitiveStorageNode,
  lockStorageMove,
  lockStorageOperation,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
  statBackingObject,
  storageAccessDeniedCopy,
  storageFileNodeSelect,
} from "@/lib/storage";
import { copyItems, type ConflictPolicy, type CopyDestination } from "./copy-items";
import { assertEntryUnchanged, chooseCopyRoot, copyCandidateName, probeRoot, type CopyPlan } from "./copy-operation";
import { assertCopyFits, captureMoveSource, collectCopyItems, ensureAccessBatched } from "./copy-source";
import { executeDeleteFile } from "./delete-operation";
import { FileOperationBusyError } from "./operation-schema";
import { transferFileWriter, type TransferBytes } from "./transfer-items";
import { moveAfterCopy, transferLockOrder } from "./transfer-plan";

export type TransferInput = {
  session: SessionPayload;
  claim?: Claim;
  fileEntryId: string;
  targetNodeId: string;
  targetDir: string;
  policy: ConflictPolicy;
  move: boolean;
  locale?: Locale;
  signal?: AbortSignal;
  lockWaitMs?: number;
  bytes: TransferBytes;
  onProgress?: (done: number, total: number) => Promise<void>;
  /** Called with the destination under the locks, before the first byte is written: a takeover continues there. */
  onRoot?: (root: string) => Promise<void>;
  /** The bytes this entry will bring, once its files are known. */
  onPlanned?: (bytes: number) => void;
  /** Called when all of a move has arrived, before its source goes to the recycle bin. */
  onArrived?: () => Promise<void>;
  resume?: { root: string; since: Date; arrived?: boolean };
};

/** `copied` is unknown when an earlier attempt had finished the move without being able to say so. */
export type TransferOutcome = { path: string; skipped: boolean; copied?: number };

/** Whether an entry goes to another node; the copy within a node handles one whose `targetNodeId` is its own. */
export async function leavesNode(fileEntryId: string, targetNodeId: string) {
  const entry = await prisma.fileEntry.findUnique({ where: { id: fileEntryId }, select: { storageNodeId: true } });
  return Boolean(entry && entry.storageNodeId !== targetNodeId);
}

/** The bytes of the files found to copy: the index's sizes, and a stat for a file the index does not know yet. */
async function plannedBytes(plan: CopyPlan, items: Array<{ path: string; directory: boolean }>) {
  const files = items.filter(item => !item.directory).map(item => item.path);
  const sizes = new Map<string, number>();
  for (let offset = 0; offset < files.length; offset += 500) {
    const rows = await prisma.fileEntry.findMany({
      where: { storageNodeId: plan.node.id, isDeleted: false, relativePath: { in: files.slice(offset, offset + 500) } },
      select: { relativePath: true, size: true },
    });
    for (const row of rows) sizes.set(row.relativePath, Number(row.size ?? 0));
  }
  let total = 0;
  for (const file of files) {
    total += sizes.get(file) ?? (await statBackingObject({ storageNode: plan.node, relativePath: file }))?.size ?? 0;
  }
  return total;
}

async function planTransfer(input: TransferInput) {
  const scope = activeCustomerTeamWhere(input.session);
  const entry = await prisma.fileEntry.findFirst({
    where: { id: input.fileEntryId, isDeleted: false, storageNode: scope },
    include: { storageNode: { select: storageFileNodeSelect } },
  });
  if (!entry) throw new Error(apiCopy("apiCopy.files.op.missing"));
  const targetNode = await prisma.storageNode.findFirst({ where: { id: input.targetNodeId, ...scope }, select: storageFileNodeSelect });
  if (!targetNode) throw new Error(apiCopy("apiCopy.files.transfer.targetMissing"));
  const target = normalizeStorageTargetDirectory(input.targetDir);
  if (!target.ok) throw new Error(target.reason);
  const source = normalizeStorageRelativePath(entry.relativePath);
  if (!source.ok) throw new Error(source.reason);
  const plan = (node: typeof targetNode): CopyPlan => {
    const caseInsensitive = isCaseInsensitiveStorageNode(node);
    return {
      session: input.session, policy: input.policy, signal: input.signal, claim: input.claim, onProgress: input.onProgress,
      entry, node, sourcePath: source.path, caseInsensitive,
      keyOf: (value: string) => caseInsensitive ? value.toLowerCase() : value,
      candidatePath: (index: number) =>
        [target.path, copyCandidateName(entry.name, index, entry.entryType === "DIRECTORY")].filter(Boolean).join("/"),
    };
  };
  return { entry, sourcePlan: plan(entry.storageNode), targetPlan: plan(targetNode) };
}

type Locks = { release: () => Promise<void>; source?: Awaited<ReturnType<typeof lockStorageMove>> };

/** Both operation locks, in one order for every pair of nodes (`transferLockOrder`). */
async function lockBoth(input: TransferInput, sourcePlan: CopyPlan, targetPlan: CopyPlan, root: string): Promise<Locks> {
  const taken: Array<() => Promise<void>> = [];
  const release = async () => {
    for (const give of taken.reverse()) await give().catch(() => undefined);
  };
  let source: Locks["source"];
  const ends = transferLockOrder(
    { nodeId: sourcePlan.node.id, path: sourcePlan.sourcePath, side: "source" as const },
    { nodeId: targetPlan.node.id, path: root, side: "target" as const },
  );
  try {
    for (const end of ends) {
      if (end.side === "source" && input.move) {
        source = await lockStorageMove(end.nodeId, end.path, end.path, { withQuota: false, operationWaitMs: input.lockWaitMs });
        taken.push(source.release);
        continue;
      }
      const lock = await lockStorageOperation(end.nodeId, end.path, { waitMs: input.lockWaitMs });
      if (!lock) throw new FileOperationBusyError(apiCopy("apiCopy.files.op.busy"));
      taken.push(lock);
    }
  } catch (error) {
    await release();
    if (error instanceof AdvisoryLockBusyError) throw new FileOperationBusyError(apiCopy("apiCopy.files.op.busy"));
    throw error;
  }
  return { release, source };
}

/** A move recycles what it copied: the person needs delete on the source, known before a byte is written. */
async function assertSourceDeletable(plan: CopyPlan) {
  const target = { storageNodeId: plan.node.id, relativePath: plan.sourcePath };
  const key = getStorageAccessCapabilityKey(target);
  const capabilities = await getStorageAccessCapabilities({ session: plan.session, targets: [target] });
  if (!key || capabilities.get(key)?.canDelete !== true) throw new ForbiddenError(storageAccessDeniedCopy("no_access"));
}

function arrivedSentence(copied: number, total: number, root: string, move: boolean, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return apiCopy(move ? "apiCopy.files.transfer.movedPart" : "apiCopy.files.transfer.copiedPart", { v0: copied, v1: total, v2: root, v3: reason });
}

async function transferUnderLocks(input: TransferInput, plans: Awaited<ReturnType<typeof planTransfer>>, lockedRoot: string, locks: Locks) {
  const { entry, sourcePlan, targetPlan } = plans;
  await assertEntryUnchanged(sourcePlan);
  const items = await collectCopyItems(sourcePlan, entry.entryType === "DIRECTORY");
  const target = targetPlan.node;
  const targetCapabilities = getStorageDriver(target).capabilities;
  const physicalExists = (relativePath: string) => statBackingObject({ storageNode: target, relativePath }).then(stat => stat !== null);
  const chosen = input.resume ? { root: lockedRoot } : await chooseCopyRoot(targetPlan, physicalExists, lockedRoot);
  if (!("root" in chosen)) return chosen;
  const { root } = chosen;
  if (targetPlan.keyOf(root) !== targetPlan.keyOf(lockedRoot)) return { relock: root };
  // The roots' access covers what is below them (the storage DOMAIN, invariant 4).
  await ensureAccessBatched(targetPlan, [{ path: root, operation: "write" }]);
  assertCopyFits(sourcePlan.sourcePath, root, items);
  if (input.move) await assertSourceDeletable(sourcePlan);
  await assertNotRecycled(target.id, root, "create", target.driver, targetPlan.caseInsensitive);
  await input.onRoot?.(root);
  input.onPlanned?.(await plannedBytes(sourcePlan, items));
  const verifySource = locks.source ? await captureMoveSource(sourcePlan, items) : undefined;
  const destination: CopyDestination = { root, local: targetCapabilities.transport === "filesystem", physicalExists };
  const writer = transferFileWriter({
    source: { context: sourcePlan, capabilities: getStorageDriver(entry.storageNode).capabilities },
    targetCapabilities, policy: input.policy, bytes: input.bytes,
    ...(input.resume && { resume: { since: input.resume.since } }),
  });
  // A resumed attempt merges into the folders this job already made; its files are compared, not trusted.
  const context = input.resume ? { ...targetPlan, policy: "overwrite" as const, adoptFolders: true } : targetPlan;
  const progress = { copied: 0 };
  const outcome = await moveAfterCopy(
    async arrival => {
      try {
        await copyItems(context, destination, items, progress, writer);
      } finally {
        arrival.arrived = progress.copied;
      }
    },
    async () => {
      if (!locks.source || !verifySource) return undefined;
      await input.onArrived?.();
      return executeDeleteFile(input.session, { fileEntryId: entry.id }, input.locale, {
        attempt: input.claim && input.signal ? { claim: input.claim, signal: input.signal } : undefined,
        replacement: { target: { entry }, lock: locks.source, signal: locks.source.signal, verifySource },
      }).catch((error: unknown) => {
        // A refusal recycled nothing: everything arrived and the source is kept.
        if (error instanceof AppError) return { error: error.message };
        throw error;
      });
    },
    items.length,
  );
  if ("kept" in outcome) {
    if (outcome.error instanceof FileOperationUncertainError) throw outcome.error;
    // Stopped by the person: say so, not "aborted".
    const reason = input.signal?.aborted && input.signal.reason instanceof Error ? input.signal.reason : outcome.error;
    if (outcome.arrival.arrived === 0) throw reason;
    throw new BusinessError(arrivedSentence(outcome.arrival.arrived, items.length, root, input.move, reason));
  }
  if (outcome.recycled?.error) {
    // Everything arrived, but the source no longer matched what was copied, or could not be recycled: it stays.
    throw new FileOperationUncertainError(apiCopy("apiCopy.files.transfer.sourceKept", { v0: root, v1: outcome.recycled.error }));
  }
  return { path: root, skipped: false, copied: progress.copied };
}

/** A move that an earlier attempt finished: everything had arrived, and the source is in the recycle bin. */
async function finishedMove(input: TransferInput): Promise<TransferOutcome | null> {
  if (!input.move || !input.resume?.arrived) return null;
  const recycled = await prisma.fileEntry.findFirst({
    where: { id: input.fileEntryId, isDeleted: true, storageNode: activeCustomerTeamWhere(input.session) },
    select: { storageNodeId: true, relativePath: true, storageNode: { select: { teamId: true } } },
  });
  if (!recycled) return null;
  await auditUserAction(input.session.userId, "storage.file_move", {
    sourceNodeId: recycled.storageNodeId, sourcePath: recycled.relativePath, targetNodeId: input.targetNodeId, targetPath: input.resume.root, status: "completed",
  }, "INFO", recycled.storageNode.teamId);
  return { path: input.resume.root, skipped: false };
}

export async function transferFileEntry(input: TransferInput): Promise<TransferOutcome> {
  const finished = await finishedMove(input);
  if (finished) return finished;
  const plans = await planTransfer(input);
  const { entry, sourcePlan, targetPlan } = plans;
  const audit = (targetPath: string, status: string, copied?: number) =>
    auditUserAction(input.session.userId, input.move ? "storage.file_move" : "storage.file_copy", {
      sourceNodeId: entry.storageNodeId, sourcePath: sourcePlan.sourcePath, targetNodeId: targetPlan.node.id, targetPath,
      status, ...(copied !== undefined && { count: copied }),
    }, status === "failed" || status === "uncertain" ? "WARNING" : "INFO", entry.storageNode.teamId);
  if (input.move && entry.entryType === "DIRECTORY") {
    // A moved folder goes to the bin as the exact tree that was copied, so each of its files needs an index row
    // first. Indexing takes the folder's own locks: before ours.
    const indexed = await indexStorageTree({ node: entry.storageNode, relativePath: sourcePlan.sourcePath, session: input.session, signal: input.signal });
    if (indexed.partial) throw new BusinessError(apiCopy("apiCopy.files.transfer.notIndexed", { v0: sourcePlan.sourcePath }));
  }
  let lockedRoot = input.resume?.root ?? await probeRoot(targetPlan);
  for (let attempt = 0; attempt < 4; attempt++) {
    const locks = await lockBoth(input, sourcePlan, targetPlan, lockedRoot);
    let outcome: Awaited<ReturnType<typeof transferUnderLocks>>;
    try {
      outcome = await transferUnderLocks(input, plans, lockedRoot, locks);
    } catch (error) {
      await audit(lockedRoot, error instanceof FileOperationUncertainError ? "uncertain" : "failed");
      throw error;
    } finally {
      await locks.release();
    }
    if ("relock" in outcome) {
      lockedRoot = outcome.relock;
      continue;
    }
    await audit(outcome.path, outcome.skipped ? "skipped" : "completed", outcome.copied);
    return outcome;
  }
  throw new FileOperationBusyError(apiCopy("apiCopy.files.op.busy"));
}
