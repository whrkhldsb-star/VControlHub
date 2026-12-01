import { PrismaPg } from "@prisma/adapter-pg";
import type pg from "pg";

const SAFE_PG_SCHEMA_REGEX = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;
export const COMPOSE_DATABASE_URL_PLACEHOLDER = "postgresql://vcontrolhub@postgres:5432/vcontrolhub";

/**
 * Expand Compose's raw POSTGRES_* fields into a percent-encoded DATABASE_URL
 * when VCH_COMPOSE_BUILD_DATABASE_URL=1, POSTGRES_PASSWORD is set, and the
 * supplied URL is empty or still the shipped Compose placeholder. This keeps
 * `docker compose exec` CLIs working while never clobbering custom overrides.
 */
export function resolveDatabaseConnectionString(
  rawUrl: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (
    env.VCH_COMPOSE_BUILD_DATABASE_URL === "1" &&
    typeof env.POSTGRES_PASSWORD === "string" &&
    env.POSTGRES_PASSWORD.length > 0 &&
    (!trimmed || trimmed === COMPOSE_DATABASE_URL_PLACEHOLDER)
  ) {
    const user = encodeURIComponent(env.POSTGRES_USER || "vcontrolhub");
    const password = encodeURIComponent(env.POSTGRES_PASSWORD);
    const host = env.POSTGRES_HOST || "postgres";
    const port = env.POSTGRES_PORT || "5432";
    const db = encodeURIComponent(env.POSTGRES_DB || "vcontrolhub");
    return `postgresql://${user}:${password}@${host}:${port}/${db}`;
  }
  return trimmed;
}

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

function pgSearchPathOption(schema: string): string {
  const quoted = `"${schema.replaceAll('"', '""')}"`;
  return `-c timezone=UTC -c search_path=${quoted},pg_catalog`;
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
      options: pgSearchPathOption(schema),
    },
    { schema },
  );
}
