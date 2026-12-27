import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma } from "@prisma/client";
import type pg from "pg";

import { resolveDatabaseConnectionString } from "../config/connection-string";

const SAFE_PG_SCHEMA_REGEX = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;

/**
 * Extract and validate the target PostgreSQL schema from a DATABASE_URL.
 * Defaults to `"public"` when no `?schema=` query parameter is present.
 */
export function parseDatabaseSchema(connectionString: string): string {
  const url = new URL(resolveDatabaseConnectionString(connectionString));
  const raw = url.searchParams.get("schema")?.trim();
  const schema = raw || "public";
  if (!SAFE_PG_SCHEMA_REGEX.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name in DATABASE_URL: ${schema}`);
  }
  return schema;
}

/**
 * JIT is off: the hub sends many small queries, some with dozens of joins. Once the planner's estimate for one of them
 * crosses jit_above_cost (after a burst of writes its statistics have not seen, say), PostgreSQL compiles every
 * expression in it first. One task list query took 0.5 ms without JIT and 3.7 s with it.
 */
function pgSessionOptions(url: URL, schema: string, onConnect: pg.PoolConfig["onConnect"]) {
  const settings = { timezone: "UTC", jit: "off", search_path: `"${schema}",pg_catalog` };
  if (!url.searchParams.has("options")) {
    return { options: Object.entries(settings).map(([key, value]) => `-c ${key}=${value}`).join(" ") };
  }
  // pg gives URL options precedence over pool options. Let PostgreSQL parse the
  // caller's startup flags intact, then restore our settings before first use.
  return {
    async onConnect(client: pg.ClientBase) {
      await client.query("SELECT pg_catalog.set_config(key, value, false) FROM pg_catalog.jsonb_each_text($1)", [settings]);
      return onConnect?.call(this, client);
    },
  };
}

type PgAdapter = Awaited<ReturnType<PrismaPg["connect"]>>;
type PgTransaction = Awaited<ReturnType<PgAdapter["startTransaction"]>>;

/**
 * Prisma can submit the parts of a bulk insert or relation read together. A transaction owns
 * one pg client, which accepts one query at a time. Other transactions have their own queues.
 */
function orderedTransaction(tx: PgTransaction): PgTransaction {
  let pending: Promise<unknown> | null = Promise.resolve();
  function run<T>(operation: () => Promise<T>): Promise<T> {
    if (!pending) return Promise.reject(new Prisma.PrismaClientKnownRequestError(
      "PostgreSQL transaction already closed", { code: "P2028", clientVersion: Prisma.prismaVersion.client },
    ));
    // A failure belongs to its own caller. Savepoint recovery and rollback must still run.
    const result = pending.then(operation, operation);
    pending = result;
    return result;
  }

  // Own the terminal SQL via Prisma's implicit-commit protocol. Otherwise, while ROLLBACK
  // waits behind a blocked statement, a nested write can arrive after it and run in autocommit.
  function finish(command: "COMMIT" | "ROLLBACK") {
    const result = run(async () => {
      if (!tx.options.usePhantomQuery) {
        try { await tx.executeRaw({ sql: command, args: [], argTypes: [] }); }
        catch (error) {
          await tx.rollback();
          throw error;
        }
      }
      return command === "COMMIT" ? tx.commit() : tx.rollback();
    });
    pending = null;
    return result;
  }

  function savepoint(method: PgTransaction["createSavepoint"]) {
    if (method) return (name: string) => run(() => method.call(tx, name));
  }

  return {
    provider: tx.provider,
    adapterName: tx.adapterName,
    options: { ...tx.options, usePhantomQuery: true },
    queryRaw: query => run(() => tx.queryRaw(query)),
    executeRaw: query => run(() => tx.executeRaw(query)),
    createSavepoint: savepoint(tx.createSavepoint),
    rollbackToSavepoint: savepoint(tx.rollbackToSavepoint),
    releaseSavepoint: savepoint(tx.releaseSavepoint),
    commit: () => finish("COMMIT"),
    rollback: () => finish("ROLLBACK"),
  };
}

// pg 8.22 exposes the last ReadyForQuery status. @types/pg 8.20 omits it and
// the underlying Client's end() from PoolClient.
type PgSession = pg.PoolClient & Pick<pg.Client, "end"> & { getTransactionStatus(): string | null };

function discardOpenTransaction(error: Error | undefined, client: pg.PoolClient) {
  // A driver read timeout can expire both a statement and its queued ROLLBACK
  // while PostgreSQL is still executing the first one. pg-pool emits release
  // before offering the client to another caller, and removes ending clients.
  // A failed BEGIN already releases with an error, so the pool discards it.
  if (error) return;
  const session = client as PgSession;
  if (session.getTransactionStatus() !== "I") void session.end();
}

function pooledAdapter(adapter: PgAdapter): Pick<PgAdapter, keyof PgAdapter> {
  adapter.underlyingDriver().on("release", discardOpenTransaction);
  return {
    provider: adapter.provider,
    adapterName: adapter.adapterName,
    queryRaw: query => adapter.queryRaw(query),
    executeRaw: query => adapter.executeRaw(query),
    executeScript: script => adapter.executeScript(script),
    startTransaction: async isolation => orderedTransaction(await adapter.startTransaction(isolation)),
    getConnectionInfo: () => adapter.getConnectionInfo(),
    underlyingDriver: () => adapter.underlyingDriver(),
    dispose: () => adapter.dispose(),
  };
}

/**
 * Shared PrismaPg factory for the Next.js runtime, worker, seed, and recovery CLIs.
 *
 * `@prisma/adapter-pg` ignores `?schema=` in `DATABASE_URL` unless `{ schema }`
 * is passed as its second argument, and raw SQL (`$queryRaw` / `$executeRaw`)
 * resolves unqualified table names via PostgreSQL's session `search_path`.
 * Passing both keeps Prisma models and raw SQL pointed at the exact same schema.
 */
export function createPrismaPgAdapter(
  connectionString: string,
  poolConfig: Omit<pg.PoolConfig, "connectionString" | "options"> = {},
) {
  const resolved = resolveDatabaseConnectionString(connectionString);
  const url = new URL(resolved);
  const schema = parseDatabaseSchema(resolved);
  const factory = new PrismaPg(
    {
      ...poolConfig,
      connectionString: url.toString(),
      ...pgSessionOptions(url, schema, poolConfig.onConnect),
    },
    { schema },
  );
  return {
    provider: factory.provider,
    adapterName: factory.adapterName,
    connect: () => factory.connect().then(pooledAdapter),
    connectToShadowDb: () => factory.connectToShadowDb().then(pooledAdapter),
  } as const;
}
