import type { PoolClient } from "pg";
import { AdvisoryLockBusyError, getLockKeys } from "@/lib/concurrency/advisory-lock";
import { lockPool } from "@/lib/db/lock-pools";
import { ConflictError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { storagePathLockIds } from "./file-overwrite-lock";
import { STORAGE_OPERATION_WAIT_MS, storageOperationLockIds } from "./operation-lock";

export type StorageMutationLockOptions = {
  /** Take the node-wide `storage-quota` lock (only needed when the caller has quota-bearing grants). */
  withQuota?: boolean;
  /** Also take the `storage-file-operation` subtree locks of the written paths on the same connection. */
  withOperationLock?: boolean;
  /** Optional second path (e.g. move/rename source) locked exclusively alongside destination. */
  sourcePath?: string;
  /** How long to wait for another operation on the same paths (default: the short interactive wait). */
  operationWaitMs?: number;
};

export type StorageMutationGuard = {
  signal: AbortSignal;
  assertHeld: () => void;
};

export type StorageMutationLockHandle = StorageMutationGuard & {
  nodeId: string;
  hasQuotaLock: boolean;
  release: () => Promise<void>;
};

type TransferEnd = { nodeId: string; path: string };

async function lockPaths(
  client: PoolClient, namespace: "storage-file-operation" | "storage-editable", paths: ReturnType<typeof storagePathLockIds>,
) {
  const key = (id: string) => getLockKeys(namespace, id).k2;
  const domain = getLockKeys(namespace, paths.resourceId).k1;
  const exclusive = new Set([key(paths.resourceId)]);
  if (paths.additionalResourceId !== undefined) exclusive.add(key(paths.additionalResourceId));
  const keys = new Set([...exclusive, ...paths.sharedResourceIds.map(key)]);
  for (const path of [...keys].sort((a, b) => a - b)) {
    await client.query(exclusive.has(path) ? "SELECT pg_advisory_xact_lock($1, $2)" : "SELECT pg_advisory_xact_lock_shared($1, $2)", [domain, path]);
  }
}

/** All locks are transaction-scoped on one dedicated session, separate from metadata queries. */
async function lockStorageMutation(
  nodeId: string,
  destination: string,
  moveSource?: string,
  options: StorageMutationLockOptions = {},
  transferSource?: TransferEnd,
): Promise<StorageMutationLockHandle> {
  const withQuota = options.withQuota !== false;
  const ends = [{ nodeId, destination, effectiveSource: options.sourcePath ?? moveSource }];
  if (transferSource) {
    const source = { nodeId: transferSource.nodeId, destination: transferSource.path, effectiveSource: undefined };
    // Match transferLockOrder for copies. Acquire both operation locks before quota or editable locks.
    if (source.nodeId < nodeId) ends.unshift(source);
    else ends.push(source);
  }
  const withOperationLock = options.withOperationLock ?? (moveSource !== undefined);
  let client: PoolClient;
  try {
    client = await lockPool("storage").connect();
  } catch (error) {
    throw new AdvisoryLockBusyError("storage-editable", "pool", error);
  }
  const loss = new AbortController();
  let released = false;
  let failed: Error | undefined;
  const lockLost = () => new ConflictError(apiCopy("apiCopy.files.op.changed"), { reason: "storage-lock-lost" });
  const lost = (error: Error) => {
    failed ??= error;
    if (released || loss.signal.aborted) return;
    loss.abort(lockLost());
    createLogger("storage:mutation").error("Storage lock connection lost", { nodeId, error });
  };
  const ended = () => lost(new Error("Storage lock connection ended"));
  const assertHeld = () => {
    loss.signal.throwIfAborted();
    if (released) throw lockLost();
  };
  client.on("error", lost);
  client.on("end", ended);
  const release = async () => {
    if (released) return;
    released = true;
    try { if (!failed) await client.query("ROLLBACK"); }
    catch (error) { failed = error as Error; }
    finally {
      client.off("error", lost);
      client.off("end", ended);
      client.release(failed);
    }
  };
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '30s'");
    if (withOperationLock) {
      // The same subtree locks as lockStorageOperation: the paths this change
      // rewrites exclusively, the folders above them shared. A change in
      // another folder is not held up by a long copy, and one that
      // does overlap waits a moment for it before it answers "busy".
      // Interpolated into SET (which takes no parameters): keep it a whole number.
      const waitMs = Math.max(1, Math.floor(options.operationWaitMs ?? STORAGE_OPERATION_WAIT_MS));
      await client.query(`SET LOCAL lock_timeout = '${waitMs}ms'`);
      try {
        for (const { nodeId, destination, effectiveSource } of ends) {
          await lockPaths(client, "storage-file-operation", storageOperationLockIds(nodeId, destination, effectiveSource));
        }
      } catch (error) {
        if ((error as { code?: string }).code === "55P03") throw new AdvisoryLockBusyError("storage-file-operation", "held", error);
        throw error;
      }
      await client.query("SET LOCAL lock_timeout = '30s'");
    }
    if (withQuota) {
      const quota = getLockKeys("storage-quota", nodeId);
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [quota.k1, quota.k2]);
    }
    for (const { nodeId, destination, effectiveSource } of ends) {
      await lockPaths(client, "storage-editable", storagePathLockIds(nodeId, destination, effectiveSource));
    }
    assertHeld();
    return { nodeId, hasQuotaLock: withQuota, signal: loss.signal, assertHeld, release };
  } catch (error) {
    await release();
    if (error instanceof AdvisoryLockBusyError) throw error;
    if ((error as { code?: string }).code === "55P03") throw new AdvisoryLockBusyError("storage-editable", "held", error);
    throw error;
  }
}

/** One checkout even in the smallest storage pool. Only the destination incurs a quota charge. */
export async function lockStorageTransfer(
  source: TransferEnd, destination: TransferEnd, options: Pick<StorageMutationLockOptions, "withQuota" | "operationWaitMs">,
) {
  const target = await lockStorageMutation(destination.nodeId, destination.path, undefined, { ...options, withOperationLock: true }, source);
  return { source: { ...target, nodeId: source.nodeId, hasQuotaLock: false }, target, release: target.release };
}

export function lockStorageMove(nodeId: string, source: string, destination: string, options: StorageMutationLockOptions = {}) {
  return lockStorageMutation(nodeId, destination, source, options);
}

/** Acquire path/ancestor locks (and optional node quota/operation locks) on one dedicated connection. */
export function lockStorageWrite(nodeId: string, destination: string, options: StorageMutationLockOptions = {}) {
  return lockStorageMutation(nodeId, destination, undefined, options);
}
