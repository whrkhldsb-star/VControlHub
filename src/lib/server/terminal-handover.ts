import { Client } from "pg";
import { config } from "@/lib/config/env";
import { getLockKeys, isAdvisoryLockRefusal, lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { createLogger } from "@/lib/logging";
import { withServerInUse } from "@/lib/ssh/lifecycle-lock";

const channel = "vch_terminal_handover";
const namespace = "server-terminal-session";
const logger = createLogger("terminal-handover");

type Session = { serverId: string; close: () => void };
type Registry = { client: Client; sessions: Set<Session>; alive: boolean; pending: Promise<void> };
let connecting: Promise<Registry> | undefined;

function revoke(session: Session) {
  // One failed transport cleanup must not leave the other sessions running without a lock.
  try { session.close(); }
  catch (error) { logger.error("Failed to revoke a terminal session", error, { serverId: session.serverId }); }
}

function disconnected(registry: Registry) {
  if (!registry.alive) return;
  registry.alive = false;
  connecting = undefined;
  for (const session of registry.sessions) revoke(session);
  registry.sessions.clear();
}

function endRegistry(registry: Registry) {
  disconnected(registry);
  return registry.client.end();
}

// One PostgreSQL session per proxy, including all its detached shells. PostgreSQL counts
// repeated shared acquisitions on that session, and releases them on process death.
async function openRegistry(): Promise<Registry> {
  const client = new Client({ connectionString: config.db.url, connectionTimeoutMillis: 5000 });
  const registry: Registry = { client, sessions: new Set(), alive: true, pending: Promise.resolve() };
  const lost = () => disconnected(registry);
  client.on("end", lost);
  client.on("error", lost);
  client.on("notification", event => {
    if (event.channel !== channel) return;
    for (const session of registry.sessions) if (session.serverId === event.payload) revoke(session);
  });
  try {
    await client.connect();
    await client.query(`LISTEN ${channel}`);
    return registry;
  } catch (error) {
    await endRegistry(registry).catch(() => undefined);
    throw error;
  }
}

export async function closeTerminalRegistry() {
  const registry = await connecting;
  if (registry?.alive) await endRegistry(registry);
}

// Locks and unlocks share one PostgreSQL connection. Each caller gets its own
// failure, and work queued before a disconnect belongs only to that connection.
function sessionQuery(registry: Registry, operation: "lock" | "unlock", keys: number[]) {
  const query = registry.pending.then(async () => {
    if (!registry.alive) return;
    const sql = operation === "lock" ? "SELECT pg_advisory_lock_shared($1,$2)" : "SELECT pg_advisory_unlock_shared($1,$2)";
    try {
      await registry.client.query(sql, keys);
    } catch (error) {
      // A read timeout can leave an acquisition in flight. Its eventual lock cannot be
      // distinguished from another session's on this connection, so retire the registry.
      if (registry.alive && (operation === "unlock" || !isAdvisoryLockRefusal(error))) {
        await endRegistry(registry).catch(() => undefined);
      }
      throw error;
    }
  });
  registry.pending = query.catch(() => undefined);
  return query;
}

/** Register before the final authorization check or opening the transport. */
export function registerTerminalSession(serverId: string, close: () => void) {
  return withServerInUse(serverId, async () => {
    const registry = await (connecting ??= openRegistry());
    const { k1, k2 } = getLockKeys(namespace, serverId);
    await sessionQuery(registry, "lock", [k1, k2]);
    if (!registry.alive) throw new Error("Terminal registry disconnected");
    const session = { serverId, close };
    registry.sessions.add(session);
    return () => {
      if (!registry.sessions.delete(session) || !registry.alive) return;
      void sessionQuery(registry, "unlock", [k1, k2]);
    };
  });
}

/** The caller owns server-delete. Notify on a separate committed connection, then wait for every acknowledgement. */
export async function drainTerminalSessions(serverId: string, tx: Prisma.TransactionClient) {
  await prisma.$executeRaw`SELECT pg_notify(${channel}, ${serverId})`;
  await lockForTransaction(tx, namespace, serverId);
}
