export const COMPOSE_DATABASE_URL_PLACEHOLDER = "postgresql://vcontrolhub@postgres:5432/vcontrolhub";

/**
 * Pure, dependency-free resolver for Compose's placeholder DATABASE_URL.
 *
 * Kept separate from `db/pg-adapter.ts` so browser-reachable modules such as
 * `src/lib/config/env.ts` (imported by `logging.ts` and client error/PWA
 * components) never pull `@prisma/adapter-pg` or `pg` into client bundles.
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
