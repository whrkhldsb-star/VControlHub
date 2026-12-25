/**
 * The connections that hold advisory locks. A lock lives and dies with its connection, so whoever holds one has a
 * connection to itself, apart from the queries Prisma runs: one pool for locks taken by name (concurrency/advisory-lock)
 * and one for changes to stored files (storage/mutation-lock), each bounded, one of each per process.
 */
import { Pool } from "pg";

import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";

const logger = createLogger("lock-pools");

/**
 * The most connections each pool opens, from the installation's DB_POOL_SIZE (DOMAIN.md adds them up). A move to another
 * node holds its source while it locks each file's destination: with one storage connection it waited for itself.
 */
export function lockPoolSizes(poolSize: number) {
  return { advisory: Math.max(4, Math.min(poolSize, 12)), storage: Math.max(2, Math.min(poolSize, 10)) };
}

type LockPoolName = keyof ReturnType<typeof lockPoolSizes>;
const state = globalThis as typeof globalThis & { __vcontrolhubLockPools?: Partial<Record<LockPoolName, Pool>> };

/** When the process ends: how long a held lock may take to come back before its connection is cut with the process. */
const CLOSE_WAIT_MS = 2_000;

export function lockPool(name: LockPoolName): Pool {
  const pools = state.__vcontrolhubLockPools ??= {};
  return pools[name] ??= createPool(name);
}

function createPool(name: LockPoolName) {
  const url = new URL(config.db.url);
  // Prisma adapter-only tuning parameters are not PostgreSQL startup options.
  for (const option of ["pool_max", "pool_idle_timeout", "connection_limit"]) url.searchParams.delete(option);
  const pool = new Pool({
    connectionString: url.href,
    max: lockPoolSizes(config.db.poolSize)[name],
    idleTimeoutMillis: config.db.poolIdleTimeoutMs,
    // The pg default is to wait forever for a free connection. Each lock keeps one for its whole critical section, so
    // more holders than connections must fail fast instead of queueing without bound (request pile-up under a burst).
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });
  // When the backend of an idle client goes away (a PostgreSQL restart sends 57P01 to every session; unattended
  // upgrades do that), the pool drops the client and re-emits the error. An 'error' event without a listener is
  // thrown, which took the worker process down on 2026-10-09 and 2026-10-15.
  pool.on("error", (error) => {
    logger.warn("a lock pool dropped an idle connection", { pool: name, error: error.message });
  });
  return pool;
}

/** Say goodbye to PostgreSQL before the process exits: free connections at once, held ones as soon as they are returned. */
export async function closeLockPools(): Promise<void> {
  const pools = Object.values(state.__vcontrolhubLockPools ?? {});
  delete state.__vcontrolhubLockPools;
  if (!pools.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(pools.map((pool) => pool.end())),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, CLOSE_WAIT_MS); }),
  ]);
  clearTimeout(timer);
}
