import { PrismaPg } from "@prisma/adapter-pg";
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
function pgSessionOptions(schema: string): string {
  const quoted = `"${schema.replaceAll('"', '""')}"`;
  return `-c timezone=UTC -c jit=off -c search_path=${quoted},pg_catalog`;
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
): PrismaPg {
  const resolved = resolveDatabaseConnectionString(connectionString);
  const url = new URL(resolved);
  const schema = parseDatabaseSchema(resolved);
  return new PrismaPg(
    {
      ...poolConfig,
      connectionString: url.toString(),
      options: pgSessionOptions(schema),
    },
    { schema },
  );
}
