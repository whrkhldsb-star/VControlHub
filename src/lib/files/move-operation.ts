import {
  assertStorageAccess,
  FileOperationUncertainError,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  lockStorageMove,
  moveBackingObject,
  moveMeasurement,
  moveSharePaths,
  pathStartsWith,
  releaseStorageQuotaGuard,
  RetryWithQuotaLockError,
  sessionHasQuotaGrantsOnNode,
  statBackingObject,
  storageAccessDeniedCopy,
  type StorageAccessDecision,
} from "@/lib/storage";
import { storageDriverCapabilities } from "@/lib/storage/client";
import { rewriteIndexedSubtree } from "./indexed-subtree";
import type { SessionPayload } from "@/lib/auth/session";
import { auditUserAction } from "@/lib/auth/audit-log";
import { apiCopy } from "@/lib/i18n/api-copy";
import { prisma } from "@/lib/db";
import { guessContentType } from "@/lib/http/mime-types";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import type { Locale, TFn } from "@/lib/i18n/core";
import { getErrorMessage } from "@/lib/http/error-message";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { lockJobAttempt } from "@/lib/job/checkpoint";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { checkMoveConflict, resolveMoveTarget, RETRY_WITH_NEW_NAME, type LockedMove, type MoveTarget } from "./move-target";

export type MoveFileActionState = {
  error?: string;
  success?: string;
  needsReconcile?: boolean;
  /** Nothing was moved: another operation holds one of the paths. Worth trying again. */
  busy?: boolean;
  /** Nothing was moved: the destination has an item of this name and the policy is to skip it. */
  skipped?: boolean;
} & (
  | { conflict?: false }
  /** The overwrite path needs the source owner even for an administrator viewing all customers. */
  | { conflict: true; source: { storageNodeId: string; teamId: string | null; oldPath: string } }
);

/** What a move does when the destination already has an item of that name. Without one it is refused. */
export type MoveConflictPolicy = "rename" | "skip" | "overwrite";

type MoveOptions = {
  lockWaitMs?: number;
  signal?: AbortSignal;
  claim?: LockedMove["claim"];
  replace?: (move: LockedMove) => Promise<MoveFileActionState>;
};

export async function executeMoveFile(
  session: SessionPayload,
  formData: FormData,
  locale?: Locale,
  options: MoveOptions = {},
): Promise<MoveFileActionState> {
  // "Keep both" picks a free name before the paths are locked. When that name
  // is taken by the time the lock is held, nothing has moved: pick again.
  for (let attempt = 0; attempt < 4; attempt++) {
    const outcome = await moveOnce(session, formData, locale, options);
    if (outcome !== RETRY_WITH_NEW_NAME) return outcome;
  }
  return { error: apiCopy("apiCopy.files.op.busy"), busy: true };
}

/** Lower-cased extension of a file name, "" when there is none. */
function fileExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index + 1).toLowerCase() : "";
}

async function authorizeDescendants(
  session: SessionPayload, { entry, newRelativePath, caseInsensitive }: MoveTarget, tr: TFn, locale?: Locale,
) {
  const descendants = entry.entryType === "DIRECTORY" ? await prisma.fileEntry.findMany({
    where: { storageNodeId: entry.storageNodeId, relativePath: pathStartsWith(`${entry.relativePath}/`, caseInsensitive) },
    select: { id: true, relativePath: true }, take: 10001,
  }) : [];
  if (descendants.length > 10000) {
    throw new BusinessError(tr("backend.storageHardening.files.tooManyChildren"));
  }
  if (descendants.length > 0) {
    // Source (read + write) and destination (write) of every descendant in
    // ONE batched check, as the delete path does.
    const sourceTargets = descendants.map((child) => ({
      storageNodeId: entry.storageNodeId,
      relativePath: child.relativePath,
    }));
    const destTargets = descendants.map((child) => ({
      storageNodeId: entry.storageNodeId,
      relativePath: newRelativePath + child.relativePath.slice(entry.relativePath.length),
    }));
    const capabilities = await getStorageAccessCapabilities({
      session,
      targets: [...sourceTargets, ...destTargets],
    });
    for (const target of sourceTargets) {
      const key = getStorageAccessCapabilityKey(target);
      const cap = key ? capabilities.get(key) : undefined;
      if (!cap || cap.canRead !== true || cap.canWrite !== true) throw new ForbiddenError(storageAccessDeniedCopy("no_access", locale));
    }
    for (const target of destTargets) {
      const key = getStorageAccessCapabilityKey(target);
      if (!key || capabilities.get(key)?.canWrite !== true) throw new ForbiddenError(storageAccessDeniedCopy("no_access", locale));
    }
  }
}

function sourceBinding({ entry }: MoveTarget) {
  return {
    id: entry.id, storageNodeId: entry.storageNodeId, relativePath: entry.relativePath,
    isDeleted: false, updatedAt: entry.updatedAt,
  };
}

async function updateMoveIndex({ target, signal, claim }: LockedMove) {
  const { entry, newRelativePath, caseInsensitive } = target;
  await prisma.$transaction(async (tx) => {
    if (claim) await lockJobAttempt(tx, claim);
    signal.throwIfAborted();
    // Update the root first so the unique constraint reserves the target
    // path before any descendant rows are changed. A file whose extension
    // changed gets its type from the new name: previews and icons
    // judge by mime, and the old one said "octet-stream" for `data.zip`.
    const newName = newRelativePath.split("/").pop() ?? newRelativePath;
    const oldName = entry.relativePath.split("/").pop() ?? entry.relativePath;
    const extensionChanged = entry.entryType === "FILE" && fileExtension(oldName) !== fileExtension(newName);
    await tx.fileEntry.update({
      where: sourceBinding(target),
      data: { relativePath: newRelativePath, name: newName, ...(extensionChanged ? { mimeType: guessContentType(newName) } : {}) },
    });

    if (entry.entryType === "DIRECTORY") {
      await rewriteIndexedSubtree(tx, { storageNodeId: entry.storageNodeId, oldPath: entry.relativePath, newPath: newRelativePath, caseInsensitive });
    }
    await moveSharePaths(tx, {
      storageNodeId: entry.storageNodeId,
      oldPath: entry.relativePath,
      newPath: newRelativePath,
      isDirectory: entry.entryType === "DIRECTORY",
      caseInsensitive,
    });
    signal.throwIfAborted();
  }, { timeout: 60_000 });
}

async function moveAndRecord(session: SessionPayload, move: LockedMove, tr: TFn) {
  const { target, lock } = move;
  const { entry, sourcePath, newRelativePath } = target;
  // Recheck after a potentially long inventory without holding a row lock
  // across remote I/O. The index transaction fences the same attempt again.
  if (move.claim) await lockJobAttempt(prisma, move.claim);
  move.signal.throwIfAborted();
  try {
    await moveBackingObject({
      storageNode: entry.storageNode,
      oldRelativePath: sourcePath,
      newRelativePath,
    });
  } catch (error) {
    // A remote rename may have committed before its acknowledgement was lost.
    // Do not replay it against a path which might now contain another object.
    if (storageDriverCapabilities[entry.storageNode.driver].transport !== "filesystem") {
      throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.moveUnconfirmed", {
        v0: sourcePath, v1: newRelativePath,
        v2: getErrorMessage(error, tr("filesPage.move.errorUnknown")),
      }));
    }
    return {
      error: tr("filesPage.move.errorBackingMoveFailed", { driver: tr("filesPage.move.driverLocal"), message: getErrorMessage(error, tr("filesPage.move.errorUnknown")) }),
    } satisfies MoveFileActionState;
  }

  try {
    await updateMoveIndex(move);
  } catch (databaseError) {
    // The backing move already succeeded. Compensate it if the atomic DB
    // update fails so storage and metadata do not remain permanently split.
    try {
      // A lost commit acknowledgement or a newer binding makes a reverse
      // move unsafe. Leave the bytes in place until they can be reconciled.
      lock.assertHeld();
      const previous = await prisma.fileEntry.findFirst({ where: sourceBinding(target), select: { id: true } });
      if (!previous) throw new Error(apiCopy("apiCopy.files.op.changed"));
      if (await statBackingObject({ storageNode: entry.storageNode, relativePath: sourcePath })) throw new Error(apiCopy("apiCopy.files.op.exists", { v0: sourcePath }));
      lock.assertHeld();
      await moveBackingObject({
        storageNode: entry.storageNode,
        oldRelativePath: newRelativePath,
        newRelativePath: sourcePath,
      });
    } catch (compensationError) {
      throw new FileOperationUncertainError(apiCopy("apiCopy.files.op.moveUnconfirmed", {
        v0: sourcePath, v1: newRelativePath,
        // A database error has no message for people (its own is the query): it is named instead.
        v2: `${getErrorMessage(databaseError, tr("storagePage.action.indexWriteFailed"))}; ${getErrorMessage(compensationError, String(compensationError))}`,
      }));
    }
    throw databaseError;
  }

  await auditUserAction(session.userId, "storage.file_move", {
    entryId: entry.id, storageNodeId: entry.storageNodeId, oldPath: entry.relativePath, newPath: newRelativePath,
  }, undefined, entry.storageNode.teamId);
  return {
    success: tr("filesPage.move.success", { path: `/${newRelativePath}` }),
  } satisfies MoveFileActionState;
}

async function moveOnce(
  session: SessionPayload,
  formData: FormData,
  locale: Locale | undefined,
  options: MoveOptions,
): Promise<MoveFileActionState | typeof RETRY_WITH_NEW_NAME> {
  const tr = await serviceT(locale);
  const requestedPolicy = String(formData.get("conflictPolicy") ?? "");
  const policy: MoveConflictPolicy | null =
    requestedPolicy === "rename" || requestedPolicy === "skip" || requestedPolicy === "overwrite" ? requestedPolicy : null;
  let release: (() => Promise<void>) | null = null;
  // Held from the destination quota check until the move is recorded.
  let destinationAccess: StorageAccessDecision | null = null;
  try {
    const target = await resolveMoveTarget(session, formData, tr, policy);
    if ("error" in target) return { error: target.error };
    const { entry, sourcePath, newRelativePath } = target;
    const moveLock = await lockStorageMove(entry.storageNodeId, sourcePath, newRelativePath, {
      operationWaitMs: options.lockWaitMs,
      withQuota: await sessionHasQuotaGrantsOnNode(session, entry.storageNodeId),
    });
    release = moveLock.release;
    const signal = options.signal ? AbortSignal.any([options.signal, moveLock.signal]) : moveLock.signal;
    signal.throwIfAborted();
    const current = await prisma.fileEntry.findFirst({
      where: sourceBinding(target),
      select: { relativePath: true },
    });
    if (!current || current.relativePath !== entry.relativePath) throw new Error(apiCopy("apiCopy.files.op.changed"));

    // A write-only drop box must not let callers move its contents to a readable path.
    for (const operation of ["read", "write"] as const) {
      const access = await assertStorageAccess({
        session, storageNodeId: entry.storageNodeId, relativePath: sourcePath, operation,
      });
      if (!access.allowed) return { error: storageAccessDeniedCopy(access.reason, locale) };
    }

    const destination = {
      session,
      storageNodeId: entry.storageNodeId,
      relativePath: newRelativePath,
      operation: "write" as const,
      quotaLock: moveLock,
    };
    // Resolve overwrite conflicts before measuring capacity. A replacement keeps the
    // source in the bin and only the replaced destination bytes can be deducted.
    const canReplace = policy === "overwrite" && options.replace;
    let conflict: Awaited<ReturnType<typeof checkMoveConflict>>;
    if (canReplace) {
      const permission = await assertStorageAccess(destination);
      if (!permission.allowed) return { error: storageAccessDeniedCopy(permission.reason, locale) };
      conflict = await checkMoveConflict(target, policy, tr, moveLock.assertHeld);
      if (conflict && (conflict === RETRY_WITH_NEW_NAME || !conflict.conflict)) return conflict;
      if (conflict) {
        const deletion = await assertStorageAccess({ session, storageNodeId: entry.storageNodeId, relativePath: sourcePath, operation: "delete" });
        if (!deletion.allowed) return { error: storageAccessDeniedCopy(deletion.reason, locale) };
      }
    }
    const movedBytes = entry.size ?? BigInt(0);
    destinationAccess = await assertStorageAccess({
      ...destination,
      writeBytes: movedBytes,
      largestFileBytes: movedBytes,
      measureMove: moveMeasurement(entry.storageNode, entry, conflict ? newRelativePath : undefined),
      movedFrom: conflict ? undefined : sourcePath,
    });

    if (!destinationAccess.allowed) {
      return {
        error: storageAccessDeniedCopy(destinationAccess.reason, locale),
      } satisfies MoveFileActionState;
    }

    const move = { target, lock: moveLock, signal, claim: options.claim };
    if (conflict && canReplace) {
      signal.throwIfAborted();
      return await canReplace(move);
    }
    if (!canReplace) {
      conflict = await checkMoveConflict(target, policy, tr, moveLock.assertHeld);
      if (conflict) return conflict;
    }
    await authorizeDescendants(session, target, tr, locale);
    await destinationAccess.verifyMove?.();
    return await moveAndRecord(session, move, tr);
  } catch (error) {
    if (error instanceof FileOperationUncertainError || error instanceof LeaseLostError) throw error;
    // A quota grant can appear between preflight and admission. Release the
    // path locks and let the caller repeat admission with the current grants.
    if (error instanceof AdvisoryLockBusyError || error instanceof RetryWithQuotaLockError) {
      return { error: apiCopy("apiCopy.files.op.busy"), busy: true } satisfies MoveFileActionState;
    }
    return {
      error: getErrorMessage(error, tr("filesPage.move.errorMoveFailed")),
    } satisfies MoveFileActionState;
  } finally {
    try { await releaseStorageQuotaGuard(destinationAccess); }
    finally { await release?.(); }
  }
}
