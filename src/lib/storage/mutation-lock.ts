import { Pool, type PoolClient } from "pg";
import { config } from "@/lib/config/env";
import { AdvisoryLockBusyError, getLockKeys } from "@/lib/concurrency/advisory-lock";
import { ConflictError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { storagePathLockIds } from "./file-overwrite-lock";
import { STORAGE_OPERATION_WAIT_MS, storageOperationLockIds } from "./operation-lock";

let pool: Pool | undefined;
function storageMutationPool() {
  if (pool) return pool;
  const url = new URL(config.db.url);
  for (const option of ["pool_max", "pool_idle_timeout", "connection_limit"]) url.searchParams.delete(option);
  pool = new Pool({ connectionString: url.href, max: Math.max(1, Math.min(10, config.db.poolSize)),
    connectionTimeoutMillis: 10_000, idleTimeoutMillis: config.db.poolIdleTimeoutMs, allowExitOnIdle: true });
  pool.on("error", error => createLogger("storage:mutation").warn("Storage lock connection lost", { error }));
  return pool;
}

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

/** All locks are transaction-scoped on one dedicated session, separate from metadata queries. */
async function lockStorageMutation(
  nodeId: string,
  destination: string,
  moveSource?: string,
  options: StorageMutationLockOptions = {},
): Promise<StorageMutationLockHandle> {
  const withQuota = options.withQuota !== false;
  const effectiveSource = options.sourcePath ?? moveSource;
  const withOperationLock = options.withOperationLock ?? (moveSource !== undefined);
  let client: PoolClient;
  try {
    client = await storageMutationPool().connect();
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
      const ids = storageOperationLockIds(nodeId, destination, effectiveSource);
      const operationKey = (id: string) => getLockKeys("storage-file-operation", id).k2;
      const operationNamespace = getLockKeys("storage-file-operation", ids.resourceId).k1;
      const rewritten = new Set([operationKey(ids.resourceId)]);
      if (ids.additionalResourceId !== undefined) rewritten.add(operationKey(ids.additionalResourceId));
      const operationKeys = new Set([...rewritten, ...ids.sharedResourceIds.map(operationKey)]);
      // Interpolated into SET (which takes no parameters): keep it a whole number.
      const waitMs = Math.max(1, Math.floor(options.operationWaitMs ?? STORAGE_OPERATION_WAIT_MS));
      await client.query(`SET LOCAL lock_timeout = '${waitMs}ms'`);
      try {
        for (const key of [...operationKeys].sort((a, b) => a - b)) {
          await client.query(rewritten.has(key) ? "SELECT pg_advisory_xact_lock($1, $2)" : "SELECT pg_advisory_xact_lock_shared($1, $2)", [operationNamespace, key]);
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
    const paths = storagePathLockIds(nodeId, destination, effectiveSource);
    const key = (id: string) => getLockKeys("storage-editable", id).k2;
    const namespace = getLockKeys("storage-editable", paths.resourceId).k1;
    const exclusive = new Set([key(paths.resourceId)]);
    if (paths.additionalResourceId !== undefined) exclusive.add(key(paths.additionalResourceId));
    const keys = new Set([...exclusive, ...paths.sharedResourceIds.map(key)]);
    for (const path of [...keys].sort((a, b) => a - b)) {
      await client.query(exclusive.has(path) ? "SELECT pg_advisory_xact_lock($1, $2)" : "SELECT pg_advisory_xact_lock_shared($1, $2)", [namespace, path]);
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

export function lockStorageMove(nodeId: string, source: string, destination: string, options: StorageMutationLockOptions = {}) {
  return lockStorageMutation(nodeId, destination, source, options);
}

/** Acquire path/ancestor locks (and optional node quota/operation locks) on one dedicated connection. */
export function lockStorageWrite(nodeId: string, destination: string, options: StorageMutationLockOptions = {}) {
  return lockStorageMutation(nodeId, destination, undefined, options);
}
