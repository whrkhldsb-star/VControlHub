import { AdvisoryLockBusyError, acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { storagePathLockIds } from "./file-overwrite-lock";

/**
 * How long a quick change (rename, new folder, delete, restore) waits for
 * another operation on the same folder before it answers "busy". The lock used
 * to be taken per storage node without waiting, so one long copy made every
 * rename and new folder on that node fail at once (S3-P2-2).
 */
export const STORAGE_OPERATION_WAIT_MS = 8_000;
/** A queued copy, move or delete waits longer for its turn: nobody is watching a spinner. */
export const STORAGE_OPERATION_JOB_WAIT_MS = 30_000;

/** The lock ids an operation on `relativePath` (and `sourcePath`) takes; exported for the single-connection path in mutation-lock. */
export function storageOperationLockIds(storageNodeId: string, relativePath: string, sourcePath?: string) {
  return storagePathLockIds(storageNodeId, relativePath, sourcePath);
}

/**
 * Take the file-operation lock for the subtree at `relativePath` (and at
 * `sourcePath` when the operation has two ends).
 *
 * The path itself is locked exclusively and every folder above it shared, so:
 *  - two operations conflict when one works on the other's path, on something
 *    inside it, or on a folder above it — the tree an operation rewrites and
 *    the folders leading to it stay as they are until it finishes;
 *  - operations in sibling folders run together.
 * The node root is an ancestor of everything, so an operation on the root
 * still excludes every other one on the node.
 *
 * Returns null when the lock is still held after `waitMs`.
 */
export async function lockStorageOperation(
  storageNodeId: string,
  relativePath: string,
  options: { sourcePath?: string; waitMs?: number } = {},
): Promise<(() => Promise<void>) | null> {
  const ids = storageOperationLockIds(storageNodeId, relativePath, options.sourcePath);
  try {
    return await acquireAdvisoryLock("storage-file-operation", ids.resourceId, {
      additionalResourceId: ids.additionalResourceId,
      sharedResourceIds: ids.sharedResourceIds,
      timeoutMs: options.waitMs ?? STORAGE_OPERATION_WAIT_MS,
    });
  } catch (error) {
    if (error instanceof AdvisoryLockBusyError) return null;
    throw error;
  }
}
