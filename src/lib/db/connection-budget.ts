/**
 * How many PostgreSQL connections an installation opens at its peak: one web process, one worker and one gateway, with
 * every pool full. DOMAIN.md explains the sum; the platform health page compares it with what the server allows.
 */
import { config } from "@/lib/config/env";
import { lockPoolSizes } from "@/lib/db/lock-pools";

/** A pool option of DATABASE_URL, which takes the place of the environment's. */
export function poolOption(url: URL, name: string, fallback: number, minimum = 1): number {
  const raw = url.searchParams.get(name);
  const value = raw === null ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`Invalid database pool option: ${name}`);
  return value;
}

/** The most connections Prisma opens in a process with this DB_POOL_SIZE. */
export function prismaPoolSize(poolSize: number): number {
  const url = new URL(config.db.url);
  return Math.min(poolOption(url, "pool_max", poolSize), poolOption(url, "connection_limit", config.db.connectionLimit));
}

export function peakConnections(): number {
  const web = lockPoolSizes(config.db.poolSize), gateway = lockPoolSizes(config.db.gatewayPoolSize);
  const queries = 2 * prismaPoolSize(config.db.poolSize) + prismaPoolSize(config.db.gatewayPoolSize);
  const locks = 2 * (web.advisory + web.storage) + gateway.advisory;
  // Web and gateway listen for notifications unless Redis carries them; the gateway also listens for terminals to hand over.
  const listeners = (config.redis.url ? 0 : 2) + 1;
  return queries + locks + listeners;
}
