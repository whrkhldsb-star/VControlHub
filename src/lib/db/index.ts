import { PrismaClient } from "@prisma/client";
import type { PrismaPg } from "@prisma/adapter-pg";

import { config } from "@/lib/config/env";
import { createPrismaPgAdapter } from "@/lib/db/pg-adapter";

/** Prisma unique-constraint helper shared by storage upsert/create races. */
export function isUniqueViolation(error: unknown): boolean {
  const code =
    typeof error === "object" && error && "code" in error
      ? String((error as { code?: string }).code)
      : "";
  return code === "P2002" || /Unique constraint/i.test(String(error));
}

declare global {
  var __appPrisma__: PrismaClient | undefined;
  var __appPrismaAdapter__: PrismaPg | undefined;
}

function getPrismaAdapter() {
  if (!global.__appPrismaAdapter__) {
    const url = new URL(config.db.url);
    const poolOption = (name: string, fallback: number, minimum = 1) => {
      const raw = url.searchParams.get(name);
      const value = raw === null ? fallback : Number(raw);
      if (!Number.isSafeInteger(value) || value < minimum) {
        throw new Error(`Invalid database pool option: ${name}`);
      }
      return value;
    };
    // pg.Pool ignores Prisma-style URL pool parameters and `?schema=`.
    // Pass driver pool options, adapter schema, and search_path explicitly.
    global.__appPrismaAdapter__ = createPrismaPgAdapter(url.toString(), {
      max: Math.min(
        poolOption("pool_max", config.db.poolSize),
        poolOption("connection_limit", config.db.connectionLimit),
      ),
      idleTimeoutMillis: poolOption("pool_idle_timeout", config.db.poolIdleTimeoutMs, 0),
      // pg waits for ever by default, for a database that does not answer and for a free place in the pool alike:
      // every request would queue behind the ones that hang. After this long it fails and says so.
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
    });
  }

  return global.__appPrismaAdapter__;
}

function createPrismaClient() {
  return new PrismaClient({
    adapter: getPrismaAdapter(),
    log: config.isDevelopment ? ["warn", "error"] : ["error"],
  });
}

function getPrismaClient() {
  if (!global.__appPrisma__) {
    global.__appPrisma__ = createPrismaClient();
  }

  return global.__appPrisma__;
}

/** Do not construct a client or a pool just to shut the process down. */
export async function disconnectInitializedPrisma(): Promise<void> {
  await global.__appPrisma__?.$disconnect();
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, property, receiver) {
    const client = getPrismaClient();
    return Reflect.get(client, property, receiver);
  },
});
