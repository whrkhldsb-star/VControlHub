/**
 * PostgreSQL session-level advisory locks backed by a dedicated pg client.
 *
 * Session locks MUST be acquired and released on the same backend connection.
 * Prisma's pooled $executeRaw calls do not guarantee that property, so each
 * lock holds a PoolClient until its release callback completes.
 */
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

import { lockPool } from "@/lib/db/lock-pools";
import { isPgPoolTimeout, postgresErrorCode } from "@/lib/errors/adapters";
import { AppError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";

const logger = createLogger("advisory-lock");

/**
 * The lock could not be taken in time: its holder outlasted the wait, or
 * every lock connection was in use. The caller's operation has not started.
 *
 * Product copy with 409, so a request answers "busy, try again" instead of
 * the 500 "operation failed" a raw database error turns into. Not a
 * ConflictError: callers test for that class to recognise a duplicate row.
 */
export class AdvisoryLockBusyError extends AppError {
  readonly namespace: string;
  /** The message's key, for a caller that answers in another language than this process's. */
  readonly messageKey: string;

  constructor(namespace: string, reason: "held" | "pool", cause: unknown) {
    const messageKey = reason === "held" ? "backend.concurrency.lockBusy" : "backend.concurrency.lockPoolBusy";
    super({ code: "CONFLICT", status: 409, message: t(messageKey), cause });
    this.name = "AdvisoryLockBusyError";
    this.namespace = namespace;
    this.messageKey = messageKey;
  }
}

/** PostgreSQL confirmed the lock was refused. A driver read timeout can leave the request in flight. */
export function isAdvisoryLockRefusal(error: unknown): boolean {
  return postgresErrorCode(error) === "55P03";
}

/**
 * The number PostgreSQL knows a name by. Two names with one number wait for each other for no reason, so the number has
 * to be as good as random: file paths, which differ in a letter or two, are what is locked most.
 */
export function hashToInt32(s: string): number {
  return createHash("sha256").update(s).digest().readInt32BE(0);
}

const NAMESPACE_KEYS: Record<string, number> = {
  "backup-restore": 45057,
  "vps-backup-schedule": 45058,
  deployment: 45059,
  "ticket-escalation": 45060,
  /** Serialize ticket SLA sweep job enqueue (single-flight). */
  "ticket-sla-enqueue": 45068,
  /** Serialize quick-service lifecycle job enqueue per slug+instance. */
  "quick-service-enqueue": 45069,
  "playbook-execute": 45061,
  /** Serialize Compose project lifecycle mutations (up/down/start/stop/restart). */
  "docker-compose": 45062,
  /** Serialize destructive server profile deletion (gateway cleanup + cascades). */
  "server-delete": 45063,
  "sync-schedule": 45064,
  /** Serialize playbook run creation against destructive playbook deletion. */
  "playbook-lifecycle": 45065,
  /** Serialize builtin command template seed. */
  "command-template-seed": 45066,
  /** Serialize concurrent deployment rollback for one source run. */
  "deployment-rollback": 45067,
  /** Serialize server profile create/update by host to prevent duplicate VPS rows. */
  "server-host": 45070,
  /** Serialize quick-service host port allocation per docker target (hub-host or serverId). */
  "quick-service-port-alloc": 45071,
  /** Serialize storage grant quota checks (check usage then commit FileEntry). */
  "storage-quota": 45072,
  /** Serialize editable file read/check/snapshot/write/index operations. */
  "storage-editable": 45073,
  "storage-file-operation": 45086,
  /** Serialize membership mutations that enforce team-owner invariants. */
  "team-membership": 45074,
  /** Serialize singleton alert evaluation job enqueue. */
  "alert-evaluate-enqueue": 45075,
  /** Serialize singleton AI ops scan job enqueue. */
  "ai-ops-scan-enqueue": 45076,
  /** Serialize singleton operation-task retention job enqueue. */
  "operation-task-retention-enqueue": 45077,
  /** Serialize singleton cost snapshot job enqueue. */
  "cost-snapshot-enqueue": 45078,
  /** Serialize fleet health sampling job enqueue. */
  "health-sample-enqueue": 45079,
  /** Serialize traffic sampling job enqueue. */
  "traffic-sample-enqueue": 45080,
  /** Serialize singleton scheduled-command tick enqueue. */
  "scheduled-task-enqueue": 45081,
  /** Serialize singleton backup-schedule tick enqueue. */
  "backup-schedule-enqueue": 45082,
  /** Serialize idempotent inbound ITSM webhook side effects per external event. */
  "itsm-inbound": 45083,
  /** Serialize cloud billing import per account+month (concurrent upserts collide). */
  "cloud-billing-sync": 45084,
  /** Serialize moving a user's default AI provider (exactly one default). */
  "ai-provider-default": 45089,
  /** Serialize moving a customer's default storage node (exactly one default). */
  "storage-node-default": 45090,
  /** Serialize AI Ops mode/provider binding reads and writes without a full-table lock on settings. */
  "ai-ops-settings": 45091,
  /** Serialize starting, stopping and checking a server's file proxy (one row and one remote process). */
  "server-file-proxy": 45092,
};

/**
 * Check out a dedicated client. The pool only listens for errors while a
 * client is idle, so a checked-out one needs its own listener: a connection
 * lost while a lock is held (or being acquired) would otherwise be thrown
 * from the socket and crash the process. PostgreSQL ends the session lock
 * with the session, so the holder is no longer exclusive; say so.
 */
async function connectLockClient(namespace: string, resourceId: string) {
  const client = await lockPool("advisory").connect().catch((error: unknown) => {
    if (!isPgPoolTimeout(error)) throw error;
    logger.warn("advisory lock pool exhausted", { namespace, resourceId });
    throw new AdvisoryLockBusyError(namespace, "pool", error);
  });
  const loss = new AbortController();
  const onEnd = () => loss.abort(new Error("Advisory lock connection ended"));
  const onError = (error: Error) => {
    loss.abort(error);
    logger.error("advisory lock connection lost; the lock is no longer held", {
      namespace,
      resourceId,
      error: error.message,
    });
  };
  client.on("error", onError);
  client.on("end", onEnd);
  const giveBack = (error?: Error | true) => {
    client.removeListener("error", onError);
    client.removeListener("end", onEnd);
    // With an error the pool closes the client instead of reusing it.
    client.release(error ?? (loss.signal.aborted ? new Error("Advisory lock connection lost") : undefined));
  };
  return { client, giveBack, loss };
}

async function releaseClientLock(
  client: PoolClient,
  giveBack: (error?: Error) => void,
  k1: number,
  pathKeys: readonly number[],
  sharedKeys: ReadonlySet<number>,
  namespace: string,
  resourceId: string,
) {
  let failure: Error | undefined;
  try {
    for (const k2 of pathKeys) {
      const result = await client.query<{ unlocked: boolean }>(
        sharedKeys.has(k2) ? "SELECT pg_advisory_unlock_shared($1, $2) AS unlocked" : "SELECT pg_advisory_unlock($1, $2) AS unlocked",
        [k1, k2],
      );
      if (result.rows[0]?.unlocked !== true)
        logger.warn("advisory lock was not held by its dedicated session", {
          namespace,
          resourceId,
          k1,
          k2,
        });
      else logger.debug("advisory lock released", { namespace, resourceId });
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    logger.error("failed to release advisory lock", {
      namespace,
      resourceId,
      error: failure.message,
    });
  } finally {
    // A failed unlock may leave the lock held by this session: close the
    // session (which ends the lock) rather than pool it with the lock held.
    giveBack(failure);
  }
}

function buildRelease(
  client: PoolClient,
  giveBack: (error?: Error) => void,
  k1: number,
  pathKeys: readonly number[],
  sharedKeys: ReadonlySet<number>,
  namespace: string,
  resourceId: string,
) {
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await releaseClientLock(client, giveBack, k1, pathKeys, sharedKeys, namespace, resourceId);
  };
}

/** Cap blocking wait so a hung holder cannot pin the tiny advisory-lock pool forever. */
const ADVISORY_LOCK_ACQUIRE_TIMEOUT_MS = 30_000;

type LockOptions = { timeoutMs?: number; shared?: boolean; additionalResourceId?: string; sharedResourceIds?: readonly string[] };

async function acquireClientLocks(namespace: string, resourceId: string, options: LockOptions) {
  const { k1, k2 } = getLockKeys(namespace, resourceId);
  const exclusiveKeys = new Set<number>(options.shared ? [] : [k2]);
  if (options.additionalResourceId !== undefined) exclusiveKeys.add(getLockKeys(namespace, options.additionalResourceId).k2);
  const sharedKeys = new Set((options.sharedResourceIds ?? []).map(id => getLockKeys(namespace, id).k2));
  if (options.shared) sharedKeys.add(k2);
  // A move can mention one path as both a target and an ancestor. Acquire the
  // stronger lock once, and take every key in the same order across clients.
  for (const key of exclusiveKeys) sharedKeys.delete(key);
  const pathKeys = [...exclusiveKeys, ...sharedKeys].sort((a, b) => a - b);
  // Interpolated into SET (which takes no parameters): keep it a whole number.
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? ADVISORY_LOCK_ACQUIRE_TIMEOUT_MS));
  const { client, giveBack, loss } = await connectLockClient(namespace, resourceId);
  try {
    // A session setting: it stays on this pooled connection, which only
    // ever serves advisory locks, and every blocking acquire sets it.
    await client.query(`SET lock_timeout = ${timeoutMs}`);
    for (const key of pathKeys) {
      await client.query(sharedKeys.has(key) ? "SELECT pg_advisory_lock_shared($1, $2)" : "SELECT pg_advisory_lock($1, $2)", [k1, key]);
    }
    logger.debug("advisory lock acquired", { namespace, resourceId, k1, k2 });
    loss.signal.throwIfAborted();
    return { client, loss, k1, pathKeys, release: buildRelease(client, giveBack, k1, pathKeys, sharedKeys, namespace, resourceId) };
  } catch (error) {
    // A previous key can already be held, or a timed-out request may still take the lock later.
    const refused = isAdvisoryLockRefusal(error);
    giveBack(refused && pathKeys.length === 1 ? undefined : true);
    if (!refused) throw error;
    logger.warn("advisory lock wait timed out", { namespace, resourceId, timeoutMs });
    throw new AdvisoryLockBusyError(namespace, "held", error);
  }
}

/** Wait for a dedicated session lock and return its idempotent release callback. */
export async function acquireAdvisoryLock(namespace: string, resourceId: string, options: LockOptions = {}): Promise<() => Promise<void>> {
  return (await acquireClientLocks(namespace, resourceId, options)).release;
}

/** Long-running holders persist the generation on the shared resource, combine the loss
 * signal with job cancellation, and check both the persisted generation and ownership before dispatch. */
export async function acquireMonitoredAdvisoryLock(namespace: string, resourceId: string, options: LockOptions = {}) {
  const { client, loss, k1, pathKeys, release } = await acquireClientLocks(namespace, resourceId, options);
  try {
    // Allocate an epoch-qualified transaction ID on the holder's backend after acquisition.
    // It increases across successive holders of this lock, so a late claim cannot replace a newer generation.
    const { rows: [claim] } = await client.query<{ generation: string }>("SELECT pg_current_xact_id()::text AS generation");
    loss.signal.throwIfAborted();
    let released = false;
    const assertHeld = async () => {
      if (released) throw new Error("Advisory lock released");
      loss.signal.throwIfAborted();
      try {
        const result = await client.query<{ held: boolean }>(
          `SELECT count(DISTINCT objid) = cardinality($2::oid[]) AS held FROM pg_locks
           WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted
             AND classid = $1::oid AND objid = ANY($2::oid[]) AND objsubid = 2`,
          [k1 >>> 0, pathKeys.map(key => key >>> 0)],
        );
        if (!result.rows[0]?.held) throw new Error("Advisory lock lost");
      } catch (error) {
        loss.abort(error);
      }
      loss.signal.throwIfAborted();
      if (released) throw new Error("Advisory lock released");
    };
    return {
      generation: claim!.generation, signal: loss.signal, assertHeld,
      release: async () => {
        released = true;
        await release();
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function tryAcquireAdvisoryLock(
  namespace: string,
  resourceId: string,
): Promise<(() => Promise<void>) | null> {
  const { k1, k2 } = getLockKeys(namespace, resourceId);
  const { client, giveBack, loss } = await connectLockClient(namespace, resourceId);
  try {
    const result = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS acquired",
      [k1, k2],
    );
    loss.signal.throwIfAborted();
    if (result.rows[0]?.acquired !== true) {
      giveBack();
      logger.debug("advisory lock busy", { namespace, resourceId });
      return null;
    }
    logger.debug("advisory lock acquired (non-blocking)", {
      namespace,
      resourceId,
      k1,
      k2,
    });
    return buildRelease(client, giveBack, k1, [k2], new Set(), namespace, resourceId);
  } catch (error) {
    giveBack(true);
    throw error;
  }
}

export function getLockKeys(
  namespace: string,
  resourceId: string,
): { k1: number; k2: number } {
  return {
    k1: NAMESPACE_KEYS[namespace] ?? hashToInt32(namespace),
    k2: hashToInt32(resourceId),
  };
}

type RawExecutor = {
  $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>;
};

/**
 * Transaction-scoped advisory lock, taken on the transaction's own
 * connection and released when it commits or rolls back. Use it inside
 * `prisma.$transaction(async (tx) => …)` to serialize a read-modify-write
 * that row locks cannot cover (rows that do not exist yet).
 */
export async function lockForTransaction(tx: RawExecutor, namespace: string, resourceId: string) {
  const { k1, k2 } = getLockKeys(namespace, resourceId);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${k1}::int, ${k2}::int)`;
}

type RawQueryExecutor = RawExecutor & {
  $queryRaw: <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => PromiseLike<T>;
};

/** Non-blocking shared transaction-scoped advisory lock. Returns false if an exclusive holder is active. */
export async function tryLockForTransactionShared(tx: RawQueryExecutor, namespace: string, resourceId: string): Promise<boolean> {
  const { k1, k2 } = getLockKeys(namespace, resourceId);
  const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock_shared(${k1}::int, ${k2}::int) AS acquired`;
  return rows[0]?.acquired === true;
}
